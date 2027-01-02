import type { BrowserOutput } from "./runners/runner.js";

const MAX_LINES = 20;
const MAX_LENGTH = 300;
/** pino's number for a warning. */
const WARNING = 40;

/** Browsers that were opened with an older image also log addresses, and pages choose those. */
function clean(text: string): string {
  return text
    .replace(/[?#][^\s"'`<>)]*/g, "")
    .replace(/(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}/gi, "…")
    .slice(0, MAX_LENGTH);
}

/** A line of steel-browser's own log in short, when it is a warning or worse. */
function fromJson(line: string): string | undefined {
  try {
    const { level, msg, err, name } = JSON.parse(line);
    if (!(level >= WARNING)) return undefined;
    return [msg, err?.type ?? name, err?.message].filter(Boolean).join(" | ");
  } catch {
    return undefined;
  }
}

/**
 * The end of what a browser's container wrote, to tell why it stopped. Ordinary lines are left
 * out, because they say what the browser was used for. Node.js writes its own crashes to stderr.
 */
export function lastWords({ stdout, stderr }: BrowserOutput): string[] {
  const warnings = stdout.split("\n").flatMap((line) => fromJson(line) ?? []);
  const crash = stderr.split("\n").filter((line) => line.trim());
  const half = MAX_LINES / 2;
  return [...warnings.slice(-half), ...crash.slice(-half)].map(clean);
}
