// Single declarative catalog for Bridge-owned native tools and their derived runtime policies.

export type BridgeToolSurface = "ordinary" | "helm-chat" | "helm-look";

export type BridgeToolEffect =
  | "read"
  | "external-read"
  | "local-chat"
  | "browser-interact"
  | "write"
  | "user-wait";

export type BridgeToolLoading = "eager" | "deferred";

export type HelmLookPolicy = "allow" | "routine-scoped" | "exclude";

export interface BridgeToolPolicy {
  /** Surfaces where Bridge registers or supplies this tool name. */
  readonly surfaces: readonly BridgeToolSurface[];
  /** Side-effect class driving idempotency and comparison-twin safety. */
  readonly effect: BridgeToolEffect;
  /** Whether ordinary chats load this schema eagerly or via tool search. */
  readonly loading: BridgeToolLoading;
  /** Whether an ordinary base tool may pass through to unattended Helm looks; fails closed. */
  readonly helmLook: HelmLookPolicy;
  /** Override for SDK crash-retry safety; defaults to effect === "read". */
  readonly idempotent?: boolean;
  /** True when the tool accepts context: "public" | "authenticated". */
  readonly browserContextGated?: boolean;
  /** Hidden when git-backed source management is unavailable (release mode). */
  readonly requiresSourceManagement?: boolean;
  /** Excluded outside a Copilot Bridge source checkout or staging worktree. */
  readonly requiresBridgeCheckout?: boolean;
  /** Forwarded to remote Bridge Annex worker sessions as a parent tool. */
  readonly annexParent?: boolean;
}

const ORDINARY: readonly BridgeToolSurface[] = ["ordinary"];
const HELM_CHAT: readonly BridgeToolSurface[] = ["helm-chat"];
const HELM_LOOK: readonly BridgeToolSurface[] = ["helm-look"];
const HELM_BOTH: readonly BridgeToolSurface[] = ["helm-chat", "helm-look"];
const ORDINARY_AND_LOOK: readonly BridgeToolSurface[] = ["ordinary", "helm-look"];
const ALL_SURFACES: readonly BridgeToolSurface[] = ["ordinary", "helm-chat", "helm-look"];

