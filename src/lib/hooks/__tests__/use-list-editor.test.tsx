import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { entryControlId, NEW_ENTRY_BUTTON, useListEditor } from "../use-list-editor";

function List({ entries }: { entries: string[] }) {
  const { open, editing, openNew, openEdit, close } = useListEditor<{ id: string }>();
  return <>
    {open ? null : <button id={NEW_ENTRY_BUTTON} onClick={openNew}>new</button>}
    {entries.map((id) => <button key={id} id={entryControlId(id)} onClick={() => openEdit({ id })}>edit {id}</button>)}
    {open ? <form aria-label={editing ? `change ${editing.id}` : "make"}><button type="button" onClick={close}>close</button></form> : null}
  </>;
}
const press = (name: string) => act(() => screen.getByRole("button", { name }).click());

describe("the form of a list page", () => {
  it("opens for a new entry and gives the focus back to the button, which was drawn anew", () => {
    render(<List entries={[]} />);
    press("new");
    expect(screen.getByRole("form", { name: "make" })).toBeInTheDocument();
    press("close");
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.getByRole("button", { name: "new" })).toHaveFocus();
  });

  it("opens for an entry and gives the focus back to it, or to \"new\" when the entry is gone", () => {
    const { rerender } = render(<List entries={["a", "b"]} />);
    press("edit b");
    expect(screen.getByRole("form", { name: "change b" })).toBeInTheDocument();
    press("close");
    expect(screen.getByRole("button", { name: "edit b" })).toHaveFocus();
    press("edit a");
    rerender(<List entries={["b"]} />);
    press("close");
    expect(screen.getByRole("button", { name: "new" })).toHaveFocus();
  });

  it("does not take the focus when the page opens", () => {
    render(<List entries={["a"]} />);
    expect(document.body).toHaveFocus();
  });
});
