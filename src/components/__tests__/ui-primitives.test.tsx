import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  Badge,
  CheckboxField,
  FormField,
  FormGrid,
  IconButton,
  Notice,
  ProgressBar,
  Spinner,
  SegmentedTabs,
} from "../ui-primitives";

describe("UI Primitives", () => {
  it("renders badges, spinners and progress", () => {
    render(<><Badge tone="success">Success</Badge><Spinner label="加载中…" /><ProgressBar value={50} /></>);
    expect(screen.getByText("Success")).toHaveAttribute("data-tone", "success");
    expect(screen.getByRole("status")).toHaveAttribute("aria-label", "加载中…");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
  });

  it("renders an accessible notice with action and dismiss controls", () => {
    const retry = vi.fn();
    const dismiss = vi.fn();
    render(<Notice tone="danger" title="Load failed" action={{ label: "Retry", onClick: retry }} dismissLabel="Dismiss" onDismiss={dismiss}>Server unavailable</Notice>);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("data-notice-tone", "danger");
    expect(alert).toHaveTextContent("Load failed");
    expect(alert).toHaveTextContent("Server unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("uses status semantics for non-error notices", () => {
    render(<Notice tone="success">Saved</Notice>);
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("associates form field hint and error content with its control", () => {
    const { rerender } = render(<FormField label="Name" htmlFor="name" hint="Public label"><input id="name" /></FormField>);
    expect(screen.getByLabelText("Name")).toBeInTheDocument();
    expect(screen.getByText("Public label")).toHaveAttribute("id", "name-hint");
    expect(screen.getByLabelText("Name")).toHaveAccessibleDescription("Public label");
    rerender(<FormField label="Name" htmlFor="name" error="Required"><input id="name" /></FormField>);
    expect(screen.getByRole("alert")).toHaveAttribute("id", "name-error");
    expect(screen.getByLabelText("Name")).toHaveAccessibleDescription("Required");
    expect(screen.getByLabelText("Name")).toHaveAttribute("aria-invalid", "true");
  });

  it("preserves existing descriptions through nested field markup", () => {
    render(<><p id="existing">Existing description</p><FormField label="Name" htmlFor="name" hint="Public label"><div><input id="name" aria-describedby="existing" /></div></FormField></>);
    expect(screen.getByLabelText("Name")).toHaveAccessibleDescription("Existing description Public label");
  });

  it("moves tab focus with arrows and skips disabled tabs", () => {
    const onChange = vi.fn();
    render(<SegmentedTabs ariaLabel="Views" value="a" onChange={onChange} items={[{id:"a",label:"First"},{id:"b",label:"Disabled",disabled:true},{id:"c",label:"Last"}]} />);
    const first = screen.getByRole("tab", {name:"First"});
    const last = screen.getByRole("tab", {name:"Last"});
    expect(first).toHaveAttribute("tabindex", "0");
    expect(last).toHaveAttribute("tabindex", "-1");
    first.focus();
    fireEvent.keyDown(first, {key:"ArrowRight"});
    expect(last).toHaveFocus();
    expect(onChange).toHaveBeenLastCalledWith("c");
    fireEvent.keyDown(last, {key:"ArrowRight"});
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, {key:"End"});
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, {key:"Home"});
    expect(first).toHaveFocus();
  });

  it.each([[-10,100,0,100],[150,100,100,100],[NaN,100,0,100],[50,0,50,100]])("keeps progress semantics within its visual range (%s/%s)", (value,max,expectedValue,expectedMax) => {
    render(<ProgressBar value={value} max={max} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(expectedValue));
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuemax", String(expectedMax));
  });

  it("renders form grids and checkbox fields with consistent semantics", () => {
    render(<FormGrid columns={2}><CheckboxField name="enabled" label="Enabled" hint="Applies immediately" /></FormGrid>);
    expect(screen.getByLabelText("Enabled")).toHaveAttribute("name", "enabled");
    expect(screen.getByText("Applies immediately")).toBeVisible();
  });

  it("provides an accessible icon-only action", () => {
    const onClick = vi.fn();
    render(<IconButton label="Delete" tone="danger" onClick={onClick}>×</IconButton>);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("reveals an All sections chooser only when a tab strip overflows horizontally", async () => {
    const onChange = vi.fn();
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const scrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
    try {
      Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 200 });
      Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 520 });
      const { I18nProvider } = await import("@/lib/i18n/provider");
      render(
        <I18nProvider initialLocale="en">
          <SegmentedTabs ariaLabel="Sections" value="a" onChange={onChange} items={[{ id: "a", label: "General" }, { id: "b", label: "Advanced" }]} />
        </I18nProvider>,
      );
      const menuTrigger = screen.getByRole("button", { name: "All sections" });
      fireEvent.click(menuTrigger);
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Advanced" }));
      expect(onChange).toHaveBeenCalledWith("b");
    } finally {
      if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      if (scrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidth);
      else delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
    }
  });

  it("names the current tab only in the strip, and fades the strip at the edge where more tabs follow", async () => {
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const scrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
    try {
      Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 200 });
      Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 520 });
      const { I18nProvider } = await import("@/lib/i18n/provider");
      render(
        <I18nProvider initialLocale="en">
          <SegmentedTabs ariaLabel="Sections" value="a" onChange={vi.fn()} items={[{ id: "a", label: "General" }, { id: "b", label: "Advanced" }]} />
        </I18nProvider>,
      );
      // One "General": the tab. The heading that repeated it above the strip is gone.
      expect(screen.getAllByText("General")).toHaveLength(1);
      const strip = screen.getByRole("tablist", { name: "Sections" });
      const frame = strip.parentElement!;
      expect(frame).toHaveAttribute("data-tab-fade", "end");
      Object.defineProperty(strip, "scrollLeft", { configurable: true, value: 160 });
      fireEvent.scroll(strip);
      expect(frame).toHaveAttribute("data-tab-fade", "both");
      Object.defineProperty(strip, "scrollLeft", { configurable: true, value: 320 });
      fireEvent.scroll(strip);
      expect(frame).toHaveAttribute("data-tab-fade", "start");
    } finally {
      if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      if (scrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidth);
      else delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
    }
  });

  it("recovers a failed lazy panel load via retryPanel without losing parent props", async () => {
    const { retryPanel } = await import("../lazy-panel");
    const { I18nProvider } = await import("@/lib/i18n/provider");
    let attempts = 0;
    function LoadedPanel({ greeting }: { greeting: string }) { return <p>{greeting}</p>; }
    const load = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("chunk offline");
      return LoadedPanel;
    });
    const Fallback = retryPanel(load);
    render(<I18nProvider initialLocale="en"><Fallback greeting="Loaded after retry" /></I18nProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("This panel could not be loaded.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Loaded after retry")).toBeInTheDocument();
  });
});
