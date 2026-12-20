import { describe, expect, it, vi } from "vitest";
import { BRIDGE_CUSTOM_AGENTS } from "../../shared/bridge-subagents.js";
import { getBridgeToolDefinitions } from "../agent-tools-mcp/register.js";
import { BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";
import { registerAllBridgeTools } from "../agent-tools-mcp/register.js";
import { createNativeBridgeTools } from "../bridge-native-tools.js";
import {
  ANNEX_PARENT_TOOL_NAMES,
  BRIDGE_TOOL_CATALOG,
  CHECKOUT_STAGING_TOOL_NAMES,
  DEFERRED_BRIDGE_TOOL_NAMES,
  HELM_LOOK_EXCLUDED_BRIDGE_TOOL_NAMES,
  HELM_LOOK_ROUTINE_WRITE_TOOL_NAMES,
  IDEMPOTENT_BRIDGE_TOOL_NAMES,
  SOURCE_MANAGEMENT_TOOL_NAMES,
  getBridgeToolPolicy,
  type BridgeToolPolicy,
} from "../bridge-tool-catalog.js";
import {
  COMPARISON_TWIN_OUTWARD_TOOLS,
  COMPARISON_TWIN_USER_WAIT_TOOLS,
  decideComparisonTwinTool,
} from "../comparison-twin.js";
import { applyHelmSessionProfile, HELM_LOOK_EXCLUDED_TOOLS } from "../helm/helm-session-profile.js";
import { createHelmToolDefinitions, HELM_TOOL_NAMES } from "../helm/helm-tools.js";
import { createHelmThinkerStore } from "../helm/thinker/store.js";
import { HelmThinker, THINKER_TASK_WRITE_NAMES } from "../helm/thinker/thinker.js";
import { createHelmOpenTaskChatTool } from "../tools/session-tools.js";
import { makeTestRuntimePaths } from "./helpers.js";
import { createTestApp } from "./test-app.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { withTestSourceCheckout } = await import("./test-paths.js");
  return { ...actual, existsSync: withTestSourceCheckout(actual.existsSync) };
});

const BUILTIN_CLI_TOOLS = new Set([
  "bash", "read_bash", "stop_bash", "list_bash",
  "powershell", "read_powershell", "stop_powershell", "list_powershell",
  "view", "grep", "glob", "edit", "create", "sql", "skill", "ask_user",
  "web_fetch", "web_search", "image_generation",
]);

function createSourceManagedApp() {
  const runtimePaths = makeTestRuntimePaths("bridge-tool-catalog", { distributionMode: "development" }, {});
  return createTestApp({ runtimePaths });
}

function createThinker(ctx: ReturnType<typeof createSourceManagedApp>["ctx"], db: ReturnType<typeof createSourceManagedApp>["db"]) {
  const bridgeToolsMcpServer = new BridgeToolsMcpServer(ctx);
  registerAllBridgeTools(bridgeToolsMcpServer, ctx);
  ctx.bridgeToolsMcpServer = bridgeToolsMcpServer;
  const store = createHelmThinkerStore(db);
  const facade = {
    listSessions: async () => [],
    listArchiveCandidateIds: async () => new Set<string>(),
    markRead: () => undefined,
  };
  const runtime = { watchSession: () => undefined };
  const thinker = new HelmThinker({
    ctx,
    store,
    facade,
    runtime,
    readSessions: async () => [],
    emitReadStateChanged: () => undefined,
  });
  return { store, thinker, bridgeToolsMcpServer };
}

