import type { AppContext } from "../app-context.js";
import { toolFailure } from "../tool-results.js";
import { defineSessionBridgeTool, registerBridgeToolDefinitions } from "../agent-tools-mcp/adapter.js";
import type { BridgeToolDefinition, BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";
import { MAX_TASK_HISTORY_TEXT_LENGTH } from "../task-history-store.js";
import type { TaskChangeActor } from "../task-store.js";
import {
  COMPLETION_LIMITS,
  COMPLETION_TOOL_NAME,
  EVIDENCE_RESULTS,
  deriveCompletionStatus,
  readCompletionInput,
  type CompletionEvidence,
  type CompletionReport,
} from "../../shared/completion-report.js";
import {
  EVIDENCE_KINDS,
  EVIDENCE_KIND_DESCRIPTIONS,
  NO_PLAYBOOK,
  isPlaybookName,
} from "../../shared/workflow-vocabulary.js";

type VerifyCompleteArgs = {
  summary: string;
  playbook?: string;
  evidence: CompletionEvidence[];
  unverified?: string[] | string;
  notes?: string[] | string;
};

export interface RegisterCompletionToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

function agentActor(ctx: AppContext, sessionId: string): TaskChangeActor {
  const meta = ctx.sessionMetaStore?.getMeta(sessionId);
  return {
    source: "agent",
    sessionId,
    ...(meta?.scheduleId ? { scheduleId: meta.scheduleId } : {}),
    ...(meta?.scheduleName ? { scheduleName: meta.scheduleName } : {}),
  };
}

/** One line for the task history, then one line per check while they fit. */
export function formatCompletionHistoryEntry(report: Pick<CompletionReport, "status" | "playbookLabel" | "playbook" | "summary" | "evidence" | "unverified"> & { notes?: string[] }): string {
  const header = `Verified (${report.status}) ${report.playbookLabel ?? report.playbook ?? "work"}: ${report.summary}`;
  const lines = [header];
  let length = header.length;
  const details = [
    ...report.evidence.map((item) => `- ${item.kind}: ${item.result}${item.ref ? `, ${item.ref}` : ""}`),
    ...(report.unverified.length > 0 ? [`- not checked: ${report.unverified.join("; ")}`] : []),
    ...(report.notes?.length ? [`- notes: ${report.notes.join("; ")}`] : []),
  ];
  for (const line of details) {
    const room = MAX_TASK_HISTORY_TEXT_LENGTH - length - 1;
    if (room <= 0) break;
    const fitted = line.length <= room ? line : `${line.slice(0, Math.max(0, room - 1))}…`;
    lines.push(fitted);
    length += fitted.length + 1;
    if (fitted !== line) break;
  }
  return lines.join("\n");
}

export function createCompletionToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  return [
    defineSessionBridgeTool(COMPLETION_TOOL_NAME, {
      description:
        "Record evidence after a playbook or substantial direct work. Required playbook evidence kinds are enforced. Ground each claim in this chat or the real system. " +
        "pass means the check supports your claim (including reproduced defects or checked false premises); fail means your own work failed. " +
        "If an in-scope check genuinely cannot run, give its evidence kind with result not_run and list it in unverified for a partial report. Never invent checks or workaround gates. " +
        "Out-of-scope caveats go in notes and don't change status. For delegated work, return evidence to the parent instead. " +
        "The chat card shows summary, checks and notes. State the outcome, material caveats and next decision without re-listing checks unless asked.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", minLength: 1, maxLength: COMPLETION_LIMITS.summary, description: "What was done, in plain words." },
          playbook: { type: "string", description: "Playbook followed; defaults to the chat's active playbook." },
          evidence: {
            type: "array",
            minItems: 1,
            maxItems: COMPLETION_LIMITS.evidenceItems,
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: [...EVIDENCE_KINDS], description: "For measurements give n and spread, or say it was one run." },
                claim: { type: "string", minLength: 1, maxLength: COMPLETION_LIMITS.claim, description: "What was checked and what it showed." },
                ref: { type: "string", maxLength: COMPLETION_LIMITS.ref, description: "URL, command, file path, run or commit ID." },
                reviewDecision: {
                  type: "string", minLength: 1, maxLength: COMPLETION_LIMITS.reviewDecision,
                  description: "For confirmed review-unattended findings only: state what the user must decide for Home. Requires kind reviewed, ref and a completed check; omit if already asked.",
                },
                result: { type: "string", enum: [...EVIDENCE_RESULTS] },
              },
              required: ["kind", "claim", "result"],
            },
          },
          unverified: {
            type: ["array", "string"],
            maxItems: COMPLETION_LIMITS.unverifiedItems,
            items: { type: "string", maxLength: COMPLETION_LIMITS.unverifiedItem },
          },
          notes: {
            type: ["array", "string"],
            maxItems: COMPLETION_LIMITS.notesItems,
            items: { type: "string", maxLength: COMPLETION_LIMITS.noteItem },
          },
        },
        required: ["summary", "evidence"],
      },
      handler: async (args: VerifyCompleteArgs, invocation) => {
        if (invocation.agentId) return toolFailure("No chat report was recorded. Return your findings and evidence to the parent agent instead.");
        const input = readCompletionInput(args);
        if (!input.ok) return toolFailure(input.error);
        const sessionId = invocation.sessionId;
        const catalog = ctx.skillCatalog;

        let playbookName: string | undefined;
        if (input.value.playbook !== undefined && input.value.playbook !== NO_PLAYBOOK) {
          if (!isPlaybookName(input.value.playbook) || !catalog?.findPlaybook(input.value.playbook)) {
            const installed = catalog?.playbooks().map((candidate) => candidate.id).sort().join(", ");
            return toolFailure(`"${input.value.playbook}" is not an installed playbook.${installed ? ` Installed: ${installed}.` : ""}`);
          }
          playbookName = input.value.playbook;
        }
        const active = input.value.playbook === undefined ? ctx.sessionManager.getSessionPlaybook?.(sessionId) : undefined;
        if (active?.playbook && active.playbook !== NO_PLAYBOOK) playbookName = active.playbook;
        const playbook = playbookName ? catalog?.findPlaybook(playbookName) : undefined;
        const playbookLabel = playbook?.label ?? active?.label ?? playbookName;

        const present = new Set(input.value.evidence.map((item) => item.kind));
        const missing = (playbook?.evidence ?? []).filter((kind) => !present.has(kind));
        if (missing.length > 0) {
          const listed = missing.map((kind) => `${kind} (${EVIDENCE_KIND_DESCRIPTIONS[kind]})`).join(", ");
          return toolFailure(
            `${playbookLabel ?? playbookName} requires evidence that is missing: ${listed}. Nothing was recorded.`,
            {
              detail: "Gather that real evidence and call verify_complete again. If a required check genuinely cannot run, record that kind with result \"not_run\" and list it in unverified for an honest partial report (never invent synthetic checks), or tell the user what you could not check and why.",
            },
          );
        }

        const status = deriveCompletionStatus(input.value.evidence, input.value.unverified);
        const taskId = ctx.taskStore.findTaskBySessionId(sessionId)?.id;
        const reports = ctx.completionReportStore;
        if (!reports) return toolFailure("Completion reports are not available.");
        const report = reports.add({
          sessionId,
          ...(taskId ? { taskId } : {}),
          ...(playbookName ? { playbook: playbookName } : {}),
          ...(playbookLabel ? { playbookLabel } : {}),
          status,
          summary: input.value.summary,
          evidence: input.value.evidence,
          unverified: input.value.unverified,
          notes: input.value.notes,
        });
        const historyEntryId = taskId ? ctx.taskHistoryStore?.addEntry(taskId,
          formatCompletionHistoryEntry(report), agentActor(ctx, sessionId)).id : undefined;
        if (taskId && historyEntryId !== undefined) ctx.globalBus.emit({ type: "task:changed", taskId });
        if (status === "verified") ctx.contextHygiene?.markPhaseBoundary(sessionId, "verify_complete");

        const word = status === "verified" ? "verified" : status === "partial" ? "partly verified" : "not verified (a check failed)";
        return {
          success: true,
          reportId: report.id,
          status,
          ...(playbookName ? { playbook: playbookName } : {}),
          ...(playbookLabel ? { playbookLabel } : {}),
          ...(historyEntryId !== undefined ? { historyEntryId } : {}),
          message: `Recorded as ${word}. The card is in the chat with the checks and notes; state the outcome${status === "verified" ? "" : " and what remains"} without re-listing the card's checks unless asked.`,
        };
      },
    }),
  ];
}

export function registerCompletionTools(
  server: BridgeToolsMcpServer,
  ctx: AppContext,
  options: RegisterCompletionToolsOptions = {},
): void {
  const definitions = createCompletionToolDefinitions(ctx)
    .filter((tool) => !options.hiddenTools?.has(tool.name));
  registerBridgeToolDefinitions(server, definitions);
}