/** Canonical policy manifest for every Bridge-owned tool across ordinary, Helm, and look chats. */
export const BRIDGE_TOOL_CATALOG = {
  // Tasks
  task_create: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  task_list: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  task_get_info: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  task_update: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "routine-scoped" },
  task_update_momentum: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "routine-scoped" },
  task_history_add: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude", annexParent: true },
  task_history_list: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  task_link_pr: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  task_unlink_pr: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  task_link_work_item: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  task_unlink_work_item: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  task_page_publish: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  task_group_list: { surfaces: ORDINARY, effect: "read", loading: "deferred", helmLook: "allow", annexParent: true },
  task_group_create: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  task_group_update: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  task_group_delete: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },

  // Actions
  action_add: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "routine-scoped", annexParent: true },
  action_list: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  action_update: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "routine-scoped" },
  action_remove: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },

  // Tags
  tag_list: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  tag_create: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  tag_update: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  tag_delete: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },

  // Calendar
  calendar_list: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  calendar_event_create: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  calendar_event_update: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  calendar_event_delete: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },

  // Docs
  docs_search: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  docs_read: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  docs_list: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  docs_write: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  docs_edit: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  docs_delete: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  docs_db_schema: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  docs_db_query: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow", annexParent: true },
  docs_db_add: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  docs_db_update: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  docs_db_create: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  docs_db_delete: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  docs_snapshot_create: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  docs_snapshot_list: { surfaces: ORDINARY, effect: "read", loading: "deferred", helmLook: "exclude" },
  docs_snapshot_restore: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },

  // Triggers
  trigger_list: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "allow" },
  trigger_create: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  trigger_update: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  trigger_cancel: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  trigger_delete: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  trigger_run: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },

  // Sessions and reviewers (Thinker supplies its own markRead:false read_session wrapper)
  read_session: { surfaces: ALL_SURFACES, effect: "read", loading: "eager", helmLook: "exclude" },
  session_set_context: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  session_fork_to_task: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  session_reset_context: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  session_rename: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  session_set_workspace: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  session_archive: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  helm_pins: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  draw_reviewers: { surfaces: ORDINARY, effect: "local-chat", loading: "deferred", helmLook: "exclude" },
  session_open_task_chat: { surfaces: HELM_CHAT, effect: "write", loading: "eager", helmLook: "exclude" },

  // Sub-agent lifecycle
  agent_stop: { surfaces: ORDINARY, effect: "local-chat", loading: "eager", helmLook: "allow", annexParent: true },
  agent_dismiss: { surfaces: ORDINARY, effect: "local-chat", loading: "eager", helmLook: "allow", annexParent: true },

  // Workflow and media
  playbook_select: { surfaces: ORDINARY, effect: "local-chat", loading: "eager", helmLook: "exclude", annexParent: true },
  verify_complete: { surfaces: ORDINARY, effect: "local-chat", loading: "eager", helmLook: "exclude", annexParent: true },
  report_intent: { surfaces: ORDINARY, effect: "local-chat", loading: "eager", helmLook: "exclude" },
  send_attachment: { surfaces: ORDINARY, effect: "local-chat", loading: "eager", helmLook: "exclude", annexParent: true },
  publish_visual: { surfaces: ORDINARY, effect: "local-chat", loading: "eager", helmLook: "exclude", annexParent: true },

  // Browser (Thinker supplies its own public-only browser_fetch; ordinary gated fetch stays out)
  browser_fetch: { surfaces: ORDINARY_AND_LOOK, effect: "external-read", loading: "eager", helmLook: "exclude", browserContextGated: true },
  browser_web_search: { surfaces: ORDINARY_AND_LOOK, effect: "external-read", loading: "eager", helmLook: "allow" },
  browser_exec: { surfaces: ORDINARY, effect: "browser-interact", loading: "eager", helmLook: "exclude", browserContextGated: true },
  browser_session_start: { surfaces: ORDINARY, effect: "browser-interact", loading: "eager", helmLook: "exclude", browserContextGated: true },
  browser_session_exec: { surfaces: ORDINARY, effect: "browser-interact", loading: "eager", helmLook: "exclude" },
  browser_session_get_state: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "exclude" },
  browser_session_close: { surfaces: ORDINARY, effect: "browser-interact", loading: "eager", helmLook: "exclude" },
  browser_session_handoff: { surfaces: ORDINARY, effect: "user-wait", loading: "eager", helmLook: "exclude" },
  browser_sign_in: { surfaces: ORDINARY, effect: "user-wait", loading: "eager", helmLook: "exclude" },

  // Computer use and worktrees
  computer_use_request_foreground: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude" },
  git_worktree_release: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },

  // Bridge administration and staging (checkout order preserved for prompt-fingerprint stability)
  staging_init: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude", requiresSourceManagement: true, requiresBridgeCheckout: true },
  staging_preview: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude", requiresSourceManagement: true, requiresBridgeCheckout: true },
  staging_deploy: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude", requiresSourceManagement: true, requiresBridgeCheckout: true },
  staging_cleanup: { surfaces: ORDINARY, effect: "write", loading: "eager", helmLook: "exclude", requiresSourceManagement: true, requiresBridgeCheckout: true },
  management_job_wait: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "exclude", requiresBridgeCheckout: true },
  management_job_status: { surfaces: ORDINARY, effect: "read", loading: "eager", helmLook: "exclude" },
  self_restart: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude" },
  self_update: { surfaces: ORDINARY, effect: "write", loading: "deferred", helmLook: "exclude", requiresSourceManagement: true },

  // Helm and background look tools
  bridge_overview: { surfaces: HELM_BOTH, effect: "read", loading: "eager", helmLook: "allow" },
  find: { surfaces: HELM_BOTH, effect: "read", loading: "eager", helmLook: "allow" },
  list_sessions: { surfaces: HELM_BOTH, effect: "read", loading: "eager", helmLook: "allow" },
  list_models: { surfaces: HELM_CHAT, effect: "read", loading: "eager", helmLook: "exclude" },
  helm_brief: { surfaces: HELM_CHAT, effect: "read", loading: "eager", helmLook: "exclude" },
  read_bridge: { surfaces: HELM_CHAT, effect: "read", loading: "eager", helmLook: "exclude" },
  read_conversation: { surfaces: HELM_BOTH, effect: "read", loading: "eager", helmLook: "allow" },
  stop_session: { surfaces: HELM_CHAT, effect: "write", loading: "eager", helmLook: "exclude" },
  answer_session_question: { surfaces: HELM_CHAT, effect: "write", loading: "eager", helmLook: "exclude" },
  mark_sessions_read: { surfaces: HELM_CHAT, effect: "write", loading: "eager", helmLook: "exclude" },
  archive_sessions: { surfaces: HELM_CHAT, effect: "write", loading: "eager", helmLook: "exclude" },
  remember: { surfaces: HELM_CHAT, effect: "write", loading: "eager", helmLook: "exclude" },
  refresh_brief: { surfaces: HELM_CHAT, effect: "write", loading: "eager", helmLook: "exclude" },
  read_source: { surfaces: HELM_LOOK, effect: "read", loading: "eager", helmLook: "allow" },
  helm_publish: { surfaces: HELM_LOOK, effect: "write", loading: "eager", helmLook: "allow" },
} as const satisfies Record<string, BridgeToolPolicy>;

