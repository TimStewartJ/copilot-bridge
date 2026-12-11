import { defineSessionBridgeTool } from "../agent-tools-mcp/adapter.js";
import type { AppContext } from "../app-context.js";
import type { TeamArgs } from "../team-run-service.js";
import { TeamConflict } from "../team-store.js";
import { toolFailure } from "../tool-results.js";

const field = (description: string, maxLength = 240) => ({ type: "string", minLength: 1, maxLength, description });
const key = field("Short brief ID: lowercase letters, digits and hyphens.", 40);
export const outcomeSchema = {
  type: "object", additionalProperties: false, required: ["taskId", "key"],
  description: "Team brief this report proves. Only its owner can submit; the coordinator reviews it.",
  properties: { taskId: field("Exact task ID."), key },
};
const required: Record<TeamArgs["action"], string[]> = {
  list: [], start: ["goal"], assign: ["key", "next"], accept: ["key"], withdraw: ["key"],
  conclude: ["summary", "coverage"], block: ["key", "question"],
};

export function teamOutcomeTool(ctx: AppContext) {
  return defineSessionBridgeTool<TeamArgs>("task_outcomes", {
    description: "Team briefs on a task with a coordinator. list shows briefs, chats and the run. "
      + "Coordinator: when the user asks to run the team, start with their full goal; assign briefs (omit ownerId on a new "
      + "brief to recruit a fresh chat); accept proof you checked; withdraw; conclude. Bridge sends open briefs to their "
      + "owners when free and returns to you as work comes back. Owner: block with a question; submit proof via "
      + "verify_complete.outcome.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        taskId: field("Exact task ID."),
        action: { type: "string", enum: Object.keys(required) },
        key,
        goal: field("On start, the user's full goal, scope and limits.", 8000),
        newChats: { type: "integer", minimum: 0, maximum: 10, description: "On start, fresh worker chats to create now." },
        ownerId: field("Owner chat ID. Omit to keep the current owner, or to recruit a new chat for a new brief."),
        title: field("Required result and how it is checked. Required for a new brief."),
        next: field("What the owner does next: instructions, corrections or your answer.", 2000),
        question: field("The decision you need and your default.", 1000),
        summary: field("Result, proof and gaps.", 2000),
        coverage: { type: "string", enum: ["complete", "gap"] },
      },
      required: ["taskId", "action"],
      allOf: Object.entries(required).filter(([, fields]) => fields.length).map(([action, fields]) => ({
        if: { properties: { action: { const: action } } }, then: { required: fields },
      })),
    },
    handler: async (args, invocation) => {
      const runs = ctx.teamRuns;
      if (!runs) return toolFailure("Team runs are unavailable.");
      if (args.action !== "list" && invocation.agentId) return toolFailure("Return your evidence to your parent chat.");
      try {
        if (args.action === "list") return runs.list(invocation.sessionId, args.taskId);
        if (args.action !== "start") return await runs.act(invocation.sessionId, args);
        if (!invocation.native) return toolFailure("Start the run from the coordinator chat.");
        return await runs.start(invocation.sessionId, args.taskId, args.goal, args.newChats);
      } catch (err) {
        if (err instanceof TeamConflict) return toolFailure(err.message);
        throw err;
      }
    },
  });
}
