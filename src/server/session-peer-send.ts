import { isAnnexSession, isWireId } from "../shared/annex.js";
import { isRecord } from "../shared/is-record.js";
import type { AppContext } from "./app-context.js";
import { isScratchSessionId } from "./scratch-sessions.js";
import { isUnlistedSessionId } from "./unlisted-sessions.js";
import { PeerRejectedError } from "./agent-backend/types.js";
import { sendChatMessage } from "./chat-message-delivery.js";
import { isCanonicalSessionId } from "./outbound-attachments.js";
import { directPeerId, encodePeerMessage, parsePeerDelivery, peerDelivery } from "./peer-message.js";
import type { ArmResult } from "./session-watch-service.js";
import { parseSlashCommandPrompt } from "./slash-command.js";

export const SESSION_SEND_KINDS = ["request", "update", "result"] as const;
export type SessionSendArgs = {
  sessionId: string;
  message: string;
  kind?: typeof SESSION_SEND_KINDS[number];
  watch?: boolean;
};

type PeerCaller = { sessionId: string; deliveryId?: string } & (
  | { via: "api"; agentId?: never; signal?: never }
  | { via: "tool"; agentId?: string; signal?: AbortSignal }
);

export class PeerSendError extends Error {
  constructor(readonly code: "invalid" | "missing" | "conflict" | "unconfirmed", message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export function watchFields(arm: ArmResult | undefined) {
  if (!arm) return { watching: false };
  if (!arm.ok) return { watching: false, watchRefused: arm.message };
  return { watching: true, watchId: arm.watch.id };
}

/** A chat's title as the user sees it, or undefined when it cannot be read. */
export async function chatTitle(ctx: AppContext, sessionId: string): Promise<string | undefined> {
  const override = ctx.sessionTitles?.getTitle(sessionId);
  if (override) return override;
  try {
    const [session] = await ctx.sessionManager.readSessionsFromDisk([sessionId], { includeArchived: true });
    return typeof session?.summary === "string" && session.summary.trim() ? session.summary.trim() : undefined;
  } catch {
    return undefined;
  }
}

const API_FIELDS = new Set(["senderSessionId", "message", "kind", "watch", "requestId"]);

/** Trusted API clients select an existing sender; only native tools know the invoking agent. */
export function createApiPeerSender(ctx: AppContext) {
  const pending = new Map<string, { args: SessionSendArgs; outcome: ReturnType<typeof sendSessionPeer> }>();
  return async (sessionId: string, body: unknown) => {
    if (!isRecord(body) || Object.keys(body).some(key => !API_FIELDS.has(key))) {
      throw new PeerSendError("invalid", "Expected only senderSessionId, message, kind, watch and requestId.");
    }
    const { senderSessionId, message, watch, requestId } = body;
    if (!isWireId(sessionId) || !isWireId(senderSessionId) || sessionId === senderSessionId) {
      throw new PeerSendError("invalid", "Use two distinct, exact chat IDs for the target and senderSessionId.");
    }
    if (typeof message !== "string") throw new PeerSendError("invalid", "message must be a string");
    const kind = body.kind === undefined ? "request" : SESSION_SEND_KINDS.find(value => value === body.kind);
    if (!kind) throw new PeerSendError("invalid", "kind must be request, update or result");
    if (watch !== undefined && typeof watch !== "boolean") throw new PeerSendError("invalid", "watch must be a boolean");
    if (requestId !== undefined && (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId))) {
      throw new PeerSendError("invalid", "Use 1 to 128 letters, digits, underscores or hyphens for requestId.");
    }
    const args = { sessionId, message: message.trim(), kind, watch };
    const send = (deliveryId?: string) => sendSessionPeer(ctx, { via: "api", sessionId: senderSessionId, deliveryId }, args);
    if (!requestId) return send();
    const key = `api-peer:${senderSessionId}:${requestId}`;
    const first = pending.get(key);
    if (first) {
      if (first.args.sessionId !== sessionId || first.args.message !== args.message
        || first.args.kind !== kind || first.args.watch !== watch) {
        throw new PeerSendError("conflict", "requestId already belongs to a different send.");
      }
      return first.outcome;
    }
    // The outbox stores target, text and kind; encode the requested watch policy in its key.
    const deliveryId = `${key}:${watch ?? "auto"}`;
    for (const policy of [true, false, "auto"]) {
      const other = `${key}:${policy}`;
      if (other !== deliveryId && ctx.deferredPromptStore?.get(directPeerId(other))) {
        throw new PeerSendError("conflict", "requestId was already used with a different watch option.");
      }
    }
    const outcome = send(deliveryId);
    pending.set(key, { args, outcome });
    try { return await outcome; }
    finally { pending.delete(key); }
  };
}

export async function sendSessionPeer(ctx: AppContext, caller: PeerCaller, args: SessionSendArgs) {
  const sessionId = args.sessionId.trim();
  const message = args.message.trim();
  const kind = args.kind ?? "request";
  if (!isCanonicalSessionId(sessionId)) throw new PeerSendError("invalid", "sessionId must be an exact, canonical Bridge chat ID");
  if (sessionId === caller.sessionId) throw new PeerSendError("invalid", "A peer message must target another chat.");
  if (!message) throw new PeerSendError("invalid", "message is required");
  if (parseSlashCommandPrompt(message)) throw new PeerSendError("invalid", "Agents cannot send slash commands to another chat.");
  caller.signal?.throwIfAborted();
  const manager = ctx.sessionManager;
  const watches = ctx.sessionWatches;
  const previous = caller.deliveryId && ctx.deferredPromptStore?.get(directPeerId(caller.deliveryId));
  if (previous && caller.deliveryId) {
    const peerId = caller.deliveryId;
    const saved = previous.peerJson && parsePeerDelivery(JSON.parse(previous.peerJson));
    if (previous.sessionId !== sessionId || previous.prompt !== message || (saved && saved.kind !== kind)) {
      throw new PeerSendError("conflict", "This message delivery ID already belongs to a different target or message");
    }
    if (previous.status === "failed" || previous.status === "cancelled") {
      throw new PeerSendError("conflict", `The previous queued message is ${previous.status}: ${previous.lastError ?? "not delivered"}`);
    }
    return { sessionId, peerId, deliveryId: previous.id,
      delivery: previous.status === "completed" ? "accepted" as const
        : previous.peerRuntime ? "confirming" as const : "queued" as const,
      watching: !!watches?.isWatching(caller.sessionId, sessionId, peerId) };
  }
  if (caller.via === "api") {
    for (const id of [caller.sessionId, sessionId]) {
      if (isAnnexSession(id) || (isUnlistedSessionId(id) && !isScratchSessionId(id))
        || ctx.helmStore?.isHelmSession(id) || ctx.helmThinkerStore?.isRunSession(id)) {
        throw new PeerSendError("invalid", "Use ordinary local chats or API scratch chats for peer messages.");
      }
    }
    if (await manager.getSessionCreationState(caller.sessionId) === "absent") {
      throw new PeerSendError("missing", `Sender chat ${caller.sessionId} was not found`);
    }
  }
  if (await manager.getSessionCreationState(sessionId) === "absent") {
    throw new PeerSendError("missing", `Chat ${sessionId} was not found`);
  }
  caller.signal?.throwIfAborted();
  const senderName = await chatTitle(ctx, caller.sessionId);
  caller.signal?.throwIfAborted();
  if (caller.via === "api" && manager.isTeamReserved?.(caller.sessionId)) {
    throw new PeerRejectedError("Not sent: the sender is reserved for a team run.");
  }
  const peer = peerDelivery({ kind: "agent", sessionId: caller.sessionId, agentId: caller.agentId,
    name: senderName }, kind, caller.deliveryId);
  const peerId = peer.deliveryId;
  try {
    encodePeerMessage(peer, message);
  } catch (error) {
    throw new PeerSendError("invalid", error instanceof Error ? error.message : String(error));
  }
  const waiting = manager.getPendingUserInputCount(sessionId) > 0;
  const arm = watches && (args.watch ?? (kind === "request" && watches.hasDelegated(caller.sessionId, sessionId)))
    ? watches.arm(caller.sessionId, sessionId, "session_send", { peerId }) : undefined;
  try {
    const result = await sendChatMessage(ctx, sessionId, message, {
      peer, waitForDelivery: true, queue: "before_send", signal: caller.signal,
    });
    if (arm) watches?.finishPeer(arm, true);
    const stillWaiting = result.delivery === "steered" && manager.getPendingUserInputCount(sessionId) > 0;
    return {
      sessionId, peerId, ...result, ...watchFields(arm),
      ...(stillWaiting ? { delivery: "queued_behind_question" as const } : {}),
      ...(waiting && !stillWaiting && result.delivery === "steered" ? { setAsideQuestion: true } : {}),
    };
  } catch (error) {
    if (arm) watches?.finishPeer(arm, false);
    if (error instanceof PeerRejectedError) throw error;
    throw new PeerSendError("unconfirmed", error instanceof Error ? error.message : String(error), { cause: error });
  }
}