export type BridgeToolName = keyof typeof BRIDGE_TOOL_CATALOG;

const CATALOG_ENTRIES: readonly [BridgeToolName, BridgeToolPolicy][] = Object.entries(
  BRIDGE_TOOL_CATALOG,
) as Array<[BridgeToolName, BridgeToolPolicy]>;

function namesWhere(predicate: (policy: BridgeToolPolicy) => boolean): BridgeToolName[] {
  return CATALOG_ENTRIES.filter(([, policy]) => predicate(policy)).map(([name]) => name);
}

/** Look up a Bridge tool's catalog policy, or undefined for non-catalog/synthetic tools. */
export function getBridgeToolPolicy(name: string): BridgeToolPolicy | undefined {
  return Object.hasOwn(BRIDGE_TOOL_CATALOG, name)
    ? BRIDGE_TOOL_CATALOG[name as BridgeToolName]
    : undefined;
}

/** Tools loaded lazily via tool search on ordinary chats. */
export const DEFERRED_BRIDGE_TOOL_NAMES: ReadonlySet<string> = new Set(
  namesWhere((policy) => policy.loading === "deferred"),
);

/** Read-only Bridge tools safe for SDK crash-retry (`idempotent: true`). */
export const IDEMPOTENT_BRIDGE_TOOL_NAMES: ReadonlySet<string> = new Set(
  namesWhere((policy) => policy.idempotent ?? policy.effect === "read"),
);

/** Tools hidden when git-backed source management is unavailable. */
export const SOURCE_MANAGEMENT_TOOL_NAMES: readonly BridgeToolName[] = namesWhere(
  (policy) => policy.requiresSourceManagement === true,
);

/** Tools excluded outside a Copilot Bridge source checkout or staging worktree. */
export const CHECKOUT_STAGING_TOOL_NAMES: readonly BridgeToolName[] = namesWhere(
  (policy) => policy.requiresBridgeCheckout === true,
);

/** Parent Bridge tools forwarded to remote Annex worker sessions. */
export const ANNEX_PARENT_TOOL_NAMES: ReadonlySet<string> = new Set(
  namesWhere((policy) => policy.annexParent === true),
);

/** Bridge tools denied in comparison twins because they mutate state outside the twin chat. */
export const OUTWARD_BRIDGE_TOOL_NAMES: readonly BridgeToolName[] = namesWhere(
  (policy) => policy.effect === "write",
);

/** Bridge tools denied in comparison twins because they wait on human interaction. */
export const USER_WAIT_BRIDGE_TOOL_NAMES: readonly BridgeToolName[] = namesWhere(
  (policy) => policy.effect === "user-wait",
);

/** Browser tools denied in comparison twins only when context === "authenticated". */
export const BROWSER_CONTEXT_BRIDGE_TOOL_NAMES: readonly BridgeToolName[] = namesWhere(
  (policy) => policy.browserContextGated === true,
);

/** Catalog tools explicitly excluded from unattended Helm background looks. */
export const HELM_LOOK_EXCLUDED_BRIDGE_TOOL_NAMES: readonly BridgeToolName[] = namesWhere(
  (policy) => policy.helmLook === "exclude",
);

/** Task/action write tools allowed in Helm looks only through Thinker's routine-scoped wrappers. */
export const HELM_LOOK_ROUTINE_WRITE_TOOL_NAMES: readonly BridgeToolName[] = namesWhere(
  (policy) => policy.helmLook === "routine-scoped",
);

/** True only for base Bridge tools explicitly allowlisted for unattended Helm looks. */
export function isHelmLookAllowedBaseTool(name: string): boolean {
  return getBridgeToolPolicy(name)?.helmLook === "allow";
}
