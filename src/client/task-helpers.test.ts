import { expect, it } from "vitest";
import type { Task } from "./api";
import { isSetAsideTask } from "./task-helpers";

const task = (extra: Partial<Task>): Pick<Task, "deferred" | "muted" | "status"> => ({ deferred: false, muted: false, status: "active", ...extra });

it.each([
  [{ deferred: true }, true],
  [{ muted: true }, true],
  [{ muted: true, status: "archived" }, false],
  [{}, false],
] as const)("sets aside deferred and muted active tasks only: %j", (state, expected) => {
  expect(isSetAsideTask(task(state))).toBe(expected);
});
