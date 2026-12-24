import { describe, expect, it } from "vitest";
import { resolveDocumentTitle } from "./document-title";
import { getMobileRouteMeta } from "./mobile-route-meta";
import { WORK_MAP_PATH, getRememberedDashboardPath, isDashboardRoutePath } from "./dashboard-routes";

describe("dashboard routes", () => {
  it.each([getRememberedDashboardPath(), "/dashboard", "/dashboard/home/"])("treats %s as Home", (path) => {
    expect(isDashboardRoutePath(path)).toBe(true);
    expect(resolveDocumentTitle({ route: getMobileRouteMeta(path).route })).toMatch(/\bhome\b/i);
  });

  it("keeps the work map in the Home section with its own title", () => {
    expect(isDashboardRoutePath(WORK_MAP_PATH)).toBe(true);
    expect(resolveDocumentTitle({ route: getMobileRouteMeta(WORK_MAP_PATH).route, pathname: WORK_MAP_PATH })).toMatch(/\bwork map\b/i);
  });
});
