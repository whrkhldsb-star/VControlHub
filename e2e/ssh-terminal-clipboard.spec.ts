import type { Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Terminal } from "@xterm/xterm";
import { expect, test } from "./helpers/test";

declare global {
  interface Window {
    clipboardLab: { term: Terminal; data: string[]; errors: number; hints: number; menuAllowed?: boolean };
  }
}

// The actual xterm and application key handlers, not a mock. No SSH host,
// credentials or database needed; input is captured instead of sent remotely.
test.describe.configure({ mode: "serial" });

let server: Server;
let url: string;
test.beforeAll(async () => {
  const bundle = buildSync({
    stdin: {
      contents: `import { Terminal } from '@xterm/xterm';
import { installSshTerminalIme } from './src/components/ssh-terminal-ime';
import { chainSshTerminalCopyPaste } from './src/components/ssh-terminal-copy-paste';
import { installSshTerminalContextMenuCopy } from './src/components/ssh-terminal-context-menu';
const term = new Terminal({ cols: 80, rows: 10 });
term.open(document.getElementById('terminal'));
document.getElementById('shell-fullscreen').onclick = () => document.getElementById('shell').requestFullscreen();
document.getElementById('root-fullscreen').onclick = () => document.documentElement.requestFullscreen();
window.clipboardLab = { term, data: [], errors: 0, hints: 0 };
term.onData(data => window.clipboardLab.data.push(data));
installSshTerminalIme(term, chainSshTerminalCopyPaste(term, () => true, copied => { if (!copied) window.clipboardLab.errors++; }));
installSshTerminalContextMenuCopy(term, document.getElementById('terminal'), () => window.clipboardLab.hints++);
term.write('COPY-ME 中文', () => document.body.dataset.ready = 'yes');`,
      resolveDir: process.cwd(), loader: "ts",
    },
    bundle: true, write: false, platform: "browser", format: "iife",
  }).outputFiles[0]!.text;
  const css = readFileSync("node_modules/@xterm/xterm/css/xterm.css", "utf8");
  server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<style>${css}</style><div id="shell"><button id="shell-fullscreen">full screen</button><button id="root-fullscreen">page full screen</button><div id="terminal"></div></div><textarea id="clipboard"></textarea><script>${bundle}</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); });

async function select(page: Page) {
  await page.evaluate(() => {
    window.clipboardLab.term.select(0, 0, 7);
    window.clipboardLab.term.focus();
  });
}
async function seedClipboard(page: Page, text: string) {
  await page.locator("#clipboard").fill(text);
  await page.locator("#clipboard").selectText();
  await page.keyboard.press("ControlOrMeta+c");
}
async function readClipboard(page: Page) {
  await page.locator("#clipboard").fill("");
  await page.keyboard.press("ControlOrMeta+v");
  return page.locator("#clipboard").inputValue();
}
test.beforeEach(async ({ page }) => {
  await page.goto(url);
  await expect(page.locator("body")).toHaveAttribute("data-ready", "yes");
});

test("copy works without Async Clipboard API and preserves selection on repeat", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await seedClipboard(page, "old clipboard");
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-ready", "yes");
  await select(page);
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("ControlOrMeta+c");
  await expect.poll(() => page.evaluate(() => window.clipboardLab.data)).toEqual([]);
  expect(await readClipboard(page)).toBe("COPY-ME");
  expect(errors).toEqual([]);
});

test("native paste sends one bracketed payload and normalizes newlines", async ({ page, context, browserName }) => {
  if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await seedClipboard(page, "first\nsecond");
  await page.evaluate(() => new Promise<void>(resolve => window.clipboardLab.term.write("\x1b[?2004h", resolve)));
  await page.evaluate(() => window.clipboardLab.term.focus());
  await page.keyboard.press("ControlOrMeta+v");
  // Allow any incorrectly scheduled async read to arrive after native paste.
  await page.waitForTimeout(250);
  await expect.poll(() => page.evaluate(() => window.clipboardLab.data)).toEqual(["\x1b[200~first\rsecond\x1b[201~"]);
});

