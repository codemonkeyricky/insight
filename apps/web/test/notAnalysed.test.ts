import { describe, expect, it } from "vitest";
import { notAnalysedLines } from "../src/notAnalysed.js";

describe("notAnalysedLines", () => {
  it("gives no lines for undefined lenses", () => {
    expect(notAnalysedLines(undefined)).toEqual([]);
  });

  it("gives the exact sorted strings across two lenses", () => {
    const lenses = [
      {
        title: "Zeta",
        notAnalysed: [{ feature: "routes", frontend: "Vue" }],
      },
      {
        title: "Alpha",
        notAnalysed: [
          { feature: "hooks", frontend: "React" },
          { feature: "components", frontend: "Svelte" },
        ],
      },
    ];
    expect(notAnalysedLines(lenses)).toEqual([
      "Alpha: components not analysed for Svelte",
      "Alpha: hooks not analysed for React",
      "Zeta: routes not analysed for Vue",
    ]);
  });

  it("adds nothing for a lens without the field", () => {
    expect(notAnalysedLines([{ title: "Plain" }])).toEqual([]);
  });
});
