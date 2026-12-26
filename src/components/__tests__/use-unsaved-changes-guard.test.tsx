import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { useUnsavedChangesGuard } from "../use-unsaved-changes-guard";
import { requestNavigation } from "@/lib/forms/navigation-request";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

function Harness({ dirty, onDiscard, onAction }: { dirty: boolean; onDiscard?: () => void; onAction?: () => void }) {
  const { requestAction, requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard });
  return (
    <>
      <a href="/next">Next</a>
      <button type="button" onClick={requestDiscard}>Close</button>
      <button type="button" onClick={() => requestAction(() => onAction?.())}>Switch</button>
      {discardDialog}
    </>
  );
}

describe("useUnsavedChangesGuard", () => {
  /** The browser lands on the entry below the guard's own. */
  const landBelow = () => {
    window.history.replaceState(null, "", window.location.href);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  };
  // Unmounting a dirty form steps back over its extra history entry; in
  // jsdom that popstate would arrive during the next test. Here it arrives at once.
  beforeEach(() => {
    // On top of the history: what an earlier test went back from still counts in its length.
    window.history.pushState(null, "", window.location.href);
    vi.spyOn(window.history, "back").mockImplementation(landBelow);
  });

  it("does not take its own step back for the person pressing Back when the form is dirty again before it lands", async () => {
    const user = userEvent.setup();
    // The browser answers a step back with a popstate a moment later.
    let land = () => {};
    vi.mocked(window.history.back).mockImplementation(() => {
      land = landBelow;
    });
    window.history.replaceState(null, "", window.location.href);
    const view = render(<Harness dirty />);
    // A field typed back to its saved value, and on.
    view.rerender(<Harness dirty={false} />);
    view.rerender(<Harness dirty />);
    view.rerender(<Harness dirty={false} />);
    view.rerender(<Harness dirty />);
    expect(window.history.back).toHaveBeenCalledTimes(1);

    act(() => land());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(window.history.state).toMatchObject({ __vchUnsavedGuard: true });

    // The person's own Back still asks.
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    expect(screen.getByRole("dialog")).toHaveTextContent("当前内容尚未保存");
    await user.click(screen.getByRole("button", { name: "继续编辑" }));

    // Leaving the page steps back over the entry once more; let that land too.
    view.unmount();
    land();
  });

  it("leaves the page where it is when the form is saved in place or an in-page switch closes it", async () => {
    vi.mocked(window.history.back).mockRestore();
    const heard = vi.fn();
    window.addEventListener("popstate", heard);
    window.history.replaceState({}, "", "/servers#servers-create");
    const saved = render(<Harness dirty />);
    saved.rerender(<Harness dirty={false} />);
    await waitFor(() => expect(window.history.state?.__vchUnsavedGuard).toBeUndefined());
    expect(window.location.hash).toBe("#servers-create");

    // Unmounted by a switch to another tab while dirty: that tab stays, it does not go back to the form's.
    const switched = render(<Harness dirty />);
    window.history.replaceState(window.history.state, "", "/servers#servers-sshkeys");
    switched.unmount();
    await waitFor(() => expect(window.history.state?.__vchUnsavedGuard).toBeUndefined());
    expect(window.location.hash).toBe("#servers-sshkeys");
    expect(heard).not.toHaveBeenCalled();
    window.removeEventListener("popstate", heard);
  });

  it("intercepts internal navigation until the user confirms", async () => {
    const user = userEvent.setup();
    render(<Harness dirty />);

    await user.click(screen.getByRole("link", { name: "Next" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("当前内容尚未保存");
    expect(push).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "放弃并离开" }));
    expect(push).toHaveBeenCalledWith("/next");
  });

  it("confirms a dirty modal close and closes a clean modal immediately", async () => {
    const user = userEvent.setup();
    const onDiscard = vi.fn();
    const view = render(<Harness dirty onDiscard={onDiscard} />);

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onDiscard).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "放弃并离开" }));
    expect(onDiscard).toHaveBeenCalledOnce();

    view.rerender(<Harness dirty={false} onDiscard={onDiscard} />);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onDiscard).toHaveBeenCalledTimes(2);
  });

  it("defers non-link actions until dirty changes are discarded", async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<Harness dirty onAction={onAction} />);

    await user.click(screen.getByRole("button", { name: "Switch" }));
    expect(onAction).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "放弃并离开" }));
    expect(onAction).toHaveBeenCalledOnce();
  });

  it("asks before a keyboard shortcut or search result leaves the page", async () => {
    // They called router.push directly; only link clicks were guarded.
    const user = userEvent.setup();
    const navigate = vi.fn();
    push.mockClear();
    render(<Harness dirty />);

    act(() => requestNavigation("/files", navigate));
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveTextContent("当前内容尚未保存");
    await user.click(screen.getByRole("button", { name: "放弃并离开" }));
    expect(push).toHaveBeenCalledWith("/files");
  });

  it("asks only once for a shortcut when several forms are dirty", async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    push.mockClear();
    render(<><Harness dirty /><Harness dirty /></>);

    act(() => requestNavigation("/files", navigate));
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(push).not.toHaveBeenCalled();

    act(() => requestNavigation("/files", navigate));
    await user.click(screen.getByRole("button", { name: "放弃并离开" }));
    expect(push).toHaveBeenCalledExactlyOnceWith("/files");
  });

  it("lets programmatic navigation through when nothing is unsaved", () => {
    const navigate = vi.fn();
    render(<Harness dirty={false} />);
    requestNavigation("/files", navigate);
    expect(navigate).toHaveBeenCalledWith("/files");
  });

  it("answers the browser's Back with the same question", async () => {
    const user = userEvent.setup();
    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
    window.history.replaceState(null, "", window.location.href);
    const start = window.history.length;
    render(<Harness dirty />);
    // An entry for this page sits on top while there are unsaved changes.
    expect(window.history.length).toBe(start + 1);
    expect(window.history.state).toMatchObject({ __vchUnsavedGuard: true });

    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    expect(screen.getByRole("dialog")).toHaveTextContent("当前内容尚未保存");
    await user.click(screen.getByRole("button", { name: "放弃并离开" }));
    expect(go).toHaveBeenCalledWith(-2);
    go.mockRestore();
  });

  it("re-arms Back and programmatic navigation protection after a same-component discard and re-edit", async () => {
    const user = userEvent.setup();
    const navigate = vi.fn();
    push.mockClear();
    const view = render(<Harness dirty />);

    // First discard via internal link (component stays mounted, e.g. query change on same route).
    await user.click(screen.getByRole("link", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "放弃并离开" }));
    expect(push).toHaveBeenCalledWith("/next");

    // Form resets clean, then user edits again.
    view.rerender(<Harness dirty={false} />);
    view.rerender(<Harness dirty />);

    // Both programmatic navigation (GlobalSearch) and browser Back must still prompt.
    act(() => requestNavigation("/files", navigate));
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveTextContent("当前内容尚未保存");
    await user.click(screen.getByRole("button", { name: "继续编辑" }));

    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    expect(screen.getByRole("dialog")).toHaveTextContent("当前内容尚未保存");
  });
});
