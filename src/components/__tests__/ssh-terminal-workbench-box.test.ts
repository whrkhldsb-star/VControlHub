import { describe, expect, it } from "vitest";

import { workbenchBox } from "../use-ssh-terminal-workbench";

const phone = { width: 390, height: 844 };

describe("workbenchBox", () => {
  it("[F-03] fills a phone's screen while its keyboard is down", () => {
    expect(workbenchBox(false, { height: 844, offsetTop: 0 }, null, phone)).toEqual({ height: "844px", transform: undefined });
  });

  it("[F-03] sits on a phone's keyboard: shorter, and lifted to the foot of what is still visible", () => {
    expect(workbenchBox(false, { height: 500, offsetTop: 0 }, null, phone)).toEqual({ height: "500px", transform: "translateY(-344px)" });
    // iOS also scrolls the page under the keyboard.
    expect(workbenchBox(false, { height: 500, offsetTop: 100 }, null, phone)).toEqual({ height: "500px", transform: "translateY(-244px)" });
  });

  it("keeps a height the user dragged on a phone while it fits", () => {
    expect(workbenchBox(false, { height: 844, offsetTop: 0 }, 420, phone)).toEqual({ height: "420px", transform: undefined });
    expect(workbenchBox(false, { height: 380, offsetTop: 0 }, 420, phone)).toEqual({ height: "380px", transform: "translateY(-464px)" });
  });

  it("leaves a wider screen's floating workbench to its own height", () => {
    expect(workbenchBox(false, { height: 900, offsetTop: 0 }, null, { width: 1440, height: 900 })).toEqual({ height: undefined });
  });

  it("gives full screen the visible area wherever the browser scrolled it", () => {
    expect(workbenchBox(true, { height: 500, offsetTop: 120 }, null, phone)).toEqual({ height: "500px", transform: "translateY(120px)" });
  });
});
