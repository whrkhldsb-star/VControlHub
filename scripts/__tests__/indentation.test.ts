import { describe, expect, it } from "vitest";

import { withTwoSpaces } from "../indentation";

describe("indentation of a source file", () => {
  it("is two spaces for each tab a line begins with, in comments and templates too", () => {
    expect(withTwoSpaces("if (a) {\n\t/**\n\t * Why.\n\t */\n\tq = `\n\t\tSELECT 1`;\n}\n"))
      .toBe("if (a) {\n  /**\n   * Why.\n   */\n  q = `\n    SELECT 1`;\n}\n");
  });

  it("keeps the spaces that line something up, and a tab further along the line", () => {
    expect(withTwoSpaces("let a = 1,\n\t  b = 2; //\there\n \tc = 3;\n")).toBe("let a = 1,\n    b = 2; //\there\n   c = 3;\n");
  });
});
