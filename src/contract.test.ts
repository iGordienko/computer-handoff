// Author: Igor Gordienko
// The version rule and the redaction rule of the contract (PROTOCOL.md: a number equal is not a capability checked).
import { expect, test } from "bun:test";
import { compareVersion, describeAction, negotiateVersion, requiredCapability } from "./contract.ts";

const v = (major: number, minor: number) => ({ major, minor });

test("negotiation picks the top of the overlap and refuses a disjoint pair", () => {
  expect(negotiateVersion({ min: v(1, 0), max: v(1, 3) }, { min: v(1, 1), max: v(1, 2) })).toEqual(v(1, 2));
  expect(negotiateVersion({ min: v(1, 0), max: v(1, 3) }, { min: v(2, 0), max: v(2, 0) })).toBeNull();
  expect(negotiateVersion({ min: v(1, 2), max: v(1, 3) }, { min: v(1, 0), max: v(1, 1) })).toBeNull();
});

test("major dominates minor in comparison", () => {
  expect(compareVersion(v(2, 0), v(1, 9))).toBeGreaterThan(0);
  expect(compareVersion(v(1, 1), v(1, 1))).toBe(0);
});

test("a description never carries typed content or key codes", () => {
  expect(describeAction({ type: "text", text: "password" })).toBe("text 8 chars");
  expect(describeAction({ type: "key", kind: "down", code: "KeyQ" })).toBe("key down");
  expect(describeAction({ type: "clipboard-set", text: "abc" })).not.toContain("abc");
});

test("every action kind maps to a capability", () => {
  expect(requiredCapability({ type: "pointer", kind: "move", x: 0, y: 0 })).toBe("pointer");
  expect(requiredCapability({ type: "resize", width: 1, height: 1 })).toBe("resize");
  expect(requiredCapability({ type: "structured", method: "m" })).toBe("structured-browser");
});