test("copy shortcut with Shift does not send interrupt; bare Ctrl+C still does", async ({ page }) => {
  await select(page);
  await page.keyboard.press("Control+Shift+c");
  expect(await readClipboard(page)).toBe("COPY-ME");
  expect(await page.evaluate(() => window.clipboardLab.data)).toEqual([]);
  await page.evaluate(() => { window.clipboardLab.term.clearSelection(); window.clipboardLab.term.focus(); });
  await page.keyboard.press("Control+Shift+c");
  await page.keyboard.press("Control+c");
  expect(await page.evaluate(() => window.clipboardLab.data)).toEqual(["\x03"]);
});

test("mouse reporting supports Shift-drag selection without sending mouse packets", async ({ page }) => {
  await page.evaluate(() => new Promise<void>(resolve => window.clipboardLab.term.write("\x1b[?1000h\x1b[?1006h", resolve)));
  const screen = await page.locator(".xterm-screen").boundingBox();
  if (!screen) throw new Error("terminal screen missing");
  const cell = screen.width / 80;
  await page.keyboard.down("Shift");
  await page.mouse.move(screen.x + cell * 0.1, screen.y + 8);
  await page.mouse.down();
  await page.mouse.move(screen.x + cell * 7.1, screen.y + 8, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up("Shift");
  expect(await page.evaluate(() => window.clipboardLab.term.getSelection())).toBe("COPY-ME");
  await page.keyboard.press("ControlOrMeta+c");
  expect(await readClipboard(page)).toBe("COPY-ME");
  expect(await page.evaluate(() => window.clipboardLab.data)).toEqual([]);
});

// Codex, Claude Code and tmux report every pointer move. Anything sent to the
// program clears xterm's selection, so moving onto the selection and right
// clicking it emptied it before the browser built its menu: Copy was greyed.
test("right click keeps a Shift-drag selection for the browser menu while a program reports the mouse", async ({ page, browserName }) => {
  await page.evaluate(() => new Promise<void>(resolve => window.clipboardLab.term.write("\x1b[?1000h\x1b[?1003h\x1b[?1006h", resolve)));
  const screen = await page.locator(".xterm-screen").boundingBox();
  if (!screen) throw new Error("terminal screen missing");
  const cell = screen.width / 80;
  await page.keyboard.down("Shift");
  await page.mouse.move(screen.x + cell * 0.1, screen.y + 8);
  await page.mouse.down();
  await page.mouse.move(screen.x + cell * 7.1, screen.y + 8, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up("Shift");
  expect(await page.evaluate(() => window.clipboardLab.term.getSelection())).toBe("COPY-ME");
  // Hover before the selection existed was the program's to see; from here on nothing is.
  const sentBefore = await page.evaluate(() => window.clipboardLab.data.length);
  await page.mouse.move(screen.x + cell * 3.5, screen.y + 8, { steps: 4 });
  // Windows WebKit opens an OS menu that captures every subsequent mouse
  // event, including mouseup. Observe the trusted event after the terminal's
  // handlers, then suppress only the OS popup so the next click reaches xterm.
  const nativePopup = process.platform === "win32" && browserName === "webkit";
  if (nativePopup) await page.evaluate(() => {
    window.addEventListener("contextmenu", (event) => {
      window.clipboardLab.menuAllowed = event.isTrusted && !event.defaultPrevented;
      event.preventDefault();
    }, { once: true });
  });
  await page.mouse.click(screen.x + cell * 3.5, screen.y + 8, { button: "right" });
  if (nativePopup) expect(await page.evaluate(() => window.clipboardLab.menuAllowed)).toBe(true);
  const menu = await page.evaluate(() => {
    const textarea = window.clipboardLab.term.textarea!;
    return {
      selection: window.clipboardLab.term.getSelection(),
      focused: document.activeElement === textarea,
      value: textarea.value,
      selected: [textarea.selectionStart, textarea.selectionEnd],
      canCopy: document.queryCommandEnabled("copy"),
    };
  });
  expect(menu).toMatchObject({ selection: "COPY-ME", focused: true, value: "COPY-ME", selected: [0, 7] });
  // Firefox answers true regardless; Chromium and WebKit reflect the menu's Copy.
  if (browserName !== "firefox") expect(menu.canCopy).toBe(true);
  expect(await page.evaluate((count) => window.clipboardLab.data.slice(count), sentBefore)).toEqual([]);
  expect(await page.evaluate(() => window.clipboardLab.hints)).toBe(0);
  // The next plain click belongs to the program again and ends the selection.
  await page.mouse.click(screen.x + cell * 20.5, screen.y + 8);
  await expect.poll(() => page.evaluate(() => window.clipboardLab.data.join(""))).toContain("\x1b[<0;");
  expect(await page.evaluate(() => window.clipboardLab.term.hasSelection())).toBe(false);
});

test("right click with nothing selected still reaches a program that reports the mouse, with a hint", async ({ page }) => {
  await page.evaluate(() => new Promise<void>(resolve => window.clipboardLab.term.write("\x1b[?1000h\x1b[?1006h", resolve)));
  const screen = await page.locator(".xterm-screen").boundingBox();
  if (!screen) throw new Error("terminal screen missing");
  await page.mouse.click(screen.x + screen.width / 2, screen.y + 8, { button: "right" });
  await expect.poll(() => page.evaluate(() => window.clipboardLab.data.join(""))).toContain("\x1b[<2;");
  expect(await page.evaluate(() => window.clipboardLab.hints)).toBe(1);
});

// Native full screen of a container (not the whole document): only that
// subtree is interactive, and WebKit refuses a legacy copy from outside it.
// The app itself uses the document element; both must keep working.
for (const target of ["shell", "root"] as const) {
  test(`${target} native full screen: legacy copy, interrupt and one paste`, async ({ page, context, browserName }) => {
    if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await seedClipboard(page, "first\nsecond");
    await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
    await page.reload();
    await expect(page.locator("body")).toHaveAttribute("data-ready", "yes");
    expect(await page.evaluate(() => navigator.clipboard)).toBeUndefined();
    await page.click(`#${target}-fullscreen`);
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id || document.fullscreenElement?.tagName)).toBe(target === "shell" ? "shell" : "HTML");

    // Paste stays native and arrives exactly once.
    await page.evaluate(() => new Promise<void>(resolve => window.clipboardLab.term.write("\x1b[?2004h", resolve)));
    await page.evaluate(() => window.clipboardLab.term.focus());
    await page.keyboard.press("ControlOrMeta+v");
    await page.waitForTimeout(250);
    await expect.poll(() => page.evaluate(() => window.clipboardLab.data)).toEqual(["\x1b[200~first\rsecond\x1b[201~"]);

    // Copy keeps xterm's selection and focus, sends nothing and leaves no helper node.
    await select(page);
    await page.keyboard.press("ControlOrMeta+c");
    const state = await page.evaluate(() => ({
      data: window.clipboardLab.data.length,
      errors: window.clipboardLab.errors,
      selection: window.clipboardLab.term.getSelection(),
      focused: document.activeElement === window.clipboardLab.term.textarea,
      helpers: document.querySelectorAll("textarea[readonly]").length,
    }));
    expect(state).toEqual({ data: 1, errors: 0, selection: "COPY-ME", focused: true, helpers: 0 });

    // Without a selection, Ctrl+C is still the shell's interrupt.
    await page.evaluate(() => { window.clipboardLab.term.clearSelection(); window.clipboardLab.term.focus(); });
    await page.keyboard.press("Control+c");
    expect((await page.evaluate(() => window.clipboardLab.data)).slice(1)).toEqual(["\x03"]);

    await page.evaluate(() => document.exitFullscreen());
    await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
    expect(await readClipboard(page)).toBe("COPY-ME");
  });
}

test("full screen copy failure is reported without sending input", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    document.execCommand = () => false;
  });
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-ready", "yes");
  await page.click("#shell-fullscreen");
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe("shell");
  await select(page);
  await page.keyboard.press("ControlOrMeta+c");
  await expect.poll(() => page.evaluate(() => window.clipboardLab.errors)).toBe(1);
  expect(await page.evaluate(() => ({ data: window.clipboardLab.data, selection: window.clipboardLab.term.getSelection() }))).toEqual({ data: [], selection: "COPY-ME" });
});
