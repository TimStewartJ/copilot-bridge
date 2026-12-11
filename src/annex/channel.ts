import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { isRecord } from "../shared/is-record.js";
import { isWireId } from "../shared/annex.js";
import type { AgentSession } from "../server/agent-backend/types.js";

export const sessionMethods = ["abort", "send", "setModel", "setReasoningEffort", "release",
  "respondToUserInput", "tryRespondToElicitation", "requestElicitation", "setSendMode", "getSendMode",
  "invokeSlashCommand", "listSlashCommands", "getCurrentModel", "getUsageMetrics", "getActivity",
  "getContextInfo", "compactHistory", "listMcpServers", "initializeTools", "getCurrentToolMetadata",
  "startMcpOauthLogin", "getName", "setName", "listTasks", "cancelTask", "removeTask"] as const satisfies readonly (keyof AgentSession)[];
export type Method = typeof sessionMethods[number];
export const MAX_FRAME = 32 * 1024 * 1024;
type Dispatch = (method: string, data: Record<string, unknown>) => Promise<unknown>;

// Requests belong to this socket only. A missed acknowledgement never triggers a resend.
export function createChannel(socket: WebSocket, dispatch: Dispatch) {
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  let live = true;
  socket.on("pong", () => { live = true; });
  const heartbeat = setInterval(() => {
    if (!live) return socket.terminate();
    live = false;
    if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, 15_000);
  const closed = new Promise<void>(resolve => socket.once("close", () => {
    clearInterval(heartbeat);
    for (const p of pending.values()) p.reject(new Error("Worker disconnected. Outcome unknown; inspect history before retrying."));
    pending.clear();
    resolve();
  }));
  function send(packet: object) {
    const frame = JSON.stringify(packet);
    if (socket.readyState !== WebSocket.OPEN) throw new Error("Annex connection closed.");
    if (Buffer.byteLength(frame) > MAX_FRAME || socket.bufferedAmount > MAX_FRAME * 2) throw new Error("Annex transfer too large.");
    socket.send(frame);
  }
  function fail(error: unknown) {
    console.warn("[annex] Channel closed:", error instanceof Error ? error.message : "protocol failure");
    socket.terminate();
  }
  socket.on("error", fail);
  socket.on("message", raw => {
    try {
      const packet: unknown = JSON.parse(raw.toString());
      if (!isRecord(packet)) throw new Error("Invalid Annex frame.");
      const { id, method, data, result, error } = packet;
      if (typeof method === "string" && isRecord(data) && (id === undefined || isWireId(id))) {
        void dispatch(method, data).then(value => {
          if (id) send({ id, result: value });
        }, reason => {
          if (!id) throw reason;
          send({ id, error: reason instanceof Error ? reason.message : String(reason) });
        }).catch(fail);
      } else if (isWireId(id) && method === undefined) {
        const waiter = pending.get(id);
        pending.delete(id);
        if (typeof error === "string") waiter?.reject(new Error(error));
        else waiter?.resolve(result);
      } else throw new Error("Invalid Annex message.");
    } catch (error) { fail(error); }
  });
  return {
    closed, terminate: () => socket.terminate(),
    online: () => socket.readyState === WebSocket.OPEN,
    notify(method: string, data: object) { try { send({ method, data }); } catch (error) { fail(error); } },
    async call<T = unknown>(method: string, data: object, timeout = 120_000): Promise<T> {
      const id = randomUUID();
      const timer = timeout ? setTimeout(() => fail(new Error(`No acknowledgement for ${method}.`)), timeout) : undefined;
      try {
        return await new Promise<unknown>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          send({ id, method, data });
        }) as T;
      } finally { pending.delete(id); clearTimeout(timer); }
    },
  };
}
export type Channel = ReturnType<typeof createChannel>;
