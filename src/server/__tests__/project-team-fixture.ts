import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import request from "supertest";
import { expect, vi } from "vitest";
import { registerAllBridgeTools } from "../agent-tools-mcp/register.js";
import { BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";
import type { CopilotBackend } from "../agent-backend/copilot-backend.js";
import type { AgentSessionConfig } from "../agent-backend/types.js";
import { createSessionManager } from "../session-manager.js";
import { createSessionWatchStore } from "../session-watch-store.js";
import { createTeamRunService } from "../team-run-service.js";
import { createTestApp } from "./test-app.js";

type Reply = string | { name: string; args: object };

export async function proveProjectTeam(f: {
  home: string; backend: CopilotBackend; configFor(model: string): AgentSessionConfig; requests: Record<string, unknown>[];
}, respond: (cb: (prompt: string) => Reply) => void) {
  const { app, ctx, db } = createTestApp({ copilotHome: f.home });
  const { backend } = f;
  const cwd = join(f.home, "workspace");
  const shell = process.platform === "win32" ? "powershell" : "bash";
  const { github, inference } = f.configFor("gpt-5-mini");
  const local = (cfg: AgentSessionConfig) => ({ ...cfg, github, inference, model: "gpt-5-mini",
    enableConfigDiscovery: false, mcpServers: {}, githubMcpToolConfig: undefined, memory: { enabled: false },
    availableTools: ["custom:*", "create", shell] });
  const create = backend.createSession.bind(backend), resume = backend.resumeSession.bind(backend);
  backend.createSession = cfg => create(local(cfg));
  backend.resumeSession = (id, cfg) => resume(id, local(cfg));
  ctx.bridgeToolsMcpServer = new BridgeToolsMcpServer(ctx);
  registerAllBridgeTools(ctx.bridgeToolsMcpServer, ctx);
  ctx.sessionWatchStore = createSessionWatchStore(db);
  const runs = ctx.teamRuns = createTeamRunService(db, ctx);
  vi.stubEnv("BRIDGE_DEFER_STARTUP_HOLD_MS", "0");
  const manager = ctx.sessionManager = createSessionManager(ctx, { config: { sessionMcpServers: {} },
    copilotHome: f.home, createBackend: () => backend });
  vi.unstubAllEnvs();
  try {
    await manager.initialize();
    const task = ctx.taskStore.createTask("Double an integer");
    const taskId = task.id;
    await ctx.skillCatalog!.refresh();
    ctx.taskStore.updateTask(taskId, { cwd, playbook: "coordination" });
    const chat = async (title: string) => {
      const { sessionId } = await manager.createTaskSession(taskId, task.title, [], "", cwd, undefined, { model: "gpt-5-mini" });
      ctx.taskStore.linkSession(taskId, sessionId);
      ctx.sessionTitles.setTitle(sessionId, title);
      return sessionId;
    };
    const coordinatorId = await chat("Release lead"), tests = await chat("Regression checks");
    let impl = "";
    const untouched = await chat("Unselected");
    const other = ctx.taskStore.createTask("Other task");
    ctx.taskStore.linkSession(other.id, untouched);
    ctx.teamOutcomeStore!.configure(taskId, coordinatorId, 0);
    const steps = new Map<string, number>();
    const goal = "Start the team now. Double an integer in double.cjs, test a negative input in check.cjs and log passes. No other changes.";
    const plan = "How would you split the work? Plan only.";
    const result = "Both outcomes accepted. The first replies lacked matching proof, so I requested checks only. Both workers ran node check.cjs and I reran it: -7 doubled to -14. No remaining gaps.";
    const decision = vi.spyOn(manager, "askDecision").mockResolvedValue([{ name: "intent", kind: "choice", value: "start", tied: false, confidence: 1,
      probabilities: ["start", "passive", "ask"].map(value => ({ value, probability: value === "start" ? 1 : 0 })) }]);
    const post = (prompt: string, clientMessageId = randomUUID()) => request(app).post("/api/chat")
      .set("Sec-Fetch-Site", "same-origin").send({ sessionId: coordinatorId, prompt, clientMessageId, waitForDelivery: true }).expect(202);
    expect(runs.latest(taskId)).toBeUndefined();
    const method = "node check.cjs";
    const build = "integer-v1";
    const team = (action: string, fields: object) => ({ name: "task_outcomes", args: { taskId, action, ...fields } });
    const brief = (key: string) => ({ key, revision: 1 });
    const assign = (key: string, title: string, ownerId: string) => team("assign", {
      key, revision: 0, ownerId, title, build, method, kind: "tested", next: title,
    });
    const dispatch = (key: string, correction = false) => team("dispatch", { ...brief(key),
      next: correction ? "Keep both files. Run the missing check only." : "Create your file and check it." });
    const report = (key: string, procedure = method) => ({ name: "verify_complete", args: {
      summary: "Negative input check", evidence: [{ kind: "tested", claim: "Doubling -7 returned -14.", result: "pass", ref: `node check.cjs ${key}` }],
      outcome: { taskId, ...brief(key), build, method: procedure, performed: true, evidenceIndex: 0 },
    } });
    const command = (key: string) => ({ name: shell, args: { command: `${method} ${key}`, description: "Check negative input", mode: "sync" } });
    const accept = (key: string) => {
      const o = ctx.teamOutcomeStore!.find(taskId, key);
      return team("accept", { ...brief(key), reportId: o && "receipt" in o ? o.receipt.reportId : "missing" });
    };
    const file = (name: string, text: string) => ({ name: "create", args: { path: join(cwd, name), file_text: text } });
    const script = (turn: string): Reply[] => {
      switch (turn) {
        case "plan-1": return [assign("self", "Auto-approve", coordinatorId), assign("other", "Unselected", untouched),
          assign("impl", "Implement double", impl), dispatch("impl"), dispatch("impl"), dispatch("tests")];
        case "job:impl-1": return [file("double.cjs", "module.exports = n => n * 2;\n"), report("impl", "wrong-check")];
        case "job:tests-1": return [file("check.cjs", "require('node:assert/strict').equal(require('./double.cjs')(-7), -14);\nrequire('node:fs').appendFileSync('passes.txt', process.argv[2]+'\\n');\n")];
        case "review-1": return [dispatch("impl", true), dispatch("tests", true)];
        case "job:impl-2": return [command("impl"), report("impl")];
        case "job:tests-2": return [command("tests"), report("tests")];
        case "review-2": return [command("lead"), team("list", { key: "impl" }), accept("impl"),
          team("list", { key: "tests" }), accept("tests"), team("conclude", {
            coverage: "complete", summary: result,
          })];
        default: return [];
      }
    };
    respond(() => "One worker can implement doubling while another writes the regression check. No work started.");
    await post(plan);
    await vi.waitFor(() => expect(manager.getSessionRunState(coordinatorId)).toBe("idle"));
    expect(runs.latest(taskId)).toBeUndefined();
    expect(decision).not.toHaveBeenCalled();
    let opening = 0;
    respond(prompt => {
      const active = runs.latest(taskId);
      if (!active) {
        const requestId = runs.requestId(coordinatorId, taskId);
        if (opening === 1 && (!requestId || !JSON.stringify(f.requests.at(-1)).includes(requestId))) return "Missing request";
        return [team("list", {}), team("start", { requestId, owners: [tests], newChats: 1 })][opening++] ?? "No start";
      }
      const a = active.attempts.find(a => a.status === "sent" && (!a.key || prompt.includes(`Only brief ${a.key},`)));
      if (a?.id === "request") return "I'll split the work and bring the checks back here.";
      if (!a) return "No work";
      impl = active.participants![1];
      const step = steps.get(a.id) ?? 0;
      steps.set(a.id, step + 1);
      return script(a.id)[step] ?? (a.id === "review-2" ? result
        : a.id === "review-1" ? "The files are in place. Requested the missing checks, not new edits."
        : a.id === "plan-1" ? "Assigned implementation and regression checks to separate workers."
        : a.id.endsWith("-1") ? "File ready; check outstanding." : "Negative input check passed.");
    });
    const done = new Promise<void>(resolve => {
      const unsubscribe = ctx.globalBus.subscribe(event => {
        if (event.taskId === taskId && runs.latest(taskId)?.report) { unsubscribe(); resolve(); }
      });
    });
    ctx.teamOutcomeStore!.change(coordinatorId, { action: "assign", taskId, key: "tests", revision: 0,
      title: "Test negative input", next: "Check a negative integer", ownerId: tests, kind: "tested", build, method });
    const messageId = randomUUID();
    await Promise.all([post(goal, messageId), post(goal, messageId)]);
    await vi.waitFor(() => expect(runs.latest(taskId), `opening ${opening}`).toBeDefined());
    await done;
    const run = runs.latest(taskId)!;
    expect(decision).toHaveBeenCalledTimes(1);
    expect(run.goal).toBe(goal);
    expect(run.report?.status, JSON.stringify(run)).toBe("complete");
    expect(run.attempts.map(a => a.id)).toEqual(["request", "plan-1", "job:impl-1", "job:tests-1", "review-1", "job:impl-2", "job:tests-2", "review-2"]);
    expect(run.attempts.every(a => a.status === "returned")).toBe(true);
    expect((await readFile(join(cwd, "passes.txt"), "utf8")).trim().split(/\r?\n/).sort()).toEqual(["impl", "lead", "tests"]);
    const panel = (await request(app).get(`/api/tasks/${taskId}/team-outcomes`).expect(200)).body;
    expect(panel.run).toEqual(run);
    const outcomes = panel.outcomes;
    expect(outcomes).toMatchObject([impl, tests].map(ownerId => ({ state: "accepted", ownerId, reviewerId: coordinatorId })));
    expect(ctx.completionReportStore!.listForTask(taskId).map(r => r.playbookLabel)).toEqual(["Coordination", "Coordination"]);
    expect(ctx.taskHistoryStore!.countEntries(taskId)).toBe(3);
    expect(ctx.interruptedRunStore!.list()).toEqual([]);
    expect(ctx.taskHistoryStore!.countEntries(other.id)).toBe(0);
    expect(manager.getSessionRunState(untouched)).toBe("idle");
    const transcript = (await request(app).get(`/api/sessions/${coordinatorId}/messages-fast`).expect(200)).body;
    expect(transcript.messages.filter((m: { role: string; content: string }) => m.role === "assistant" && m.content === result)).toHaveLength(1);
    expect(await readFile(join(cwd, "double.cjs"), "utf8")).toContain("n * 2");
    const wake = manager.getRuntimeWake.bind(manager);
    for (const condition of ["stop", "question"]) {
      let next = "", opening = 0, before = 0;
      respond(() => {
        if (opening++ === 0) {
          next = runs.requestId(coordinatorId, taskId)!;
          return team("start", { requestId: next, owners: [tests] });
        }
        return "Ready";
      });
      const probe = vi.spyOn(manager, "getRuntimeWake").mockImplementation(async sid => {
        const result = await wake(sid);
        if (sid === coordinatorId && runs.get(next)?.attempts[1]?.status === "reserved" && manager.getSessionRunState(sid) === "busy") {
          before = f.requests.length;
          if (condition === "stop") runs.stop(taskId, next);
          else ctx.eventBusRegistry.getOrCreateBus(sid).emitUserInputRequested({ requestId: "keep-me", question: "Continue?", allowFreeform: true });
        }
        return result;
      });
      await post(goal);
      await vi.waitFor(() => {
        expect(runs.get(next)?.report?.status).toBe(condition === "stop" ? "stopped" : "attention");
        expect(manager.getSessionRunState(coordinatorId)).toBe("idle");
      });
      probe.mockRestore();
      expect(f.requests).toHaveLength(before);
      expect(runs.get(next)?.attempts[1].status).toBe("held");
    }
    expect(ctx.eventBusRegistry.getBus(coordinatorId)?.getPendingInteractionIndex().pendingUserInputs[0]?.requestId).toBe("keep-me");
    expect(ctx.teamOutcomeStore!.view(taskId).outcomes).toEqual(outcomes);
  } finally { await manager.gracefulShutdown(); }
}
