export const HOME_PATH = "/dashboard/home";
export const WORK_MAP_PATH = "/dashboard/work-map";

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

export function getRememberedDashboardPath(): string {
  return HOME_PATH;
}

export function isDashboardRoutePath(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return normalized === HOME_PATH || normalized === WORK_MAP_PATH || normalized === "/dashboard";
}