describe("BRIDGE_TOOL_CATALOG completeness and invariants", () => {
  it("matches every registered ordinary, Helm chat, and Helm look tool in both directions", () => {
    const { ctx, db } = createSourceManagedApp();
    const { thinker } = createThinker(ctx, db);
    const ordinaryNames = new Set(getBridgeToolDefinitions(ctx).map((tool) => tool.name));
    const helmChatNames = new Set([
      ...createHelmToolDefinitions(ctx, { listSessions: async () => [], listArchiveCandidateIds: async () => new Set(), markRead: () => undefined }, { watchSession: () => undefined }).map((tool) => tool.name),
      createHelmOpenTaskChatTool(ctx).name,
    ]);
    const thinkerOwnNames = new Set<string>(
      ((thinker as unknown as { getTools(): Array<{ name: string }> }).getTools()).map((tool) => tool.name),
    );
    const allRegistered = new Set([...ordinaryNames, ...helmChatNames, ...thinkerOwnNames]);
    const catalogNames = new Set(Object.keys(BRIDGE_TOOL_CATALOG));

    expect([...allRegistered].filter((name) => !catalogNames.has(name))).toEqual([]);
    expect([...catalogNames].filter((name) => !allRegistered.has(name))).toEqual([]);
    expect([...HELM_TOOL_NAMES].every((name) => catalogNames.has(name))).toBe(true);

    for (const [name, policy] of Object.entries(BRIDGE_TOOL_CATALOG)) {
      if (policy.surfaces.includes("ordinary")) expect(ordinaryNames.has(name), `${name} on ordinary`).toBe(true);
      if (policy.surfaces.includes("helm-chat")) expect(helmChatNames.has(name), `${name} on helm-chat`).toBe(true);
      if (policy.surfaces.includes("helm-look")) expect(thinkerOwnNames.has(name), `${name} on helm-look`).toBe(true);
    }
  });

  it("enforces core semantic invariants across effect, idempotency, looks, twins, and sub-agents", () => {
    expect([...HELM_LOOK_ROUTINE_WRITE_TOOL_NAMES].sort()).toEqual([...THINKER_TASK_WRITE_NAMES].sort());
    expect(CHECKOUT_STAGING_TOOL_NAMES).toEqual([
      "staging_init", "staging_preview", "staging_deploy", "staging_cleanup", "management_job_wait",
    ]);
    expect([...SOURCE_MANAGEMENT_TOOL_NAMES].sort()).toEqual([
      "self_update", "staging_cleanup", "staging_deploy", "staging_init", "staging_preview",
    ]);

    for (const [name, policy] of Object.entries(BRIDGE_TOOL_CATALOG) as Array<[string, BridgeToolPolicy]>) {
      if (policy.effect === "read") {
        expect(IDEMPOTENT_BRIDGE_TOOL_NAMES.has(name), `${name} idempotent`).toBe(true);
      }
      if (policy.effect === "write") {
        expect(COMPARISON_TWIN_OUTWARD_TOOLS.has(name), `${name} twin outward`).toBe(true);
        if (policy.surfaces.includes("ordinary")) {
          expect(policy.helmLook, `${name} ordinary write not unconditionally allowed in look`).not.toBe("allow");
        }
      }
      if (policy.effect === "user-wait") {
        expect(COMPARISON_TWIN_USER_WAIT_TOOLS.has(name), `${name} twin user-wait`).toBe(true);
        expect(policy.helmLook, `${name} user-wait excluded from look`).toBe("exclude");
      }
      if (policy.effect === "browser-interact" || policy.browserContextGated) {
        expect(policy.helmLook, `${name} browser-interact/gated excluded from look`).toBe("exclude");
      }
    }

    const fileEditingAgents = new Set(["coder", "visual"]);
    const fileMutationTools = new Set(["edit", "create", "image_generation"]);
    for (const agent of BRIDGE_CUSTOM_AGENTS) {
      for (const toolName of agent.tools) {
        const policy = getBridgeToolPolicy(toolName);
        expect(policy !== undefined || BUILTIN_CLI_TOOLS.has(toolName), `${agent.name} -> ${toolName}`).toBe(true);
        if (policy) {
          expect(policy.effect, `${agent.name} must not get Bridge write tool ${toolName}`).not.toBe("write");
          expect(policy.effect, `${agent.name} must not get Bridge user-wait tool ${toolName}`).not.toBe("user-wait");
        }
        if (!fileEditingAgents.has(agent.name)) {
          expect(fileMutationTools.has(toolName), `${agent.name} read-only agent must not get ${toolName}`).toBe(false);
        }
      }
    }
  });

  it("matches exact comparison-twin outward and Helm look exclusion snapshots", () => {
    expect([...COMPARISON_TWIN_OUTWARD_TOOLS].sort()).toEqual([
      "action_add", "action_remove", "action_update",
      "answer_session_question", "archive_sessions",
      "calendar_event_create", "calendar_event_delete", "calendar_event_update",
      "computer_use_request_foreground",
      "docs_db_add", "docs_db_create", "docs_db_delete", "docs_db_update",
      "docs_delete", "docs_edit", "docs_snapshot_create", "docs_snapshot_restore", "docs_write",
      "extensions_manage", "extensions_reload",
      "git_worktree_release", "helm_pins", "helm_publish", "mark_sessions_read",
      "phone_create_calendar_event", "phone_create_reminder", "phone_delete_reminder",
      "phone_schedule_notification", "phone_update_reminder",
      "refresh_brief", "remember",
      "self_restart", "self_update",
      "session_archive", "session_fork_to_task", "session_open_task_chat",
      "session_rename", "session_reset_context", "session_set_context", "session_set_workspace",
      "staging_cleanup", "staging_deploy", "staging_init", "staging_preview",
      "stop_session",
      "tag_create", "tag_delete", "tag_update",
      "task_create", "task_group_create", "task_group_delete", "task_group_update",
      "task_history_add", "task_link_pr", "task_link_work_item", "task_page_publish",
      "task_unlink_pr", "task_unlink_work_item", "task_update", "task_update_momentum",
      "trigger_cancel", "trigger_create", "trigger_delete", "trigger_run", "trigger_update",
    ]);

    expect([...HELM_LOOK_EXCLUDED_BRIDGE_TOOL_NAMES].sort()).toEqual([
      "action_remove",
      "answer_session_question", "archive_sessions",
      "browser_exec", "browser_fetch", "browser_session_close", "browser_session_exec",
      "browser_session_get_state", "browser_session_handoff", "browser_session_start", "browser_sign_in",
      "calendar_event_create", "calendar_event_delete", "calendar_event_update",
      "computer_use_request_foreground",
      "docs_db_add", "docs_db_create", "docs_db_delete", "docs_db_update",
      "docs_delete", "docs_edit", "docs_snapshot_create", "docs_snapshot_list", "docs_snapshot_restore", "docs_write",
      "draw_reviewers", "git_worktree_release", "helm_brief", "helm_pins",
      "list_models", "management_job_status", "management_job_wait", "mark_sessions_read",
      "playbook_select", "publish_visual", "read_bridge", "read_session", "refresh_brief", "remember", "report_intent",
      "self_restart", "self_update", "send_attachment",
      "session_archive", "session_fork_to_task", "session_open_task_chat",
      "session_rename", "session_reset_context", "session_set_context", "session_set_workspace",
      "staging_cleanup", "staging_deploy", "staging_init", "staging_preview",
      "stop_session",
      "tag_create", "tag_delete", "tag_update",
      "task_create", "task_group_create", "task_group_delete", "task_group_update",
      "task_history_add", "task_link_pr", "task_link_work_item", "task_page_publish",
      "task_unlink_pr", "task_unlink_work_item",
      "trigger_cancel", "trigger_create", "trigger_delete", "trigger_run", "trigger_update",
      "verify_complete",
    ]);

    expect(HELM_LOOK_EXCLUDED_TOOLS).toContain("ask_user");
    expect([...ANNEX_PARENT_TOOL_NAMES].sort()).toEqual([
      "action_add", "action_list", "agent_dismiss", "agent_stop", "calendar_list",
      "docs_db_query", "docs_db_schema", "docs_list", "docs_read", "docs_search",
      "playbook_select", "publish_visual", "send_attachment", "tag_list",
      "task_get_info", "task_group_list", "task_history_add", "task_history_list", "task_list",
      "verify_complete",
    ]);
    expect(DEFERRED_BRIDGE_TOOL_NAMES.has("task_link_pr")).toBe(false);
    expect(DEFERRED_BRIDGE_TOOL_NAMES.has("docs_delete")).toBe(false);
    expect(decideComparisonTwinTool("staging_init")).toBeDefined();
    expect(decideComparisonTwinTool("staging_preview")).toBeDefined();
    expect(decideComparisonTwinTool("computer_use_request_foreground")).toBeDefined();
  });

  it("fails closed on Helm looks and never excludes Thinker's own tools in propose or routine mode", async () => {
    const { ctx, db } = createSourceManagedApp();
    const { thinker, bridgeToolsMcpServer } = createThinker(ctx, db);
    const baseDefs = bridgeToolsMcpServer.getToolDefinitions("all");
    const baseNative = [
      ...createNativeBridgeTools(baseDefs, { deferRarelyUsed: true }),
      { name: "unregistered_future_write", description: "synthetic", parameters: { type: "object", properties: {} }, handler: async () => "no" },
    ];
    const baseNames = baseNative.map((tool) => tool.name);

    for (const autonomy of ["propose", "routine"] as const) {
      await thinker.patchSettings({ autonomy });
      const profile = thinker.getSessionProfile();
      const applied = profile.apply({ tools: baseNative, excludedTools: ["report_intent"] }) as {
        tools: Array<{ name: string }>;
        excludedTools: string[];
      };
      const appliedNames = new Set(applied.tools.map((tool) => tool.name));
      const excludedNames = new Set(applied.excludedTools);
      const expectedNames = new Set(profile.expectedToolNames(baseNames));

      // Thinker's own tools (including public browser_fetch and helm_publish) are never masked out.
      for (const required of ["browser_fetch", "browser_web_search", "helm_publish", "read_session", "read_conversation", "read_source"]) {
        expect(appliedNames.has(required), `${autonomy}: ${required} present`).toBe(true);
        expect(excludedNames.has(required), `${autonomy}: ${required} not excluded`).toBe(false);
      }

      // Look's browser_fetch must be Thinker's public-only wrapper with no context parameter.
      const lookFetch = applied.tools.find((tool) => tool.name === "browser_fetch") as {
        parameters?: { properties?: Record<string, unknown> };
      } | undefined;
      expect(lookFetch?.parameters?.properties).not.toHaveProperty("context");

      // Unknown tools and non-look writes fail closed in both modes.
      for (const blocked of [
        "unregistered_future_write", "docs_write", "docs_delete", "calendar_event_create",
        "staging_deploy", "staging_init", "self_restart", "self_update", "session_archive",
        "git_worktree_release", "computer_use_request_foreground", "publish_visual", "verify_complete",
      ]) {
        expect(appliedNames.has(blocked), `${autonomy}: ${blocked} stripped`).toBe(false);
        expect(excludedNames.has(blocked), `${autonomy}: ${blocked} excluded`).toBe(true);
      }

      for (const routineWrite of HELM_LOOK_ROUTINE_WRITE_TOOL_NAMES) {
        expect(appliedNames.has(routineWrite), `${autonomy}: ${routineWrite} presence`).toBe(autonomy === "routine");
        expect(excludedNames.has(routineWrite), `${autonomy}: ${routineWrite} exclusion`).toBe(autonomy !== "routine");
      }

      expect([...appliedNames].sort()).toEqual([...expectedNames].sort());
    }

    // Direct applyHelmSessionProfile fails closed on uncataloged and gated base tools.
    const direct = applyHelmSessionProfile(
      { tools: [{ name: "docs_read" }, { name: "browser_fetch" }, { name: "read_session" }, { name: "unregistered_tool" }, { name: "docs_write" }], excludedTools: [] },
      { tools: [], workingDirectory: ".", systemPrompt: "Look" },
    ) as { tools: Array<{ name: string }>; excludedTools: string[] };
    expect(direct.tools.map((tool) => tool.name)).toEqual(["docs_read"]);
    expect(direct.excludedTools).toEqual(expect.arrayContaining(["browser_fetch", "read_session", "unregistered_tool", "docs_write"]));
  });
});
