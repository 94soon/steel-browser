import { describe, expect, it } from "vitest";
import { defuddle, DefuddleError } from "../defuddle";

const options = { separateMarkdown: true, useAsync: false };
const nested = (depth: number) => `${"<div>".repeat(depth)}deep${"</div>".repeat(depth)}`;

describe("defuddle", () => {
  it("gives up on a page that takes too long, keeps the server free, and goes on", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const slow = defuddle({ html: nested(5000), options }, 1000);
    const next = defuddle({
      html: "<html><body><p>Still works</p></body></html>",
      options: { ...options, contentSelector: "body" },
    });
    await expect(slow).rejects.toThrow(DefuddleError);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(50);
    expect((await next).contentMarkdown).toContain("Still works");
  });
});
