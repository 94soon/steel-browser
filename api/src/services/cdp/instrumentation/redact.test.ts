import { describe, expect, it } from "vitest";
import { SECRET_MASK as X } from "../../commands/secrets.js";
import { maskValues, redactMessage, redactUrl } from "./redact.js";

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
    ["timeout of 120000 ms exceeded, started at 1767384000123"],
    ["the limit is 1048576 bytes, got a length of 2097153"],
    ["failed on 2027-01-03 05:10:22 with error code 2147024891"],
    ["chunk 482913.js failed after 0.30000000000000004 s"],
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
    ["a phone number", "010-1234-5678"],
    ["a birthday and more", "1990-05-12"],
    ["a one-time code", "482913"],
  ])("hides %s wherever it is", (_, secret) => {
    expect(redactMessage(`got ${secret} back`)).toMatch(new RegExp(`^got [.${X}]+ back$`));
  });

  it.each(["account 1767384000", "your code is 300000", "인증번호: 200000"])(
    "hides a number after a word for a secret: %s",
    (message) => {
      expect(redactMessage(message)).toContain(X);
      expect(redactMessage(message)).not.toMatch(/\d/);
    },
  );

  it("hides a card number even where a count is expected", () => {
    expect(redactMessage("length 4242424242424242, length 4242424242424241")).toBe(
      `length ${X}, length 4242424242424241`,
    );
  });

  it("is not slowed down by a message made to be slow", () => {
    const pieces = ["a", "=", '"', '"a":"', "\\", "a=1;", "1 ", "a/", ":1", "password", "?", ', "'];
    const startedAt = performance.now();
    for (const piece of pieces) redactMessage(piece.repeat(20_000 / piece.length));
    expect(performance.now() - startedAt).toBeLessThan(3000);
  });
});

it("hides every value, however many there are", () => {
  const values = Array.from({ length: 300 }, (_, index) => `${index}-`.padEnd(1000, "v"));
  const hide = maskValues(values);
  for (const value of [values[0], values[299]]) expect(hide(value)).toBe(X);
});
