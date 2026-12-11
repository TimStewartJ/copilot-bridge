import { EVIDENCE_KINDS } from "../../shared/workflow-vocabulary.js";
import { defineSessionBridgeTool } from "../agent-tools-mcp/adapter.js";
import type { AppContext } from "../app-context.js";
import { TeamConflict, type TeamChange } from "../team-outcome-store.js";
import { toolFailure } from "../tool-results.js";
import { chatTitle } from "../session-peer-send.js";

const field = (description: string, maxLength = 240) => ({ type: "string", minLength: 1, maxLength, description });
const target = {
  taskId: field("Exact task ID."),
  key: field("Stable task-local outcome ID: lowercase letters, digits and hyphens.", 40),
  revision: { type: "integer", minimum: 0, description: "Current revision from list. Use 0 only for a new assignment." },
  build: field("Exact commit, build or artifact ID."),
  method: field("Exact check or procedure ID."),
};
export const submissionSchema = {
  type: "object", additionalProperties: false,
  description: "Optional Team outcomes proof. Only the owner; submit a new verified report for the current brief, not a checkpoint. Acceptance is separate.",
  properties: {
    ...target,
    performed: { type: "boolean", description: "True only if this method actually ran on this build; refused or skipped is not proof." },
    evidenceIndex: { type: "integer", minimum: 0, description: "Zero-based index of the passing check with the required kind and ref." },
  },
  required: [...Object.keys(target), "performed", "evidenceIndex"],
};

const required = {
  list: [],
  start: ["goal"],
  dispatch: ["key", "revision", "next"],
  continue: ["next"],
  release: ["ownerId"],
  conclude: ["summary", "coverage"],
  assign: ["key", "revision", "ownerId", "title", "kind", "build", "method", "next"],
  progress: ["key", "revision", "next"],
  block: ["key", "revision", "blocker", "alternatives", "next"],
  accept: ["key", "revision", "reportId"],
  withdraw: ["key", "revision", "reason"],
};
type Start = { action: "start"; taskId: string; goal: string; owners?: string[]; newChats?: number; canRecruit?: boolean };
type TeamArgs = Start | TeamChange | import("../team-project.js").ProjectAction | { taskId: string; action: "list"; key?: string };

export function teamOutcomeTool(ctx: AppContext) {
  return defineSessionBridgeTool<TeamArgs>("task_outcomes", {
    description: "Team briefs for opted-in tasks. list shows briefs and chats; list with key shows the report. " +
      "Owner: progress, block (a question for the lead), or submit proof via verify_complete.outcome. " +
      "Coordinator: assign, revise, withdraw, or accept a report you checked. When the user asks you to run the team: list, then start with the goal and owners or newChats. " +
      "While the run is active, dispatch, continue, release, accept and conclude work in any of your turns; after start, dispatch now or yield and Bridge brings you back. Never start on setup, plans, examples or a strict spending limit.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        ...target,
        action: { type: "string", enum: Object.keys(required) },
        goal: { type: "string", minLength: 1, maxLength: 8000,
          description: "On start, the complete goal, scope and limits the user approved, written out in full." },
        owners: { type: "array", items: field("Linked worker ID"), uniqueItems: true,
          description: "Reuse eligible linked owners. Check workspaces. Never select the lead." },
        canRecruit: { type: "boolean", description: "On start, request permission to add fresh workers later only if the user authorized growing the team." },
        newChats: { type: "integer", minimum: 0,
          description: "Fresh workers needed now, in the lead's workspace with ordinary defaults. On continue, requires prior permission to recruit." },
        ownerId: field("Exact task chat ID. On dispatch, an optional replacement owner for confirmed unfinished work."),
        title: field("Required result and pass condition."),
        kind: { type: "string", enum: [...EVIDENCE_KINDS], description: "Required evidence kind. Use live for real-system proof." },
        next: field("Next step; for block, the specific unblock or review event.", 500),
        blocker: field("Gate and evidence.", 500),
        alternatives: field("Independent options checked.", 500),
        reportId: field("Current submission's exact receipt.reportId to accept it or dispatch a correction after inspection."),
        reason: field("Why this result is no longer required."),
        summary: field("Project run result, proof and gaps.", 1400),
        coverage: { type: "string", enum: ["complete", "gap"] },
      },
      required: ["taskId", "action"],
      allOf: Object.entries(required).filter(([, fields]) => fields.length).map(([action, fields]) => ({
        if: { properties: { action: { const: action } } }, then: { required: fields },
      })),
    },
    handler: async (args, invocation) => {
      const store = ctx.teamOutcomeStore;
      if (!store) return toolFailure("Team outcomes are unavailable.");
      const { sessionId } = invocation;
      const project = ctx.teamRuns?.project;
      const refusal = project?.refusal(sessionId, "task_outcomes", args);
      if (refusal) return toolFailure(refusal);
      if (args.action === "list") {
        const { coordinatorId, availableIds, outcomes } = store.view(args.taskId);
        if (!coordinatorId || !availableIds.includes(sessionId)) return toolFailure("This chat has no team on that task.");
        if (args.key) {
          const outcome = outcomes.find(item => item.key === args.key);
          if (!outcome) return toolFailure("Unknown key. List all outcomes.");
          const report = "receipt" in outcome ? ctx.completionReportStore?.get(outcome.receipt.reportId) : undefined;
          return { outcome, report };
        }
        const run = coordinatorId === sessionId ? ctx.teamRuns?.latest(args.taskId) : undefined;
        // Eligibility matters only while the lead could start a run.
        const canStart = sessionId === coordinatorId && (!run || !!run.report);
        return { coordinatorId, sessionId, outcomes,
          ...(run ? { latestRun: { mode: run.mode, report: run.report, phase: run.phase, goal: run.goal, participants: run.participants, canRecruit: run.canRecruit, items: run.items } } : {}),
          chats: await Promise.all(availableIds.map(async id => {
            const eligibility = canStart ? ctx.teamRuns?.eligibility(sessionId, args.taskId, id) : undefined;
            const title = eligibility?.workspace ? await chatTitle(ctx, id) : ctx.sessionTitles.getTitle(id);
            return { id, title, ...eligibility };
          })),
        };
      }
      if (invocation.agentId) return toolFailure("Return your evidence to your parent chat.");
      try {
        if (args.action === "start") {
          if (!invocation.native || !ctx.teamRuns) return toolFailure("Use the designated coordinator chat.");
          const run = await ctx.teamRuns.start(sessionId, args.taskId, args.goal, args.owners ?? [], args.newChats ?? 0, args.canRecruit, invocation.signal);
          return { started: true, participants: run.participants,
            next: "Dispatch briefs now or end this turn. Bridge sends each job when its chat is free and returns here as jobs finish. Stop prevents new work, not in-flight charges." };
        }
        if (args.action === "conclude" || args.action === "dispatch" || args.action === "continue" || args.action === "release") {
          if (!project) return toolFailure("No active project run.");
          const participants = await project.act(sessionId, args);
          return { success: true, action: args.action, participants };
        }
        const outcome = store.change(sessionId, args);
        ctx.globalBus.emit({ type: "task:changed", taskId: args.taskId });
        return { success: true, outcome };
      } catch (err) {
        if (err instanceof TeamConflict) return toolFailure(err.message);
        throw err;
      }
    },
  });
}
