import { describe, expect, it } from "vitest";
import { SECRET_MASK as X } from "../../commands/secrets.js";
import { TypedText } from "./typed-text.js";

const typed = (...values: [string, boolean?][]) => {
  const text = new TypedText();
  for (const [value, sensitive = false] of values) text.add(value, sensitive);
  return text;
};

describe("TypedText", () => {
  it.each([
    ["as it is", "no user Bob Lee!", `no user ${X}!`],
    ["in other cases", "no user BOB lee", `no user ${X}`],
    ["with other gaps", "no user bob-lee, bob_lee, Bob\u00a0 Lee", `no user ${X}, ${X}, ${X}`],
    ["in an address", "GET /users/Bob%20Lee?q=Bob+Lee", `GET /users/${X}?q=${X}`],
    ["in JSON", "got \\u0042ob Lee\\n", `got ${X}\\n`],
    ["in HTML", "<b>Bob&nbsp;L&#101;e</b>", `<b>${X}</b>`],
    ["only its words", "no Bob, no LEE", `no ${X}, no ${X}`],
  ])("hides it %s", (_, message, expected) => {
    expect(typed(["Bob Lee"], ["next"]).hide(message)).toBe(expected);
  });

  it.each([0, 1, 2])("hides it in base64, after %i other bytes", (before) => {
    const encoded = Buffer.from(`${"#".repeat(before)}correct horse!!`).toString("base64");
    const left = typed(["correct horse"]).hide(encoded).replace(X, "");
    // Those around it, which hold a part of a letter at most.
    expect(left.length).toBeLessThanOrEqual(8);
  });

  it("hides a part of a longer text", () => {
    const text = typed(
      ["bob.lee@mail.example"],
      ["4242 4242 4242 4281"],
      ["서울시 강남구 역삼동 12"],
    );
    expect(text.hide("no mailbox bob.lee@mail.ex...")).toBe(`no mailbox ${X}...`);
    expect(text.hide("hello bob, card ending in 4281")).toBe(`hello ${X}, card ending in ${X}`);
    expect(text.hide("강남구는 배송 불가")).toBe(`${X}는 배송 불가`);
  });

  it("hides shorter parts of a password", () => {
    expect(typed(["Tr0ub4dor&3", true]).hide("starts with Tr0ub4")).toBe(`starts with ${X}`);
  });

  it("keeps ordinary words of a sentence, and the start of addresses", () => {
    const text = typed(["the cart shows an error when I pay"], ["https://www.a.example/me"]);
    const message = "error: cart failed at https://www.b.example/";
    expect(text.hide(message)).toBe(message);
  });

  it("hides what was typed so far, and short texts only as whole words", () => {
    const text = typed(["hunt"], ["hunter2!"], ["123", true], ["a"], ["ab"], ["next"]);
    expect(text.hide("hunt, hunter2!, 123, 1234, ab, a, tab")).toBe(
      `${X}, ${X}, ${X}, 1234, ${X}, a, tab`,
    );
  });

  it.each(["1--2", "ben_", "İb"])("hides a short text in any case: %s", (value) => {
    const text = typed([value], ["next"]);
    expect(text.hide(`got ${value}!`)).toBe(`got ${X}!`);
    expect(text.hide(`got ${value.toLowerCase()}!`)).toBe(`got ${X}!`);
  });

  it("keeps the line numbers of scripts", () => {
    const message = "at app.js:10:5 and https://a.example/cart:10:5, got";
    expect(typed(["10"], ["5"]).hide(`${message} 10`)).toBe(`${message} ${X}`);
  });

  it("hides even a single letter while it is the newest", () => {
    expect(typed(["x"]).hide("invalid x, next")).toBe(`invalid ${X}, next`);
    expect(typed(["("]).hide("invalid (")).toBe(`invalid ${X}`);
  });

  it("hides short Korean names, also with a particle", () => {
    expect(typed(["김철수"], ["서울"], ["next"]).hide("김철수님은 서울에 없음")).toBe(
      `${X}님은 ${X}에 없음`,
    );
  });

  it("hides each line of a long text", () => {
    const long = Array.from({ length: 400 }, (_, index) => `word${index}`).join(" ");
    const text = typed([`first line\n${long}`]);
    expect(text.hide("got first line")).toBe(`got ${X}`);
    expect(text.hide(long)).toBe(X);
  });

  it("keeps passwords when there is too much to remember", () => {
    const text = typed(["correct horse", true], ["blue whale"]);
    for (let index = 0; index < 60; index++) text.add(`${index} `.repeat(300), false);
    expect(text.hide("correct horse, blue whale")).toBe(`${X}, blue whale`);
  });

  it("stays fast with much text", () => {
    const text = new TypedText();
    for (let index = 0; index < 24; index++) text.add(`${index}-비밀 `.repeat(150), true);
    const startedAt = performance.now();
    text.hide("%EC%84%9C 1 ".repeat(1600));
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});
