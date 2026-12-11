import { expect, it } from "vitest";
import { TEAM_ROLE_GUIDANCE } from "../../shared/team.js";
import { buildBridgeContextSections } from "../session-context-block.js";
import { createTestApp } from "./test-app.js";

it("gives role guidance only to the coordinator and owners of unfinished briefs, following handoff and off", () => {
  const { ctx } = createTestApp();
  const task = ctx.taskStore.createTask("Guide");
  const team = ctx.teamStore!;
  for (const id of ["editor", "maps", "times", "other"]) ctx.taskStore.linkSession(task.id, id);
  const context = (id: string) => buildBridgeContextSections(ctx, task, null, undefined, [], id);
  const [base, ...rest] = context("editor");
  team.setCoordinator(task.id, "editor");
  team.save(task.id, { key: "maps", ownerId: "maps", title: "Maps", next: "Inspect", state: "open" });
  team.save(task.id, { key: "times", ownerId: "times", title: "Times", next: "Inspect", state: "accepted" });
  const [lead, ...unchanged] = context("editor");
  expect(unchanged).toEqual(rest);
  expect(lead.content).toContain(TEAM_ROLE_GUIDANCE.coordinator);
  expect(lead.content).toContain('"key":"times"');
  expect(context("maps")[0].content).toContain(TEAM_ROLE_GUIDANCE.owner);
  expect(context("maps")[0].content).not.toContain('"key":"times"');
  expect(context("times")[0]).toEqual(base);
  expect(context("other")[0]).toEqual(base);
  team.setCoordinator(task.id, "other");
  expect(context("editor")[0]).toEqual(base);
  team.setCoordinator(task.id, null);
  expect(context("other")[0]).toEqual(base);
  expect(context("maps")[0]).toEqual(base);
});
