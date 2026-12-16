import { describe, it, expect } from "vitest";
import { canAccessPath, navItems } from "./nav";

describe("canAccessPath", () => {
  const restricted = navItems.filter((i) => i.roles).map((i) => i.to);

  it("lets a driver open only the unrestricted pages", () => {
    expect(canAccessPath("/", "driver")).toBe(true);
    expect(canAccessPath("/history", "driver")).toBe(true);
    expect(canAccessPath("/settings", "driver")).toBe(true);
  });

  it("refuses a driver every page the menu hides from them", () => {
    expect(restricted.length).toBeGreaterThan(0);
    for (const to of restricted) {
      expect(canAccessPath(to, "driver")).toBe(false);
      expect(canAccessPath(`${to}/123`, "driver")).toBe(false);
    }
  });

  it("lets admins and dispatchers open every page", () => {
    for (const { to } of navItems) {
      expect(canAccessPath(to, "admin")).toBe(true);
      expect(canAccessPath(to, "dispatcher")).toBe(true);
    }
  });

  it("refuses restricted pages when the role is unknown", () => {
    expect(canAccessPath("/routes", undefined)).toBe(false);
    expect(canAccessPath("/routes", null)).toBe(false);
  });
});
