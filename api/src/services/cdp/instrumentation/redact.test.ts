import { describe, expect, it } from "vitest";
import { SECRET_MASK as X } from "../../commands/secrets.js";
import { maskValues, redactMessage, redactUrl, TypedText } from "./redact.js";

describe("redactUrl", () => {
  it.each([
    ["https://a.example/p?token=abc#frag", "https://a.example/p"],
    ["https://a.example/p#access_token=abc", "https://a.example/p"],
    ["https://user:pw@a.example/p", "https://a.example/p"],
    ["https://a.example/app.js?v=secret:10:5", "https://a.example/app.js:10:5"],
    ["https://a.example/otp?code=1234:5678", "https://a.example/otp"],
    ["https://a.example/main.5f2a9c1b3d4e6f7a.js:1:234567", null],
    ["https://a.example/reset/5f2a9c1b3d4e6f7a8b9c", `https://a.example/reset/${X}`],
    ["data:text/html,<p>secret</p>", "data:"],
    ["blob:https://a.example/5f2a", "blob:"],
    ["/relative?token=abc", "/relative"],
  ])("%s", (url, expected) => {
    expect(redactUrl(url)).toBe(expected ?? url);
  });
});

describe("redactMessage", () => {
  it.each([
    [
      "TypeError: Cannot read properties of undefined (reading 'name')\n    at render (app.js:10:5)",
    ],
    ["Access to fetch at 'https://api.example/v1/items' has been blocked by CORS policy"],
    ["Failed to load module script: expected a JavaScript module script"],
    ["InvalidTokenError: expired"],
    [`SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`],
    ["Minified React error #418; visit https://react.dev/errors/418 for the full message"],
    ["evaluating 'user?.name'"],
  ])("keeps what helps to find the error: %s", (message) => {
    expect(redactMessage(message)).toBe(message);
  });

  it.each([
    ["a query", "GET https://a.example/p?email=SECRET&x=1 failed"],
    ["a query without a host", "GET /api/p?SECRET failed"],
    ["a fragment", "opened /callback#id_token=SECRET"],
    ["a sign-in in an address", "fetch https://bob:SECRET@a.example/"],
    ["a data address", "can't load data:text/plain,SECRET"],
    ["an address as a token", "token=https://a.example/SECRET"],
    ["a cookie header", "Cookie: theme=SECRET"],
    ["a set-cookie header", '{"set-cookie": "a=SECRET; Path=/"}'],
    ["document.cookie", "theme=dark; lang=SECRET"],
    ["an authorization header", "Authorization: Custom SECRET"],
    ["a bearer token", "sent Bearer SECRET"],
    ["a password", "login failed, password: SECRET"],
    ["a quoted password", "password='my SECRET'"],
    ["a prefixed name", "MY_APP_TOKEN=SECRET"],
    ["escaped JSON", '{\\"accessToken\\":\\"SECRET\\"}'],
    ["a JSON body", 'request failed {"name":"Bob SECRET","age":41}'],
    ["cut-off JSON", '{"name":"Bob SECRET'],
    ["a quoted response", `Unexpected token 's', "SECRET b"... is not valid JSON`],
  ])("hides %s", (_, message) => {
    expect(redactMessage(message)).not.toContain("SECRET");
  });

  it.each([
    ["a JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P"],
    ["a UUID", "1b4e28ba-2fa1-11d2-883f-0016d3cca427"],
    ["a hex key", "9f86d081884c7d659a2feaa0c55ad015"],
    ["base64", "q83vEjRWeJC/7d+qu8zd7v8BI0VniavN7w=="],
    ["a card number", "4242 4242 4242 4242"],
    ["a one-time code", "482913"],
  ])("hides %s wherever it is", (_, secret) => {
    expect(redactMessage(`got ${secret} back`)).toMatch(new RegExp(`^got [.${X}]+ back$`));
  });

  it("is not slowed down by a message made to be slow", () => {
    const pieces = ["a", "=", '"', '"a":"', "\\", "a=1;", "1 ", "a/", ":1", "password", "?", ', "'];
    const startedAt = performance.now();
    for (const piece of pieces) redactMessage(piece.repeat(20_000 / piece.length));
    expect(performance.now() - startedAt).toBeLessThan(3000);
  });
});

describe("TypedText", () => {
  const typed = (...values: [string, boolean?][]) => {
    const text = new TypedText();
    for (const [value, sensitive = false] of values) text.add(value, sensitive);
    return text;
  };

  it.each([
    ["as it is", "no user Bob Lee", `no user ${X}`],
    ["in lower case", "no user bob lee", `no user ${X}`],
    ["encoded in an address", "GET /users/Bob%20Lee", `GET /users/${X}`],
  ])("hides it %s", (_, message, expected) => {
    expect(typed(["Bob Lee"]).hide(message)).toBe(expected);
  });

  it("hides what was typed so far, and short codes only as whole words", () => {
    const text = typed(["hunt"], ["hunter2!"], ["123", true], ["ab"], ["next"]);
    expect(text.hide("hunt, hunter2!, 123, 1234, ab")).toBe(`${X}, ${X}, ${X}, 1234, ab`);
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

  it("hides each line and each part of a long text", () => {
    const long = Array.from({ length: 400 }, (_, index) => `word${index}`).join(" ");
    const text = typed([`first line\n${long}`]);
    expect(text.hide("got first line")).toBe(`got ${X}`);
    expect(text.hide(long)).not.toMatch(/word/);
  });

  it("keeps a password while a long text is typed after it", () => {
    const text = typed(["correct horse", true]);
    for (let length = 4; length < 1000; length++) text.add("x".repeat(length), false);
    expect(text.hide("correct horse")).toBe(X);
  });
});

it("hides every value, however many there are", () => {
  const values = Array.from({ length: 300 }, (_, index) => `${index}-`.padEnd(1000, "v"));
  const hide = maskValues(values);
  for (const value of [values[0], values[299]]) expect(hide(value)).toBe(X);
});
