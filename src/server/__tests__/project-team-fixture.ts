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
import { createTeamRunService } from "../team-run-service.js";
import { createTestApp } from "./test-app.js";

type Reply = string | { name: string; args: object };
const KEYS = ["impl", "tests", "zero", "positive"];

// Which message the chat answers: the latest Bridge or user marker in its whole conversation.
function turnOf(prompt: string, markers: string[]) {
  const at = (marker: string) => prompt.lastIndexOf(marker);
  const brief = [...prompt.matchAll(/Team brief "([a-z]+)"/g)].at(-1);
  const top = markers.reduce((best, m) => at(m) > at(best) ? m : best, markers[0]);
  if (brief?.index !== undefined && brief.index > at(top)) {
    return { kind: brief[1], n: prompt.split(`Team brief "${brief[1]}"`).length - 1 };
  }
  return at(top) < 0 ? undefined : { kind: top, n: prompt.split(top).length - 1 };
}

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
  const runs = ctx.teamRuns = createTeamRunService(db, ctx);
  vi.stubEnv("BRIDGE_DEFER_STARTUP_HOLD_MS", "0");
  vi.stubEnv("BRIDGE_MAX_CACHED_SESSIONS", "3");
  const manager = ctx.sessionManager = createSessionManager(ctx, { config: { sessionMcpServers: {} },
    copilotHome: f.home, createBackend: () => backend });
  vi.unstubAllEnvs();
  try {
    await manager.initialize();
    const task = ctx.taskStore.createTask("Double an integer");
    const taskId = task.id;
    await ctx.skillCatalog!.refresh();
    ctx.taskStore.updateTask(taskId, { cwd, playbook: "coordination", doneWhen: "Doubling -7, 0 and 7 checks out together." });
    const chat = async (title: string) => {
      const { sessionId } = await manager.createTaskSession(taskId, task.title, [], "", cwd, undefined, { model: "gpt-5-mini" });
      ctx.taskStore.linkSession(taskId, sessionId);
      ctx.sessionTitles.setTitle(sessionId, title);
      return sessionId;
    };
    const coordinatorId = await chat("Release lead"), tests = await chat("Regression checks");
    const untouched = await chat("Unselected");
    const other = ctx.taskStore.createTask("Other task");
    ctx.taskStore.linkSession(other.id, untouched);
    ctx.teamStore!.setCoordinator(taskId, coordinatorId);
    const goal = "Double integers in double.cjs. Test negative, zero and positive inputs in check.cjs and log passes. No other changes.";
    const plan = "How would you split the work? Plan only.";
    const kickoff = `Start the team now, adding workers as needed. ${goal}`;
    const recheck = "Start a recheck run now.";
    const result = "All four outcomes accepted. The positive check was redone after it tested -7. -7, 0 and 7 doubled to -14, 0 and 14.";
    const post = (prompt: string, clientMessageId = randomUUID()) => request(app).post("/api/chat")
      .set("Sec-Fetch-Site", "same-origin").send({ sessionId: coordinatorId, prompt, clientMessageId, waitForDelivery: true }).expect(202);
    const team = (action: string, fields: object = {}) => ({ name: "task_outcomes", args: { taskId, action, ...fields } });
    const brief = (key: string) => ctx.teamStore!.get(taskId, key);
    const value = (sample: string) => sample === "positive" ? 7 : sample === "zero" ? 0 : -7;
    const report = (key: string, sample = key) => ({ name: "verify_complete", args: {
      summary: `Checked ${value(sample)}`, outcome: { taskId, key }, evidence: [{ kind: "tested",
        claim: `Doubling ${value(sample)} returned ${value(sample) * 2}.`, result: "pass", ref: `node check.cjs ${sample}` }],
    } });
    const command = (sample: string) => ({ name: shell, args: { command: `node check.cjs ${sample}`, description: "Check doubling", mode: "sync" } });
    const file = (name: string, text: string) => ({ name: "create", args: { path: join(cwd, name), file_text: text } });
    const worker: Record<string, Reply[]> = {
      impl1: [file("double.cjs", "module.exports = n => n * 2;\n"), report("impl")],
      tests1: [file("check.cjs", [
        "const check = require('node:assert/strict'), double = require('./double.cjs');",
        "const sample = process.argv[2];",
        "const cases = {positive: [[7,14]], zero: [[0,0]], lead: [[-7,-14],[0,0],[7,14]]};",
        "for (const [input, expected] of cases[sample] ?? [[-7,-14]]) check.equal(double(input), expected);",
        "require('node:fs').appendFileSync('passes.txt', sample+'\\n');",
      ].join("\n"))],
      tests2: [command("tests"), report("tests")],
      zero1: [team("block", { key: "zero", question: "Which script checks zero? Default: check.cjs." })],
      zero2: [command("zero"), report("zero")],
      positive1: [command("negative"), report("positive", "negative")],
      positive2: [command("positive"), report("positive")],
    };
    // The coordinator acts on what has come back, however the returns were batched.
    const review = (): Reply[] => {
      const out: Reply[] = [];
      const accepted = new Set(KEYS.filter(k => brief(k)?.state === "accepted"));
      const accept = (key: string) => { accepted.add(key); out.push(team("list", { key }), team("accept", { key })); };
      const ready = ["returned", "submitted", "accepted"].includes(brief("tests")?.state ?? "");
      if (brief("impl")?.state === "submitted") accept("impl");
      if (brief("tests")?.state === "returned") out.push(team("assign", { key: "tests", next: "Keep check.cjs. Run it and submit." }));
      if (brief("tests")?.state === "submitted") accept("tests");
      if (ready && !brief("zero")) out.push(team("assign", { key: "zero", title: "Check zero", next: "Check 0." }));
      if (ready && !brief("positive")) {
        out.push(team("assign", { key: "positive", ownerId: brief("impl")!.ownerId, title: "Check positive input", next: "Check +7." }));
      }
      if (brief("zero")?.state === "blocked") out.push(team("assign", { key: "zero", next: "Use node check.cjs zero." }));
      if (brief("zero")?.state === "submitted") accept("zero");
      const positive = brief("positive");
      if (positive?.state === "submitted") {
        if (ctx.completionReportStore!.get(positive.reportId!)?.evidence[0].ref?.endsWith("positive")) accept("positive");
        else out.push(team("assign", { key: "positive", next: "That report tested -7. Check +7, not -7." }));
      }
      if (accepted.size === KEYS.length && runs.latest(taskId)?.goal === goal) out.push(command("lead"), team("conclude", { coverage: "complete", summary: result }));
      return out;
    };
    const steps = new Map<string, number>();
    const scripts = new Map<string, (Reply | (() => Reply))[]>();
    respond(prompt => {
      const turn = turnOf(prompt, [plan, kickoff, recheck, "Team review for task", "Team check-in for task"]);
      if (!turn) return "Ready";
      const id = `${turn.kind}${turn.n}`;
      const step = steps.get(id) ?? 0;
      steps.set(id, step + 1);
      if (!scripts.has(id)) {
        // The recruited chat exists only once start has returned.
        scripts.set(id, turn.kind === kickoff ? [team("list"), team("start", { goal, newChats: 1 }),
          team("assign", { key: "impl", title: "Implement double", next: "x".repeat(2001) }),
          () => team("assign", { key: "impl", ownerId: runs.latest(taskId)!.recruited![0], title: "Implement double", next: "Create it." }),
          team("assign", { key: "tests", ownerId: tests, title: "Test negative input", next: "Write the check." })]
          : turn.kind === recheck ? [team("start", { goal: "Recheck zero." })]
            : turn.kind.startsWith("Team") ? review() : worker[id] ?? []);
      }
      const next = scripts.get(id)![step];
      if (next) return typeof next === "function" ? next() : next;
      return turn.kind === plan ? "One worker can implement doubling while another writes the check. No work started."
        : turn.kind.startsWith("Team") && runs.latest(taskId)?.report?.status === "complete" ? result : "Done for now.";
    });
    const ended = () => new Promise<void>(resolve => {
      const unsubscribe = ctx.globalBus.subscribe(event => {
        if (event.taskId === taskId && runs.latest(taskId)?.report) { unsubscribe(); resolve(); }
      });
    });
    await post(plan);
    await vi.waitFor(() => expect(manager.getSessionRunState(coordinatorId)).toBe("idle"));
    expect(runs.latest(taskId)).toBeUndefined();
    const done = ended();
    const messageId = randomUUID();
    await Promise.all([post(kickoff, messageId), post(kickoff, messageId)]);
    await done;
    const run = runs.latest(taskId)!;
    expect(run.report, JSON.stringify(ctx.teamStore!.list(taskId))).toMatchObject({ status: "complete", summary: result });
    expect(run.goal).toBe(goal);
    const toolResults = f.requests.flatMap(r => Array.isArray(r.messages) ? r.messages.filter(m => m.role === "tool") : []);
    expect(toolResults.some(m => /next.*2000.*2001.*don't move it into a file/.test(JSON.stringify(m.content)))).toBe(true);
    const briefs = ctx.teamStore!.list(taskId);
    expect(briefs.map(b => [b.key, b.state])).toEqual([["impl", "accepted"], ["positive", "accepted"], ["tests", "accepted"], ["zero", "accepted"]]);
    const [implOwner, zeroOwner] = [brief("impl")!.ownerId, brief("zero")!.ownerId];
    expect(brief("positive")!.ownerId).toBe(implOwner);
    expect(run.recruited).toEqual([implOwner, zeroOwner]);
    expect(new Set([implOwner, zeroOwner, tests, coordinatorId]).size).toBe(4);
    await vi.waitFor(() => expect(ctx.sessionMetaStore.isArchived(zeroOwner)).toBe(true));
    expect(ctx.sessionMetaStore.isArchived(tests)).toBe(false);
    expect((await readFile(join(cwd, "passes.txt"), "utf8")).trim().split(/\r?\n/).sort()).toEqual(["lead", "negative", "positive", "tests", "zero"]);
    expect(await readFile(join(cwd, "double.cjs"), "utf8")).toContain("n * 2");
    expect(ctx.completionReportStore!.listForTask(taskId).map(r => r.playbookLabel)).toEqual(Array(5).fill("Coordination"));
    expect(ctx.taskHistoryStore!.listEntries(taskId).map(e => e.text)).toContain(`Team run complete. 4/4 briefs accepted. ${result}`);
    expect(ctx.taskHistoryStore!.countEntries(other.id)).toBe(0);
    expect(manager.getSessionRunState(untouched)).toBe("idle");
    await vi.waitFor(() => expect(ctx.interruptedRunStore!.list()).toEqual([]));
    for (const sid of [tests, implOwner, zeroOwner]) {
      await vi.waitFor(() => expect(manager.getSessionRunState(sid)).toBe("idle"));
      const { messages } = (await request(app).get(`/api/sessions/${sid}/messages-fast`).expect(200)).body;
      const reply = messages.findLast((m: { role: string }) => m.role === "assistant");
      expect(reply?.timestamp).toBeTruthy();
      await vi.waitFor(() => expect(ctx.readStateStore.isUnread(sid, reply.timestamp)).toBe(false));
    }
    const panel = (await request(app).get(`/api/tasks/${taskId}/team`).expect(200)).body;
    expect(panel.run).toEqual(run);
    expect(panel.briefs.find((b: { key: string }) => b.key === "positive").claim).toBe("Checked 7");
    await vi.waitFor(async () => {
      const transcript = (await request(app).get(`/api/sessions/${coordinatorId}/messages-fast`).expect(200)).body;
      expect(transcript.messages.filter((m: { role: string; content: string }) => m.role === "assistant" && m.content === result)).toHaveLength(1);
    });
    await vi.waitFor(() => expect(manager.getSessionRunState(coordinatorId)).toBe("idle"));
    // A stop from anyone but the user (Helm, voice, triggers) leaves the run to the coordinator.
    await post(recheck);
    await vi.waitFor(() => expect(runs.latest(taskId)?.goal).toBe("Recheck zero."));
    await manager.abortSession(coordinatorId);
    await vi.waitFor(() => expect(runs.latest(taskId)?.waiting).toBe(coordinatorId));
    expect(runs.latest(taskId)?.report).toBeUndefined();
    await request(app).post(`/api/sessions/${coordinatorId}/abort`).set("Sec-Fetch-Site", "same-origin");
    expect(runs.latest(taskId)?.report?.status).toBe("stopped");
    expect(ctx.teamStore!.list(taskId)).toEqual(briefs);
  } finally {
    runs.shutdown();
    await manager.gracefulShutdown();
  }
}
