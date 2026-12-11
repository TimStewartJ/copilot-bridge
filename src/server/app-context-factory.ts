import { join } from "node:path";
import { homedir } from "node:os";
import { readdir, readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./db.js";
import { createTaskStore } from "./task-store.js";
import { recordTaskEdit, type RecordTaskEdit } from "./task-edit-telemetry.js";
import { createTaskGroupStore } from "./task-group-store.js";
import { createSessionMetaStore } from "./session-meta-store.js";
import { createSessionWorkspaceStore } from "./session-workspace-store.js";
import { createSessionPlaybookStore } from "./session-playbook-store.js";
import { createSkillCatalog } from "./skill-catalog.js";
import { createSkillPackManager } from "./skill-packs.js";
import { createSkillUsageStore } from "./skill-usage-store.js";
import { CuaDriverInstaller } from "./cua-driver.js";
import { createTaskStartersStore } from "./task-starters-store.js";
import { createUnattendedRunStore } from "./unattended-run-store.js";
import { createTaskHistoryStore } from "./task-history-store.js";
import { createCompletionReportStore } from "./completion-report-store.js";
import { createTeamOutcomeStore } from "./team-outcome-store.js";
import { createTeamRunService } from "./team-run-service.js";
import { createTaskPageStore } from "./task-page-store.js";
import { createSettingsStore } from "./settings-store.js";
import { createSessionTitlesStore } from "./session-titles.js";
import { parseWorkspaceYamlSessionName } from "./session-workspace-yaml.js";
import { createBridgeSessionStateStore } from "./bridge-session-state-store.js";
import { createCopilotCliSessionCatalog } from "./copilot-cli-session-catalog.js";
import { createReadStateStore } from "./read-state-store.js";
import { createModelComparisonService, createModelComparisonStore } from "./model-comparison.js";
import { createTwinWorkspace, removeTwinWorkspace, twinWorkspaceChanged } from "./comparison-workspace.js";
import { sendChatMessage } from "./chat-message-delivery.js";
import { createChatGradeStore, createChatGrader, createChatGradesService, hasChatEventsLog, readChatEventsForGrading } from "./chat-grading.js";
import { createChecklistStore } from "./checklist-store.js";
import { createCalendarStore } from "./calendar-store.js";
import { createDocsStore } from "./docs-store.js";
import { createDocsIndex } from "./docs-index.js";
import { createSearchIndex } from "./search-index.js";
import { createDocsSnapshotStore, STARTUP_SNAPSHOT_MIN_INTERVAL_MS } from "./docs-snapshot-store.js";
import { createTagStore } from "./tag-store.js";
import { createMcpServerStore } from "./mcp-server-store.js";
import { createCopilotModelPriceStore } from "./copilot-model-price-store.js";
import { createCopilotUsageStore } from "./copilot-usage-store.js";
import { createTelemetryStore } from "./telemetry-store.js";
import { createSessionContextStore } from "./session-context-store.js";
import { createVoiceJobStore } from "./voice-job-store.js";
import { createEventBusRegistry } from "./event-bus.js";
import { createGlobalBus } from "./global-bus.js";
import type { AppContext } from "./app-context.js";
import { createTranscriptionService } from "./transcription-service.js";
import { createVoiceJobManager } from "./voice-job-manager.js";
import { createVoiceRuntime, followSelectedSpeechModel } from "./voice/voice-runtime.js";
import { createHelmStore } from "./helm/helm-store.js";
import { createHelmThinkerStore } from "./helm/thinker/store.js";
import type { RuntimePaths } from "./runtime-paths.js";
import { createDeferredPromptStore } from "./deferred-prompt-store.js";
import { createDeferredPromptRunner } from "./deferred-prompt-runner.js";
import { createTriggerStore } from "./triggers/store.js";
import { createTriggerService } from "./triggers/service.js";
import { createTriggerChatRunner } from "./triggers/chat-runner.js";
import { createTriggerTaskRunner } from "./triggers/task-runner.js";
import { createInterruptedRunStore } from "./interrupted-run-store.js";
import { createChatMessageIdStore } from "./chat-message-id-store.js";
import { createUnsentMessageStore } from "./unsent-message-store.js";
import { createBackgroundCommandStore } from "./background-command-store.js";
import { createDeferDeliveryGuard } from "./defer-delivery-guard.js";
import { createSessionManager } from "./session-manager.js";
import { createAnnexService } from "./annex-service.js";

import { createManagementJobStore } from "./management-job-store.js";
import { createEventLogStatsFoldStore } from "./event-log-stats-fold-store.js";
import { resolveSessionEventsPath, setEventLogStatsPersistence } from "./session-disk-reader.js";
import { isUnlistedSessionId } from "./unlisted-sessions.js";
import { createSessionWatchStore } from "./session-watch-store.js";
import { SessionWatchService } from "./session-watch-service.js";
import {
  BridgeToolsMcpServer,
  registerAllBridgeTools,
} from "./agent-tools-mcp/index.js";

export interface CreateAppContextOptions {
  runtimePaths: RuntimePaths;
  apiBasePath: string;
  launcherLogPath?: string;
  isStaging?: boolean;
  sessionModel?: string;
  excludedToolNames?: Iterable<string>;
  enableStartupDocsSnapshot?: boolean;
}

export interface CreatedAppContext {
  ctx: AppContext;
  db: DatabaseSync;
}

export function createAppContext(options: CreateAppContextOptions): CreatedAppContext {
  const { runtimePaths } = options;
  Object.assign(process.env, runtimePaths.env);

  const dataDir = runtimePaths.dataDir;
  const db = openDatabase(dataDir);
  const globalBus = createGlobalBus();
  const eventBusRegistry = createEventBusRegistry();
  const recordEdit: RecordTaskEdit = (actor, edit) => recordTaskEdit(ctx, actor, edit);
  const taskStore = createTaskStore(db, globalBus, { runtimePaths, recordEdit });
  const taskGroupStore = createTaskGroupStore(db, globalBus);
  const settingsStore = createSettingsStore(db);
  const sessionMetaStore = createSessionMetaStore(db);
  const sessionWorkspaceStore = createSessionWorkspaceStore(db);
  const sessionPlaybookStore = createSessionPlaybookStore(db);
  const skillUsageStore = createSkillUsageStore(db);
  const taskStartersStore = createTaskStartersStore(db);
  const unattendedRunStore = createUnattendedRunStore(db);
  let skillCatalog: ReturnType<typeof createSkillCatalog> | undefined;
  const skillPacks = createSkillPackManager({
    dataDir,
    getPacks: () => settingsStore.getSettings().skillPacks ?? [],
    onChanged: () => { void skillCatalog?.refresh().catch(() => undefined); },
  });
  skillCatalog = createSkillCatalog({
    getCopilotHome: () => runtimePaths.copilotHome ?? join(homedir(), ".copilot"),
    listPackRoots: () => skillPacks.activeRoots(undefined, { ignoreTags: true }),
    onRefreshed: () => globalBus.emit({ type: "skills:changed" }),
  });
  const taskHistoryStore = createTaskHistoryStore(db);
  const completionReportStore = createCompletionReportStore(db);
  const taskPageStore = createTaskPageStore(db);
  const sessionTitles = createSessionTitlesStore(db);
  const bridgeSessionStateStore = createBridgeSessionStateStore(db);
  const readStateStore = createReadStateStore(db);
  const modelComparisonStore = createModelComparisonStore(db);
  const chatGradeStore = createChatGradeStore(db);
  const checklistStore = createChecklistStore(db, globalBus, recordEdit);
  const calendarStore = createCalendarStore(db, globalBus);
  const telemetryStore = createTelemetryStore(db);
  const tagStore = createTagStore(db, recordEdit);
  const mcpServerStore = createMcpServerStore(db);
  const copilotModelPriceStore = createCopilotModelPriceStore(db);
  const copilotUsageStore = createCopilotUsageStore(db);
  const sessionContextStore = createSessionContextStore(db);
  // Durable fold cache: large session logs resume their stats scan after a restart.
  setEventLogStatsPersistence(createEventLogStatsFoldStore(db));
  const cliSessionCatalog = createCopilotCliSessionCatalog({
    copilotHome: runtimePaths.copilotHome,
    recordSpan: (name, duration, sessionId, metadata) =>
      telemetryStore.recordSpan({ name, duration, sessionId, metadata, source: "server" }),
  });
  const voiceJobStore = createVoiceJobStore(db);
  const managementJobStore = createManagementJobStore(db, { dataDir });
  const docsStore = createDocsStore(runtimePaths.docsDir);
  const docsIndex = createDocsIndex(db, docsStore, {
    // Agents write docs through tools while a reader has the page open; tell clients to refresh.
    onChange: (change) => globalBus.emit({ type: "docs:changed", ...(change.path ? { docPath: change.path } : {}) }),
  });
  const docsSnapshotStore = createDocsSnapshotStore(
    runtimePaths.docsDir,
    runtimePaths.docsSnapshotsDir ?? join(dataDir, "backups", "docs", "snapshots"),
  );
  docsIndex.reindex();
  if (options.enableStartupDocsSnapshot) {
    try {
      docsSnapshotStore.createSnapshot({
        reason: "startup",
        allowEmpty: false,
        skipIfRecentMs: STARTUP_SNAPSHOT_MIN_INTERVAL_MS,
        skipIfUnchanged: true,
      });
    } catch (error) {
      console.warn(`[docs-snapshots] Startup snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const deferredPromptStore = createDeferredPromptStore(db);
  const triggerStore = createTriggerStore(db);
  const interruptedRunStore = createInterruptedRunStore(db);
  const chatMessageIdStore = createChatMessageIdStore(db);
  const unsentMessageStore = createUnsentMessageStore(db);
  try {
    const interrupted = unsentMessageStore.recoverAfterRestart();
    if (interrupted > 0) console.log(`[chat] ${interrupted} message(s) never reached the agent before the last stop; kept as not sent`);
  } catch (error) {
    console.warn("[chat] Could not mark undelivered messages after restart:", error instanceof Error ? error.message : error);
  }
  const backgroundCommandStore = createBackgroundCommandStore(db);
  const sessionWatchStore = createSessionWatchStore(db);
  const deferDeliveryGuard = createDeferDeliveryGuard();
  const copilotHome = runtimePaths.copilotHome;
  const voiceRuntime = createVoiceRuntime(runtimePaths);
  // A preview pointed at the production voice folder must leave what is in it alone.
  followSelectedSpeechModel(voiceRuntime, () => settingsStore.getSettings().chatMic, {
    fetchMissing: !(options.isStaging && runtimePaths.env.BRIDGE_VOICE_DIR?.trim()),
  });
  const helmStore = createHelmStore(db);
  const helmThinkerStore = createHelmThinkerStore(db);

  const ctx: AppContext = {
    taskStore,
    taskGroupStore,
    settingsStore,
    sessionMetaStore,
    sessionWorkspaceStore,
    sessionPlaybookStore,
    skillCatalog,
    skillPacks,
    skillUsageStore,
    cuaDriver: new CuaDriverInstaller({ dataDir }),
    taskStartersStore,
    unattendedRunStore,
    taskHistoryStore,
    completionReportStore,
    teamOutcomeStore: createTeamOutcomeStore(db, completionReportStore),
    taskPageStore,
    sessionTitles,
    bridgeSessionStateStore,
    cliSessionCatalog,
    readStateStore,
    chatGradeStore,
    checklistStore,
    calendarStore,
    docsStore,
    docsIndex,
    docsSnapshotStore,
    tagStore,
    mcpServerStore,
    copilotModelPriceStore,
    copilotUsageStore,
    telemetryStore,
    sessionContextStore,
    globalBus,
    eventBusRegistry,
    // Late-bound: the session manager and voice job manager need ctx, so they are set below.
    sessionManager: null!,
    transcriptionService: createTranscriptionService({
      installer: voiceRuntime.installer,
      engine: voiceRuntime.engine,
      env: runtimePaths.env,
      logger: console,
    }),
    voiceRuntime,
    helmStore,
    helmThinkerStore,
    voiceJobManager: null!,
    managementJobStore,
    deferredPromptStore,
    triggerStore,
    interruptedRunStore,
    chatMessageIdStore,
    unsentMessageStore,
    backgroundCommandStore,
    sessionWatchStore,
    copilotHome,
    apiBasePath: options.apiBasePath,
    runtimePaths,
    launcherLogPath: options.launcherLogPath,
    isStaging: options.isStaging,
  };

  const excludedToolNames = new Set(options.excludedToolNames ?? []);
  const bridgeToolsMcpServer = new BridgeToolsMcpServer(ctx);
  registerAllBridgeTools(bridgeToolsMcpServer, ctx, { excludedToolNames });
  ctx.bridgeToolsMcpServer = bridgeToolsMcpServer;

  ctx.annex = createAnnexService(db, ctx, dataDir);
  const sessionManager = createSessionManager(ctx, {
    config: {
      get sessionMcpServers() {
        return settingsStore.getMcpServers();
      },
      ...(options.sessionModel ? { model: options.sessionModel } : {}),
    },
    ...(copilotHome ? { copilotHome } : {}),
    runtimePaths,
  });
  ctx.sessionManager = sessionManager;
  ctx.teamRuns = createTeamRunService(db, ctx);
  ctx.modelComparisons = createModelComparisonService({
    store: modelComparisonStore,
    getSettings: () => settingsStore.getSettings(),
    listModels: () => sessionManager.listModels(),
    createTwinWorkspace: (mainSessionId, twinSessionId) => createTwinWorkspace(
      sessionManager.getEffectiveSessionCwd(mainSessionId),
      join(dataDir, "comparison-worktrees", twinSessionId),
    ),
    removeTwinWorkspace: ({ repo, worktree }) => removeTwinWorkspace(repo, worktree),
    twinWorkspaceChanged,
    createTwin: async ({ sessionId, taskId, playbook, setup, cwd }) => {
      // Pinned before the chat exists, so it starts there rather than in the task's folder.
      if (cwd) sessionWorkspaceStore.setWorkspace(sessionId, cwd);
      const options = {
        model: setup.model,
        ...(setup.reasoningEffort ? { reasoningEffort: setup.reasoningEffort } : {}),
        ...(setup.contextTier ? { contextTier: setup.contextTier } : {}),
        ...(playbook ? { playbook } : {}),
        expectedSessionId: sessionId,
      };
      const task = taskId ? taskStore.getTask(taskId) : undefined;
      if (task) {
        await sessionManager.createTaskSession(task.id, task.title, task.workItems, task.notes, task.cwd, undefined, options);
      } else {
        await sessionManager.createSession(options);
      }
    },
    switchModel: async (sessionId, setup) => {
      // A first turn is short, so compacting to fit a smaller model is safe to accept.
      const result = await sessionManager.setSessionModel(sessionId, setup.model, setup.reasoningEffort, setup.contextTier, {
        compactionDecision: "compact",
      });
      return result.status === "applied";
    },
    sendMessage: async (sessionId, prompt, peer) => {
      await sendChatMessage(ctx, sessionId, prompt, { waitForDelivery: true, peer });
    },
    sendFirstMessage: async (sessionId, prompt, attachments, mode) => {
      await sendChatMessage(ctx, sessionId, prompt, {
        ...(attachments ? { attachments } : {}),
        ...(mode ? { mode } : {}),
        waitForDelivery: true,
        sender: { kind: "user" },
      });
    },
    readEvents: (sessionId) => readChatEventsForGrading(resolveSessionEventsPath(copilotHome, sessionId)),
    isBusy: (sessionId) => sessionManager.getSessionRunState(sessionId) !== "idle",
    hasPendingInput: (sessionId) => sessionManager.getPendingUserInputCount(sessionId) > 0,
    hasQueuedWork: (sessionId) => deferredPromptStore.hasActiveForSession(sessionId)
      || deferredPromptStore.listDeliveriesForSession(sessionId)
        .some((prompt) => prompt.status === "pending" || prompt.status === "running")
      || interruptedRunStore.list().some((marker) => marker.sessionId === sessionId),
    abort: async (sessionId) => { await sessionManager.abortSession(sessionId); },
    askJudge: async ({ model, reasoningEffort, contextTier, system, prompt, tools, builtInTools, timeoutMs }) => {
      const helper = await sessionManager.createHelperSession({
        clientName: "Copilot Bridge Comparison",
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(contextTier ? { contextTier } : {}),
        systemMessage: { mode: "replace", content: system },
        // Only these: no shell, no file tools, no MCP or Bridge tools.
        availableTools: [...tools.map((tool) => tool.name), ...builtInTools],
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          defer: "never",
          skipPermission: true,
          handler: (args: unknown) => tool.handler(args),
        })),
      });
      try {
        const response = await helper.session.sendAndWait({ prompt, attachments: [] }, timeoutMs) as { data?: { content?: unknown } } | undefined;
        const content = response?.data?.content;
        return typeof content === "string" ? content : undefined;
      } finally {
        void helper.dispose().catch(() => undefined);
      }
    },
    copilotHome: copilotHome ?? join(homedir(), ".copilot"),
  });
  ctx.chatGrades = createChatGradesService({
    store: chatGradeStore,
    grader: createChatGrader({
      store: chatGradeStore,
      classify: (request) => sessionManager.classifyTrajectory(request),
      readEvents: (sessionId) => readChatEventsForGrading(resolveSessionEventsPath(copilotHome, sessionId)),
    }),
    // The usage reader is created with the API services; until then there are no chats to offer.
    readUsageSessions: async () => (await ctx.copilotUsageReader?.readSummary({ range: "all" }))?.sessions ?? [],
    scheduledSessionIds: (sessionIds) => new Set(Object.values(bridgeSessionStateStore.listStatesFor(sessionIds))
      .filter((state) => state.triggeredBy === "schedule")
      .map((state) => state.sessionId)),
    hasEventsLog: (sessionId) => hasChatEventsLog(resolveSessionEventsPath(copilotHome, sessionId)),
    chatTitles: async (sessionIds) => {
      const states = bridgeSessionStateStore.listStatesFor(sessionIds);
      const catalog = sessionIds.length > 0 ? await cliSessionCatalog.listSessions({ ids: sessionIds }).catch(() => undefined) : undefined;
      const summaries = new Map((catalog ?? []).map((session) => [session.sessionId, session.summary?.trim()]));
      return new Map(sessionIds.map((sessionId) => [
        sessionId,
        states[sessionId]?.titleOverride?.trim() || sessionTitles.getTitle(sessionId)?.trim() || summaries.get(sessionId) || "",
      ]));
    },
    modelNames: async () => new Map((await sessionManager.listModels()).map((model) => [model.id, model.name])),
    chatContext: (sessionIds) => {
      const states = bridgeSessionStateStore.listStatesFor(sessionIds);
      return new Map(sessionIds.map((sessionId) => {
        const task = taskStore.findTaskBySessionId(sessionId);
        const playbook = states[sessionId]?.playbook;
        return [sessionId, {
          ...(playbook ? { playbook } : {}),
          ...(task ? { taskId: task.id, taskTitle: task.title } : {}),
        }];
      }));
    },
    twinSourceOf: (sessionId) => modelComparisonStore.sourceOfTwin(sessionId),
    readEvents: (sessionId, maxBytes) => readChatEventsForGrading(resolveSessionEventsPath(copilotHome, sessionId), maxBytes),
  });
  ctx.searchIndex = createSearchIndex(db, {
    copilotHome: copilotHome ?? join(homedir(), ".copilot"),
    taskStore,
    sessionMetaStore,
    sessionTitles,
    docsIndex,
    recordSpan: (name, duration, metadata) => telemetryStore.recordSpan({ name, duration, metadata, source: "server" }),
    listSessions: async () => {
      const sessionStateDir = join(copilotHome ?? join(homedir(), ".copilot"), "session-state");
      try {
        return (await readdir(sessionStateDir, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && !isUnlistedSessionId(entry.name))
          .map((entry) => ({ sessionId: entry.name }));
      } catch (error) {
        if (
          typeof error === "object"
          && error !== null
          && "code" in error
          && (error as { code?: unknown }).code === "ENOENT"
        ) {
          return [];
        }
        throw error;
      }
    },
    readSessionTitle: async (sessionId) => {
      try {
        const content = await readFile(
          join(copilotHome ?? join(homedir(), ".copilot"), "session-state", sessionId, "workspace.yaml"),
          "utf8",
        );
        return parseWorkspaceYamlSessionName(content);
      } catch (error) {
        if (
          typeof error === "object"
          && error !== null
          && "code" in error
          && ((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR")
        ) {
          return undefined;
        }
        throw error;
      }
    },
  });
  ctx.voiceJobManager = createVoiceJobManager({
    dataDir,
    store: voiceJobStore,
    transcriptionService: ctx.transcriptionService,
    sessionManager,
    taskStore,
    chatDelivery: ctx,
    settingsStore,
    modelComparisons: ctx.modelComparisons,
  });
  const emitTriggerSummary = (sessionId: string) => ctx.triggerService?.emitChatSummary(sessionId);
  ctx.deferredPromptRunner = createDeferredPromptRunner(
    deferredPromptStore,
    sessionManager,
    globalBus,
    deferDeliveryGuard,
    {
      telemetryStore,
      emitSummary: (sessionId) => { if (helmStore.isHelmSession(sessionId)) emitTriggerSummary(sessionId); },
      onPeerSettled: (sessionId) => ctx.sessionWatches?.scheduleIfWatched(sessionId),
      // A trigger may be waiting for the chat a message just let go of.
      onSettled: () => ctx.triggerChatRunner?.poke(),
    },
  );
  ctx.sessionWatches = new SessionWatchService({
    store: sessionWatchStore,
    globalBus,
    sessionManager,
    lastReplyId: (id) => eventBusRegistry.getBus(id)?.getTerminalState().terminalAssistantEventId,
    deferredPromptRunner: () => ctx.deferredPromptRunner,
    managementJobStore,
    interruptedRunStore,
    completionReportStore,
    pendingQuestions: (sessionId) => {
      const index = eventBusRegistry.getBus(sessionId)?.getPendingInteractionIndex();
      return [
        ...(index?.pendingUserInputs ?? []).map((request) => ({
          requestId: String(request.requestId),
          kind: "question" as const,
          text: request.question,
          ...(request.choices?.length ? { choices: request.choices } : {}),
        })),
        ...(index?.pendingElicitations ?? []).map((request) => ({
          requestId: String(request.requestId),
          kind: "form" as const,
          text: request.message,
        })),
      ];
    },
    sessionTitle: async (sessionId) => {
      const override = bridgeSessionStateStore.listStatesFor([sessionId])[sessionId]?.titleOverride?.trim()
        || sessionTitles.getTitle(sessionId)?.trim();
      if (override) return override;
      const [session] = await sessionManager.readSessionsFromDisk([sessionId], { includeArchived: true });
      return typeof session?.summary === "string" ? session.summary.trim() || undefined : undefined;
    },
  });
  ctx.triggerChatRunner = createTriggerChatRunner(triggerStore, sessionManager, globalBus, deferDeliveryGuard, {
    telemetryStore,
    emitSummary: emitTriggerSummary,
    onParentMessageQueued: () => ctx.deferredPromptRunner?.poke(),
  });
  ctx.triggerTaskRunner = createTriggerTaskRunner({
    store: triggerStore,
    taskStore,
    taskHistoryStore,
    sessionManager,
    sessionMetaStore,
    globalBus,
    telemetryStore,
    isStaging: options.isStaging === true,
    isHelmEnabled: () => helmThinkerStore.getSettings().enabled,
    persistHelmEvent: (event) => helmThinkerStore.appendPendingEvent(event),
    wakeHelmEvents: (wakeOptions) => ctx.helmThinker?.wakePendingEvents(wakeOptions),
  });
  ctx.triggerService = createTriggerService({
    store: triggerStore,
    taskStore,
    globalBus,
    deferredPromptStore,
    chatRunner: ctx.triggerChatRunner,
    taskRunner: ctx.triggerTaskRunner,
    outboxRunner: ctx.deferredPromptRunner,
    isAutomationTurnCurrent: (id) => sessionManager.isAutomationTurnCurrent(id),
  });
  return { ctx, db };
}

export function initializeTriggerAndDeliveryRunners(ctx: AppContext): void {
  startSkillCatalog(ctx);
  try {
    ctx.managementJobStore?.reconcileResultDeliveries();
  } catch (error) {
    console.error("[management-jobs] Could not queue unsent job results at startup:", error);
  }
  ctx.deferredPromptRunner?.start();
  ctx.sessionWatches?.start();
  ctx.triggerChatRunner?.start();
  ctx.triggerTaskRunner?.start();
  ctx.modelComparisons?.start();
}
/** Git packs older than this are fetched again when the server starts. */
const SKILL_PACK_STARTUP_STALE_MS = 12 * 60 * 60_000;

/** Sessions started before the first scan only miss their <skill_roles> hints. */
export function startSkillCatalog(ctx: AppContext): void {
  const catalog = ctx.skillCatalog;
  const packs = ctx.skillPacks;
  if (!catalog) return;
  void (async () => {
    try {
      await packs?.listStatuses();
    } catch (error) {
      console.warn("[skill-packs] Could not read pack state:", error instanceof Error ? error.message : error);
    }
    catalog.start();
    if (packs && !ctx.isStaging) {
      try {
        await packs.syncAll({ staleAfterMs: SKILL_PACK_STARTUP_STALE_MS });
        await packs.pruneRemoved();
      } catch (error) {
        console.warn("[skill-packs] Startup sync failed:", error instanceof Error ? error.message : error);
      }
    }
  })();
}
