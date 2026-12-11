import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import request from "supertest";
import { expect, vi } from "vitest";
import { registerAllBridgeTools } from "../agent-tools-mcp/register.js";
import { BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";
import type { CopilotBackend } from "../agent-backend/copilot-backend.js";
import type { AgentSessionConfig } from "../agent-backend/types.js";
import { sendChatMessage } from "../chat-message-delivery.js";
import { peerDelivery } from "../peer-message.js";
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
  vi.stubEnv("BRIDGE_MAX_CACHED_SESSIONS", "3");
  const manager = ctx.sessionManager = createSessionManager(ctx, { config: { sessionMcpServers: {} },
    copilotHome: f.home, createBackend: () => backend });
  vi.unstubAllEnvs();
  try {
    await manager.initialize();
    expect(manager.getRuntimeActivity().capacity.cache.limit).toBe(3);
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
    const goal = "Start the team now. Add workers as needed. Double integers in double.cjs. Test negative, zero and positive inputs in check.cjs and log passes. No other changes.";
    const plan = "How would you split the work? Plan only.";
    const result = "All four outcomes accepted. I reassigned the unfinished check, returned incomplete proof and reran all three cases together. Doubling -7, 0 and 7 gave -14, 0 and 14. No remaining gaps.";
    const decision = vi.spyOn(manager, "askDecision");
    const post = (prompt: string, clientMessageId = randomUUID()) => request(app).post("/api/chat")
      .set("Sec-Fetch-Site", "same-origin").send({ sessionId: coordinatorId, prompt, clientMessageId, waitForDelivery: true }).expect(202);
    expect(runs.latest(taskId)).toBeUndefined();
    const method = "node check.cjs";
    const build = "integer-v1";
    const team = (action: string, fields: object) => ({ name: "task_outcomes", args: { taskId, action, ...fields } });
    const current = (key: string) => ctx.teamOutcomeStore!.find(taskId, key);
    const brief = (key: string) => ({ key, revision: current(key)?.revision ?? 1 });
    const assign = (key: string, title: string, ownerId: string) => team("assign", {
      key, revision: 0, ownerId, title, build, method, kind: "tested", next: title,
    });
    const dispatch = (key: string, correction = false) => team("dispatch", { ...brief(key),
      next: correction ? "Keep both files. Run the missing check only." : "Create your file and check it." });
    const value = (key: string) => key === "positive" ? 7 : key === "zero" ? 0 : -7;
    const report = (key: string, procedure = method, sample = key) => ({ name: "verify_complete", args: {
      summary: `Checked ${value(sample)}`, evidence: [{ kind: "tested", claim: `Doubling ${value(sample)} returned ${value(sample) * 2}.`, result: "pass", ref: `${method} ${sample}` }],
      outcome: { taskId, ...brief(key), build, method: procedure, performed: true, evidenceIndex: 0 },
    } });
    const command = (key: string) => ({ name: shell, args: { command: `${method} ${key}`, description: "Check integer doubling", mode: "sync" } });
    const receipt = (key: string) => {
      const o = current(key);
      return { ...brief(key), reportId: o && "receipt" in o ? o.receipt.reportId : "missing" };
    };
    const accept = (key: string) => [team("list", { key }), team("accept", receipt(key))];
    const file = (name: string, text: string) => ({ name: "create", args: { path: join(cwd, name), file_text: text } });
    const script = (turn: string): Reply[] => {
      switch (turn) {
        case "job:impl-1": return [file("double.cjs", "module.exports = n => n * 2;\n"), report("impl", "wrong-check")];
        case "job:tests-1": return [file("check.cjs", [
          "const check = require('node:assert/strict'), double = require('./double.cjs');",
          "const sample = process.argv[2];",
          "const cases = {positive: [[7,14]], zero: [[0,0]], lead: [[-7,-14],[0,0],[7,14]]};",
          "for (const [input, expected] of cases[sample] ?? [[-7,-14]]) check.equal(double(input), expected);",
          "require('node:fs').appendFileSync('passes.txt', sample+'\\n');",
        ].join("\n"))];
        case "review-1": return [dispatch("impl", true), dispatch("tests", true),
          team("continue", { next: "Finish the input checks without repeating edits.", newChats: 3 })];
        case "job:impl-2": return [command("impl"), report("impl")];
        case "job:tests-2": return ["The test is written but I haven't run it."];
        case "review-2": {
          const [, , replacement, zero, positive] = runs.latest(taskId)!.participants!;
          return [...accept("impl"), team("dispatch", { ...brief("tests"), ownerId: replacement, next: "Run the existing negative check." }),
            assign("zero", "Check zero", zero), dispatch("zero", true),
            assign("positive", "Check positive input", positive), dispatch("positive", true)];
        }
        case "job:tests-3": return [command("tests"), report("tests")];
        case "job:zero-1": return ["Zero check outstanding."];
        case "job:positive-1": return [command("negative"), report("positive", method, "negative")];
        case "review-3": return [...accept("tests"), dispatch("zero", true), team("list", { key: "positive" }),
          team("dispatch", { ...receipt("positive"), next: "That receipt tested -7. Check +7, not -7." })];
        case "job:zero-2": return [command("zero"), report("zero")];
        case "job:positive-2": return [command("positive"), report("positive")];
        case "review-4": return [...accept("zero"), ...accept("positive"), team("release", { ownerId: tests })];
        case "review-5": return [command("lead"), team("conclude", { coverage: "complete", summary: result })];
        default: return [];
      }
    };
    respond(() => "One worker can implement doubling while another writes the regression check. No work started.");
    await post(plan);
    await vi.waitFor(() => expect(manager.getSessionRunState(coordinatorId)).toBe("idle"));
    expect(runs.latest(taskId)).toBeUndefined();
    expect(decision).not.toHaveBeenCalled();
    let opening = 0;
    let outside: Promise<PromiseSettledResult<unknown>[]> | undefined;
    respond(prompt => {
      const active = runs.latest(taskId);
      const sent = active?.attempts.filter(a => a.status === "sent") ?? [];
      const a = sent.find(a => a.key && prompt.includes(`Only brief ${a.key},`)) ?? sent.find(a => !a.key);
      if (!a) {
        // The coordinator's own turn starts the run and dispatches before Bridge sends any turn.
        impl ||= active?.participants?.[1] ?? "";
        const opener = [() => team("list", {}), () => team("start", { goal, owners: [tests], newChats: 1, canRecruit: true }),
          () => assign("impl", "Implement double", impl), () => dispatch("impl"), () => dispatch("tests")];
        return opener[opening++]?.() ?? "Two workers will write the implementation and regression check separately.";
      }
      if (a.id === "job:impl-1" && !outside) {
        const peer = peerDelivery({ sessionId: untouched, kind: "agent" }, "update");
        const helm = peerDelivery({ sessionId: untouched, kind: "helm" }, "request");
        outside = Promise.allSettled([
          sendChatMessage(ctx, coordinatorId, "Check progress", { peer: helm, waitForDelivery: true }),
          sendChatMessage(ctx, impl, "Status update", { peer, queue: "before_send", waitForDelivery: true }),
        ]);
      }
      const step = steps.get(a.id) ?? 0;
      steps.set(a.id, step + 1);
      const handoffs: Record<string, string> = {
        "review-1": "The files are in place. Requested checks only and recruited help for the remaining inputs.",
        "review-2": "Implementation accepted. Transferred the negative check and assigned zero and positive inputs.",
        "review-3": "The positive test used a negative number. Sent it back for correction and requested the missing zero check.",
        "review-4": "Individual checks passed. The combined check is still outstanding.",
        "review-5": result,
      };
      return script(a.id)[step] ?? handoffs[a.id] ?? (a.id.endsWith("-1") ? "File ready; check outstanding." : "Submitted check.");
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
    const incoming = await outside;
    const run = runs.latest(taskId)!;
    const refused = { status: "rejected", reason: { message: expect.stringContaining("Not sent") } };
    expect(incoming).toMatchObject([refused, refused]);
    expect(decision).not.toHaveBeenCalled();
    expect(run.goal).toBe(goal);
    expect(run.report?.status, JSON.stringify(run)).toBe("complete");
    // Jobs a lead turn dispatches start as their chats become ready; only their batch is fixed.
    const batches: string[][] = [[]];
    for (const a of run.attempts) {
      if (a.role === "worker") batches.at(-1)!.push(a.id);
      else batches.push([a.id], []);
    }
    expect(batches.filter(b => b.length).map(b => b.sort())).toEqual([["job:impl-1", "job:tests-1"],
      ["review-1"], ["job:impl-2", "job:tests-2"], ["review-2"], ["job:positive-1", "job:tests-3", "job:zero-1"], ["review-3"],
      ["job:positive-2", "job:zero-2"], ["review-4"], ["review-5"]]);
    expect(run.attempts.every(a => a.status === "returned")).toBe(true);
    expect((await readFile(join(cwd, "passes.txt"), "utf8")).trim().split(/\r?\n/).sort()).toEqual(["impl", "lead", "negative", "positive", "tests", "zero"]);
    const panel = (await request(app).get(`/api/tasks/${taskId}/team-outcomes`).expect(200)).body;
    expect(panel.run).toEqual(run);
    const outcomes = panel.outcomes;
    const [, replacement, zero, positive] = run.participants!;
    expect(new Set(run.attempts.filter(a => a.role === "worker").map(a => a.ownerId)).size).toBe(5);
    expect(run.participants).not.toContain(tests);
    expect(panel.availableIds).toContain(tests);
    expect(outcomes).toMatchObject([impl, positive, replacement, zero].map(ownerId => ({
      state: "accepted", ownerId, reviewerId: coordinatorId, revision: ownerId === positive || ownerId === replacement ? 2 : 1,
    })));
    expect(outcomes[1].evidence.ref).toBe("node check.cjs positive");
    expect(ctx.completionReportStore!.listForTask(taskId).map(r => r.playbookLabel)).toEqual(Array(5).fill("Coordination"));
    expect(ctx.taskHistoryStore!.countEntries(taskId)).toBe(6);
    expect(ctx.interruptedRunStore!.list()).toEqual([]);
    expect(ctx.taskHistoryStore!.countEntries(other.id)).toBe(0);
    expect(manager.getSessionRunState(untouched)).toBe("idle");
    const transcript = (await request(app).get(`/api/sessions/${coordinatorId}/messages-fast`).expect(200)).body;
    expect(transcript.messages.filter((m: { role: string; content: string }) => m.role === "assistant" && m.content === result)).toHaveLength(1);
    expect(await readFile(join(cwd, "double.cjs"), "utf8")).toContain("n * 2");
    const wake = manager.getRuntimeWake.bind(manager);
    const deliver = manager.runIdleTeamTurn.bind(manager);
    for (const condition of ["stop", "question"]) {
      let opening = 0, before = 0, sending = false;
      const previous = runs.latest(taskId)!.id;
      const next = () => { const run = runs.latest(taskId)!; return run.id === previous ? "" : run.id; };
      respond(() => opening++ === 0 ? team("start", { goal, owners: [tests] }) : "Ready");
      const turn = vi.spyOn(manager, "runIdleTeamTurn").mockImplementation((sid, ...rest) => {
        sending ||= sid === coordinatorId;
        return deliver(sid, ...rest);
      });
      // The runtime probes again just before it sends; the chat is busy with the team turn by then.
      const probe = vi.spyOn(manager, "getRuntimeWake").mockImplementation(async sid => {
        const result = await wake(sid);
        if (sid === coordinatorId && sending && manager.getSessionRunState(sid) === "busy") {
          sending = false;
          before = f.requests.length;
          if (condition === "stop") runs.stop(taskId, next());
          else ctx.eventBusRegistry.getOrCreateBus(sid).emitUserInputRequested({ requestId: "keep-me", question: "Continue?", allowFreeform: true });
        }
        return result;
      });
      await post(goal);
      // A pending question pauses the run until the user answers or stops it.
      if (condition === "question") {
        await vi.waitFor(() => expect(runs.get(next())?.waiting).toBe(coordinatorId));
        runs.stop(taskId, next());
      }
      await vi.waitFor(() => {
        expect(runs.get(next())?.report?.status).toBe("stopped");
        expect(manager.getSessionRunState(coordinatorId)).toBe("idle");
      });
      probe.mockRestore();
      turn.mockRestore();
      expect(f.requests).toHaveLength(before);
      expect(runs.get(next())?.attempts).toEqual([]);
    }
    expect(ctx.eventBusRegistry.getBus(coordinatorId)?.getPendingInteractionIndex().pendingUserInputs[0]?.requestId).toBe("keep-me");
    expect(ctx.teamOutcomeStore!.view(taskId).outcomes).toEqual(outcomes);
  } finally { await manager.gracefulShutdown(); }
}
