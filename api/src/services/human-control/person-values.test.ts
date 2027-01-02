import { describe, expect, test } from "vitest";
import { SECRET_MASK as MASK } from "../commands/secrets.js";
import { hideIn, PersonValues } from "./person-values.js";

const typed = (...values: string[]) => {
  const result = new PersonValues();
  for (const value of values) result.add(value);
  return result;
};

describe("values that a person typed", () => {
  test.each([
    ["as it was typed", "code 482913 sent", `code ${MASK} sent`],
    ["with spaces", "482 913", MASK],
    ["with dashes", "482-913", MASK],
    ["in an address", "https://a.test/?otp=482913&x=1", `https://a.test/?otp=${MASK}&x=1`],
  ])("hides a code %s", (_, text, hidden) => {
    expect(typed("482913").hide(text)).toBe(hidden);
  });

  test("hides other forms of a value", () => {
    const values = typed("jun+1@Example.com", 'a "b" & c');
    expect(values.hide("?m=jun%2B1%40Example.com")).toBe(`?m=${MASK}`);
    expect(values.hide("JUN+1@EXAMPLE.COM")).toBe(MASK);
    expect(values.hide("<p>a &quot;b&quot; &amp; c</p>")).toBe(`<p>${MASK}</p>`);
  });

  test("hides a value that was typed with spaces when they are gone", () => {
    expect(typed("4111 1111 1111 1111").hide("4111111111111111")).toBe(MASK);
  });

  test("hides the whole value when another one is a part of it", () => {
    expect(typed("secret", "secret-word").hide("x secret-word x")).toBe(`x ${MASK} x`);
  });

  test("leaves short values alone, because they are in ordinary words", () => {
    const values = typed("12");
    expect(values.hide("12 items")).toBe("12 items");
    expect(values.any).toBe(true);
    expect(typed("да").hide("всегда да")).toBe("всегда да");
    expect(typed("민준").hide("민준 님")).toBe(`${MASK} 님`);
  });

  test("hides short words of Korean, Japanese and Chinese, but not what was typed before them", () => {
    const values = new PersonValues();
    for (const text of ["서", "서울", "서울역"]) values.addChange(text);
    expect(values.hide("서울역, 서울")).toBe(`${MASK}, 서울`);
    expect(values.forSearch()).toEqual(["서울역"]);
  });

  test("leaves the refs that the AI needs alone", () => {
    expect(typed("1234").hide('button "1234" [ref=e1234]')).toBe(`button "${MASK}" [ref=e1234]`);
  });

  test("puts single keys together, one box per digit or not", () => {
    const values = new PersonValues();
    for (const key of "48291") values.key(key);
    values.erase();
    for (const key of "13") values.key(key);
    expect(values.hide("482913, 48291")).toBe(`${MASK}, ${MASK}`);
    values.endKeys();
    values.key("x");
    expect(values.hide("482913")).toBe(MASK);
  });

  test("hides what was in a field on the way, without keeping every step of a long text", () => {
    const values = new PersonValues();
    for (let length = 1; length <= 60; length++)
      values.addChange("abcdefghij".repeat(6).slice(0, length));
    expect(values.hide("?q=abcdefgh ")).toBe(`?q=${MASK} `);
    expect(values.forSearch()).toEqual(["abcdefghij".repeat(6)]);
  });

  test("forgets everything when the browser closes", () => {
    const values = typed("482913");
    values.clear();
    expect(values.hide("482913")).toBe("482913");
    expect(values.any).toBe(false);
  });
});

test("hides the values in an answer, but not its IDs and pictures", () => {
  const hide = (text: string) => typed("aaaa").hide(text);
  const body = {
    next: "aaaa",
    page: { tab: "t1", url: "https://x.test/aaaa", title: "aaaa" },
    results: [{ ok: true, data: "aaaa", value: ["aaaa", 1, null] }],
  };
  expect(hideIn(body, hide)).toEqual({
    next: "aaaa",
    page: { tab: "t1", url: `https://x.test/${MASK}`, title: MASK },
    results: [{ ok: true, data: "aaaa", value: [MASK, 1, null] }],
  });
});
