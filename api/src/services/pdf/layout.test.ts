import { describe, expect, test } from "vitest";
import { layOut, type TextPiece } from "./layout.js";

/** Text at x and y. Each character is half the font size wide. */
function at(x: number, y: number, str: string, size = 10, changes: Partial<TextPiece> = {}) {
  return {
    ...{ str, transform: [size, 0, 0, size, x, y], width: (str.length * size) / 2 },
    ...{ dir: "ltr", hasEOL: false },
    ...changes,
  };
}

const space = at(0, 0, " ");
const end = at(0, 0, "", 10, { hasEOL: true });

describe("layOut", () => {
  test.each<[string, TextPiece[], string]>([
    [
      "a power with an index, whose parts pdf.js puts on lines of their own",
      [at(0, 100, "10000"), end, at(25, 104, "2i/d", 7), at(39, 103, "model", 5), end],
      "10000^{2i/dmodel}",
    ],
    [
      "an index over another one, and the text after them",
      [at(0, 100, "W"), at(5, 104, "Q", 7), at(5, 97, "i", 7), space, at(12, 100, "is")],
      "W^{Q}_{i} is",
    ],
    [
      "the cells of a table",
      [at(0, 100, "Layer"), space, at(60, 100, "O(n"), at(75, 104, "2", 7), at(79, 100, ")")],
      "Layer | O(n^{2})",
    ],
    [
      "words and lines",
      [at(0, 100, "one"), space, at(20, 100, "two"), end, at(0, 88, "three")],
      "one two\nthree",
    ],
    ["small letters on the same line", [at(0, 100, "S"), at(5, 100, "ELF", 8)], "SELF"],
    ["a large first letter", [at(0, 80, "O", 40), at(22, 100, "nce upon")], "O\nnce upon"],
    ["columns", [at(200, 100, "right"), at(0, 100, "left")], "right\nleft"],
    [
      "turned text as it comes",
      [
        at(0, 0, "ar", 10, { transform: [0, 10, -10, 0, 5, 5] }),
        at(0, 0, "Xiv", 10, { transform: [0, 10, -10, 0, 5, 15], hasEOL: true }),
        at(0, 100, "Title"),
      ],
      "arXiv\nTitle",
    ],
  ])("keeps %s", (_name, pieces, text) => {
    expect(layOut(pieces)).toBe(text);
  });
});
