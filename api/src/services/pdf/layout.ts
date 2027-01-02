/** A piece of text as pdf.js gives it. */
export interface TextPiece {
  str: string;
  /** The matrix that places it on the page. The last two numbers are where its baseline starts. */
  transform: number[];
  width: number;
  dir: string;
  hasEOL: boolean;
}

interface Run {
  text: string;
  size: number;
  start: number;
  end: number;
  baseline: number;
  /** Whether a space stood before it. */
  spaced: boolean;
}

/** All of these are shares of the font size. */
const SAME_LINE = 0.6;
const SMALL = 0.9;
const TOO_SMALL = 0.4;
const RAISED = 0.15;
const LOWERED = 0.08;
const CELL_GAP = 1.15;
const SPACE_GAP = 0.15;
const STEP_BACK = 0.5;
const SCRIPT_STEP_BACK = 4;

type Level = "" | "^" | "_";

/**
 * The text of a page in the order the PDF has it, with what only the positions tell: `x^{2}` and
 * `x_{i}` for raised and lowered text, and ` | ` between the cells of a table.
 */
export function layOut(pieces: TextPiece[]): string {
  const lines: string[] = [];
  let line: Run[] = [];
  let plain = "";
  let spaced = false;
  let broken = false;
  const endLine = () => {
    if (line.length > 0) {
      lines.push(textOf(line));
    }
    line = [];
    spaced = broken = false;
  };
  const endPlain = () => {
    if (plain) {
      lines.push(plain);
    }
    plain = "";
  };
  for (const piece of pieces) {
    const [a, b, c, d, x, y] = piece.transform as [number, number, number, number, number, number];
    if (!piece.str.trim()) {
      spaced ||= piece.str !== "";
      plain += plain && piece.str;
      if (piece.hasEOL) {
        endPlain();
        broken = true;
      }
      continue;
    }
    // Positions say nothing simple about turned, vertical, and right-to-left text.
    if (a <= 0 || d <= 0 || Math.abs(b) + Math.abs(c) > 0.3 * d || piece.dir !== "ltr") {
      endLine();
      plain += piece.str;
      if (piece.hasEOL) {
        endPlain();
      }
      continue;
    }
    endPlain();
    const run = { text: piece.str, size: d, start: x, end: x + piece.width, baseline: y, spaced };
    if (line.length > 0 && !continues(line, run)) {
      endLine();
      run.spaced = false;
    } else if (broken) {
      // pdf.js breaks the line around a script, with or without a space there.
      run.spaced ||= run.start - line.at(-1)!.end > SPACE_GAP * d;
    }
    line.push(run);
    spaced = false;
    broken = piece.hasEOL;
  }
  endLine();
  endPlain();
  return lines.join("\n");
}

const largest = (line: Run[]) => line.reduce((base, run) => (run.size > base.size ? run : base));

function continues(line: Run[], run: Run): boolean {
  const base = largest(line);
  const size = Math.max(base.size, run.size);
  const small = Math.min(base.size, run.size) / size;
  if (small < TOO_SMALL || Math.abs(run.baseline - base.baseline) > SAME_LINE * size) {
    return false;
  }
  // The lower one of two scripts on the same letter goes back to where the upper one started.
  const back = small < SMALL ? SCRIPT_STEP_BACK : STEP_BACK;
  return run.start > line.at(-1)!.end - back * size;
}

function textOf(line: Run[]): string {
  const base = largest(line);
  let text = "";
  let level: Level = "";
  let end = line[0]!.start;
  for (const run of line) {
    const next = levelOf(run, base);
    const gap = run.start - end;
    const cell = text !== "" && gap > CELL_GAP * base.size;
    const between = cell ? " | " : run.spaced && !text.endsWith(" ") ? " " : "";
    if (next !== level || cell) {
      text = level ? `${text.trimEnd()}}` : text;
      text += between + (next && `${next}{`);
    } else {
      text += between;
    }
    text += run.text;
    level = next;
    end = Math.max(end, run.end);
  }
  return (level ? `${text.trimEnd()}}` : text).trim();
}

function levelOf(run: Run, base: Run): Level {
  const shift = (run.baseline - base.baseline) / base.size;
  if (run.size >= SMALL * base.size) {
    return "";
  }
  return shift > RAISED ? "^" : shift < -LOWERED ? "_" : "";
}
