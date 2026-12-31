import { randomUUID } from "node:crypto";
import type { PeerDelivery } from "../shared/coordination.js";
import { directPeerId } from "./peer-message.js";
import { CHAT_MESSAGE_DELIVERY_ID_PREFIX, type DeferredPromptStore } from "./deferred-prompt-store.js";
import type { UnsentMessageStore } from "./unsent-message-store.js";

/** Queues a message the session can't take now as a durable delivery, sent once it's free. */
export function queueChatMessageDelivery(
  store: Pick<DeferredPromptStore, "get" | "enqueueDelivery">,
  sessionId: string,
  prompt: string,
  clientMessageId?: string,
  peer?: PeerDelivery,
): string {
  const id = peer ? directPeerId(peer.deliveryId) : `${CHAT_MESSAGE_DELIVERY_ID_PREFIX}${clientMessageId ?? randomUUID()}`;
  // A client retrying the same message finds the row it already queued.
  if (!store.get(id)) store.enqueueDelivery({ id, sessionId, sourceId: id, prompt, peer });
  return id;
}

/** Takes a queued message back before its turn starts; false once it is on its way or gone. */
export function withdrawQueuedChatMessage(
  store: Pick<DeferredPromptStore, "get" | "withdrawPending">,
  messages: Pick<UnsentMessageStore, "discardQueued">,
  sessionId: string,
  clientMessageId: string,
): boolean {
  const id = `${CHAT_MESSAGE_DELIVERY_ID_PREFIX}${clientMessageId}`;
  if (store.get(id)?.sessionId !== sessionId || !store.withdrawPending(id)) return false;
  messages.discardQueued(sessionId, clientMessageId);
  return true;
}

export function isChatMessageDeliveryId(id: string): boolean {
  return id.startsWith(CHAT_MESSAGE_DELIVERY_ID_PREFIX);
}

/** The id the sending page gave the message, so the page recognizes it once its turn starts. */
export function chatMessageDeliveryClientId(id: string): string | undefined {
  return isChatMessageDeliveryId(id) ? id.slice(CHAT_MESSAGE_DELIVERY_ID_PREFIX.length) : undefined;
}
