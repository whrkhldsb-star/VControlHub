import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  PageShell,
  PageHeader,
  EmptyState,
  StatCard,
  StatGrid,
  ListPanel,
  ListRow,
  SurfacePanel,
  Toolbar,
  Card,
} from "../page-shell";

describe("PageShell Components", () => {
  describe("PageShell", () => {
    it("renders children", () => {
      render(
        <PageShell>
          <div data-testid="child-content">Child</div>
        </PageShell>
      );
      expect(screen.getByTestId("child-content")).toBeInTheDocument();
    });
  });

  describe("PageHeader", () => {
    it("renders title, eyebrow, and description", () => {
      render(
        <PageHeader
          eyebrow="Eyebrow Text"
          title="Test Title"
          description="Test Description"
        />
      );
      expect(screen.getByText("Test Title")).toBeInTheDocument();
      expect(screen.getByText("Eyebrow Text")).toBeInTheDocument();
      expect(screen.getByText("Test Description")).toBeInTheDocument();
    });

    it("renders children action area", () => {
      render(
        <PageHeader eyebrow="Actions" title="Title">
          <button type="button">Click Me</button>
        </PageHeader>
      );
      expect(screen.getByRole("button", { name: "Click Me" })).toBeInTheDocument();
    });
  });

  describe("EmptyState", () => {
    it("renders simple text", () => {
      render(<EmptyState text="Nothing here" />);
      expect(screen.getByText("Nothing here")).toBeInTheDocument();
    });

    it("renders boxed variant with text", () => {
      render(<EmptyState text="Boxed empty" variant="boxed" />);
      expect(screen.getByText("Boxed empty")).toBeInTheDocument();
    });
  });

  describe("StatCard", () => {
    it("renders label, value, and detail", () => {
      render(<StatCard label="Total Users" value={100} detail="Active" />);
      expect(screen.getByText("Total Users")).toBeInTheDocument();
      expect(screen.getByText("100")).toBeInTheDocument();
      expect(screen.getByText("Active")).toBeInTheDocument();
    });
  });

  describe("List layout primitives", () => {
    it("renders StatGrid children", () => {
      render(
        <StatGrid cols={2}>
          <StatCard label="A" value="1" />
          <StatCard label="B" value="2" />
        </StatGrid>
      );
      expect(screen.getByText("A")).toBeInTheDocument();
      expect(screen.getByText("B")).toBeInTheDocument();
    });

    it("lets an odd last card take the whole row wherever the grid has two columns", () => {
      // jsdom lays nothing out: the contract is the rule on the grid, checked in a browser at 360, 390 and 820 px.
      const { container, rerender } = render(
        <StatGrid cols={3}>
          <StatCard label="A" value="1" />
          <StatCard label="B" value="2" />
          <StatCard label="C" value="3" />
        </StatGrid>,
      );
      const grid = container.querySelector("[data-stat-grid]")!;
      expect(grid).toHaveClass("min-[341px]:max-lg:[&>*:last-child:nth-child(odd)]:col-span-2");
      rerender(<StatGrid cols={2}><StatCard label="A" value="1" /></StatGrid>);
      expect(container.querySelector("[data-stat-grid]")).toHaveClass("min-[341px]:[&>*:last-child:nth-child(odd)]:col-span-2");
    });

    it("renders ListPanel header, count, description, and rows", () => {
      render(
        <ListPanel title="Records" description="Helper copy" count={2}>
          <ListRow>Row one</ListRow>
          <ListRow>Row two</ListRow>
        </ListPanel>
      );
      expect(screen.getByText("Records")).toBeInTheDocument();
      expect(screen.getByText("Helper copy")).toBeInTheDocument();
      expect(screen.getByText("2")).toBeInTheDocument();
      expect(screen.getByText("Row one")).toBeInTheDocument();
      expect(screen.getByText("Row two")).toBeInTheDocument();
    });

    it("renders Card, SurfacePanel and Toolbar", () => {
      render(
        <>
          <Card>Card content</Card>
          <Toolbar>
            <span>Filter</span>
          </Toolbar>
          <SurfacePanel title="Create" description="Form help">
            <input aria-label="Name" />
          </SurfacePanel>
        </>
      );
      expect(screen.getByText("Card content")).toHaveAttribute("data-card");
      expect(screen.getByText("Filter")).toBeInTheDocument();
      expect(screen.getByText("Create")).toBeInTheDocument();
      expect(screen.getByText("Form help")).toBeInTheDocument();
      expect(screen.getByLabelText("Name")).toBeInTheDocument();
    });
  });
});
