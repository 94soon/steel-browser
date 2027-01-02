import { expect, it } from "vitest";
import { generateFingerprint } from "./fingerprint.js";

const linuxChrome = {
  devices: ["desktop" as const],
  operatingSystems: ["linux" as const],
  locales: ["en-US", "en"],
  screen: { minWidth: 1920, maxWidth: 1920, minHeight: 1080, maxHeight: 1080 },
};

it("keeps to the options, also when one generator makes several fingerprints", () => {
  const phone = generateFingerprint({ devices: ["mobile"], locales: ["en-US", "en"] });
  const { navigator, screen } = generateFingerprint({
    ...linuxChrome,
    browsers: [{ name: "chrome" }],
  }).fingerprint;

  expect(phone.fingerprint.navigator.userAgent).toMatch(/Mobile|Android|iPhone/);
  expect(navigator.userAgent).toMatch(/Linux.* Chrome\//);
  expect(screen).toMatchObject({ width: 1920, height: 1080 });
});

it("gives up an impossible screen before a current version of Chrome", () => {
  const { navigator } = generateFingerprint({
    ...linuxChrome,
    browsers: [{ name: "chrome", minVersion: 146 }],
    screen: { minWidth: 1234, maxWidth: 1234, minHeight: 777, maxHeight: 777 },
  }).fingerprint;

  expect(Number(/Chrome\/(\d+)/.exec(navigator.userAgent)![1])).toBeGreaterThanOrEqual(146);
});

it("throws instead of choosing another browser", () => {
  const browsers = [{ name: "chrome" as const, minVersion: 9999 }];

  expect(() => generateFingerprint({ ...linuxChrome, browsers })).toThrow();
});
