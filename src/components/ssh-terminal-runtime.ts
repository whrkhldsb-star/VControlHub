/** Defer construction until the caller has checked that the tab is still open. */
export async function loadTerminalRuntime() {
  const [{ Terminal }, { FitAddon }, { SearchAddon }] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/addon-search"),
    import("@xterm/xterm/css/xterm.css"),
  ]);

  return {
    FitAddon,
    SearchAddon,
    createTerminal: (fontSize: number) => new Terminal({
      cursorBlink: true,
      fontSize,
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, Monaco, 'Courier New', monospace",
      // Plenty of history to scroll back through after long commands.
      scrollback: 5000,
      theme: {
        background: "#0a0e1a",
        foreground: "#e2e8f0",
        cursor: "#22d3ee",
        cursorAccent: "#0a0e1a",
        selectionBackground: "#164e63",
        black: "#1e293b",
        red: "#f87171",
        green: "#4ade80",
        yellow: "#facc15",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#e2e8f0",
        brightBlack: "#475569",
        brightRed: "#fca5a5",
        brightGreen: "#86efac",
        brightYellow: "#fde68a",
        brightBlue: "#93c5fd",
        brightMagenta: "#d8b4fe",
        brightCyan: "#67e8f9",
        brightWhite: "#f8fafc",
      },
      allowProposedApi: true,
      // While a program reports the mouse, Shift-drag selects (Windows,
      // Linux); this gives Mac the usual Option-drag.
      macOptionClickForcesSelection: true,
    }),
  };
}
