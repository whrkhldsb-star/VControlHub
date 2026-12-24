import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Pagination } from "../pagination";

vi.mock("@/lib/i18n/use-locale", () => ({
  useI18n: () => ({
    t: (key: string, range?: { start: number | string; end: number | string; total: number | string }) =>
      range ? `${range.start}–${range.end} / ${range.total}` : key,
  }),
}));

describe("Pagination", () => {
  it("shows the exact one-item last page above the safe integer limit", () => {
    render(<Pagination page={180143985094821} pageSize={50} totalItems="9007199254741001" onPageChange={vi.fn()} />);
    expect(screen.getByText("9007199254741001–9007199254741001 / 9007199254741001")).toBeInTheDocument();
    expect(screen.getByRole("spinbutton")).toHaveAttribute("max", "180143985094821");
    expect(screen.getByRole("button", { name: "common.pagination.next" })).toBeDisabled();
  });

  it("shows nothing where everything fits on one page, also in the smallest size to choose", () => {
    const { container, rerender } = render(<Pagination page={1} pageSize={50} totalItems={0} onPageChange={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<Pagination page={1} pageSize={50} totalItems="50" onPageChange={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<Pagination page={1} pageSize={50} totalItems={26} onPageChange={vi.fn()} onPageSizeChange={vi.fn()} />);
    expect(screen.getByRole("combobox")).toBeInTheDocument();
    // The last row of a second page was just removed: the way back stays.
    rerender(<Pagination page={2} pageSize={50} totalItems={50} onPageChange={vi.fn()} />);
    expect(screen.getByRole("button", { name: "common.pagination.previous" })).toBeEnabled();
  });

  it("disables navigation at the first and last pages", () => {
    const onPageChange = vi.fn();
    const { rerender } = render(<Pagination page={1} pageSize={50} totalItems={101} onPageChange={onPageChange} />);
    expect(screen.getByRole("button", { name: "common.pagination.previous" })).toBeDisabled();
    rerender(<Pagination page={3} pageSize={50} totalItems={101} onPageChange={onPageChange} />);
    expect(screen.getByRole("button", { name: "common.pagination.next" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "common.pagination.previous" }));
    expect(onPageChange).toHaveBeenCalledWith(2);
  });

  it("submits a page jump and rejects out-of-range values", () => {
    const onPageChange = vi.fn();
    render(<Pagination page={1} pageSize={50} totalItems={1208} onPageChange={onPageChange} />);
    const input = screen.getByRole("spinbutton");
    fireEvent.change(input, { target: { value: "25" } });
    fireEvent.submit(input.closest("form")!);
    expect(onPageChange).toHaveBeenLastCalledWith(25);
    fireEvent.change(input, { target: { value: "26" } });
    fireEvent.submit(input.closest("form")!);
    expect(onPageChange).toHaveBeenCalledOnce();
  });

  it("turns the pages of a list the server renders by links, back to the last one from past the end", () => {
    const link = (name: string) => screen.getByRole("link", { name: `common.pagination.${name}` });
    const { rerender } = render(<Pagination page={2} pageSize={50} totalItems={101} pageHref="/shares?q=a" />);
    expect(link("previous")).toHaveAttribute("href", "/shares?q=a");
    expect(link("next")).toHaveAttribute("href", "/shares?q=a&page=3");
    rerender(<Pagination page={99} pageSize={50} totalItems={101} pageHref="/shares" />);
    expect(link("previous")).toHaveAttribute("href", "/shares?page=3");
    expect(screen.getByRole("button", { name: "common.pagination.next" })).toBeDisabled();
  });

  it("keeps focus controls mounted but disabled during loading", () => {
    const onPageChange = vi.fn();
    const onPageSizeChange = vi.fn();
    const { rerender } = render(<Pagination page={2} pageSize={50} totalItems={1208} onPageChange={onPageChange} onPageSizeChange={onPageSizeChange} />);
    const next = screen.getByRole("button", { name: "common.pagination.next" });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "100" } });
    expect(onPageSizeChange).toHaveBeenCalledWith(100);
    rerender(<Pagination page={2} pageSize={50} totalItems={1208} loading onPageChange={onPageChange} onPageSizeChange={onPageSizeChange} />);
    expect(screen.getByRole("button", { name: "common.pagination.next" })).toBe(next);
    for (const control of [...screen.getAllByRole("button"), screen.getByRole("combobox"), screen.getByRole("spinbutton")]) {
      expect(control).toBeDisabled();
    }
  });
});
