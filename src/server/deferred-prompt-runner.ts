// Outbox runner: delivers messages queued for a chat, one at a time per chat.

import type { DeferredPrompt, DeferredPromptStore } from "./deferred-prompt-store.js";
import type { SessionManager } from "./session-manager.js";
import type { GlobalBus } from "./global-bus.js";
import type { ContextHygieneController } from "./context-hygiene.js";
import { createDeferDeliveryGuard, type DeferDeliveryGuard } from "./defer-delivery-guard.js";
import {
  computeRetryBackoffMs,
  createChatWorkRunner,
  LEASE_MS,
  MAX_ATTEMPTS,
  type ChatWorkOptions,
} from "./chat-work-runner.js";
import { chatMessageDeliveryClientId, isChatMessageDeliveryId } from "./chat-message-outbox.js";
import { LEGACY_DEFER_RESULT_PROMPT_PREFIX, parseTriggerMessagePrompt, triggerIdFromDeliverySource } from "./triggers/messages.js";
import { parsePeerDelivery } from "./peer-message.js";

function queuedPeer(item: DeferredPrompt) {
  if (item.peerJson === undefined) return undefined;
  try { return parsePeerDelivery(JSON.parse(item.peerJson)); } catch { return undefined; }
}

/** Optional services for automated wake delivery. */
export interface DeferredPromptRunnerOptions extends ChatWorkOptions {
  contextHygiene?: Pick<ContextHygieneController, "maybeCompactBeforeColdWake">;
}

/** Deliver due outbox messages one at a time per chat. */
export function createDeferredPromptRunner(
  store: DeferredPromptStore,
  sessionManager: SessionManager,
  globalBus: GlobalBus,
  deliveryGuard: DeferDeliveryGuard = createDeferDeliveryGuard(),
  options: DeferredPromptRunnerOptions = {},
) {
  // Archive withdraws trigger mail in the store. Peer and user mail can still reach the chat.
  const isDelivery = (item: DeferredPrompt) => item.purpose === "delivery";

  return createChatWorkRunner<DeferredPrompt>({
    sessionManager,
    globalBus,
    deliveryGuard,
    labels: { tag: "outbox-runner", noun: "message", kind: "outbox" },
    ...options,
    createWork: (ctx) => {
      /** The attempt budget is used up: stop. */
      function giveUp(item: DeferredPrompt, error: string, claimToken?: string): boolean {
        const failed = store.fail(item.id, error, { claimToken });
        console.error(`[outbox-runner] Message ${item.id} failed after ${item.attempts} attempt(s): ${error}`);
        if (failed) ctx.recordSessionAttention(item.sessionId);
        return failed;
      }

      return {
        listDue: () => store.listDue().map((item) => ({
          id: item.id,
          sessionId: item.sessionId,
          wakeAt: item.runAt,
        })),
        getNextWakeAt: () => store.getNextWakeAt(),
        reclaimExpired: (now) => store.reclaimExpiredRunning(now),

        load: (id) => {
          const item = store.get(id);
          return item?.status === "pending" ? item : undefined;
        },
        usesWorker: () => false,
        reachesArchived: isDelivery,
        orphaned: (item) => {
          if (isDelivery(item)) return store.fail(item.id, "Parent session no longer exists.");
          const cancelled = store.cancelForSession(item.sessionId);
          console.warn(`[outbox-runner] Session ${item.sessionId} no longer exists; cancelling ${cancelled} message(s)`);
          return cancelled > 0;
        },
        preflight: async (item) => {
          const peer = queuedPeer(item);
          if (!peer && (item.peerJson !== undefined || item.id.startsWith("peer:") || item.id.startsWith("chat-message:session-send:"))) {
            return giveUp(item, "The sender could not be verified. Send this again from the source chat.");
          }
          if (peer && (item.peerRuntime || item.attempts > 0)) {
            const busy = sessionManager.isSessionBusy(item.sessionId);
            if (busy && !sessionManager.getPendingUserInputCount(item.sessionId)) return false;
            // A runtime that exits during the disk read may write its last receipt after it.
            const ownerLive = item.peerRuntime && sessionManager.ownsPeerRuntime(item.peerRuntime);
            if (await sessionManager.hasPersistedPeerMessage(item.sessionId, peer)) {
              return store.complete(item.id);
            }
            // A live runtime can still drain an accepted steer, even after an RPC timeout.
            if (ownerLive) {
              if (!busy && Date.now() - Date.parse(item.updatedAt) >= LEASE_MS && !item.lastError) {
                store.noteWait(item.id, "Receipt unconfirmed. Check the target chat before retrying.");
                ctx.recordSessionAttention(item.sessionId);
              }
              return "waiting";
            }
          }
          if (
            !peer && isDelivery(item)
            // An untried message is not on disk yet; a short one ("yes") could match an older copy.
            && !(isChatMessageDeliveryId(item.id) && item.attempts === 0)
            && await sessionManager.hasPersistedUserMessage?.(item.sessionId, item.prompt)
          ) {
            return store.complete(item.id);
          }
          if (item.attempts >= MAX_ATTEMPTS) {
            return giveUp(item, item.lastError ?? `Exceeded max attempts (${MAX_ATTEMPTS})`);
          }
          return undefined;
        },
        noteWait: (item, reason) => store.noteWait(item.id, reason),
        // A trigger's own message is not left waiting behind a question.
        steersPastQuestions: (item) => isDelivery(item) && (item.peerJson !== undefined
          ? item.id.startsWith("peer:")
          : !isChatMessageDeliveryId(item.id) && parseTriggerMessagePrompt(item.prompt) !== undefined),
        claim: (id) => {
          const claimed = store.claimDue(id, LEASE_MS);
          return claimed && { item: claimed.prompt, claimToken: claimed.claimToken };
        },
        renew: (id, claimToken) => store.renewClaim(id, claimToken, LEASE_MS),
        release: (id, claimToken, reason) => store.release(id, claimToken, { error: reason }),

        run: async (item, claimToken) => {
          const peer = queuedPeer(item);
          if (peer) {
            const peerClaim = { id: item.id, token: claimToken };
            try {
              if (options.contextHygiene && !sessionManager.isSessionBusy(item.sessionId)) {
                await options.contextHygiene.maybeCompactBeforeColdWake(item.sessionId, "peer");
                if (store.get(item.id)?.claimToken !== claimToken) return;
              }
              if (sessionManager.isSessionBusy(item.sessionId)) {
                await sessionManager.steerSession(item.sessionId, item.prompt, undefined, undefined, { peer, peerClaim, sender: peer.sender });
              } else {
                await sessionManager.startWorkAndWaitForDelivery(item.sessionId, item.prompt, undefined, {
                  completionAttention: true, origin: "defer", peer, peerClaim,
                });
              }
            } catch (error) {
              const current = store.get(item.id);
              if (current?.status === "failed") ctx.recordSessionAttention(item.sessionId);
              if (current?.status !== "running") return;
              if (!current.peerRuntime || current.peerRuntime === item.peerRuntime) throw error;
              console.warn(`[outbox-runner] Peer admission unconfirmed (${item.id}):`, error);
            }
            // Only preflight, after checking the recipient's saved ID, can retire this claim.
            store.release(item.id, claimToken, { retryAt: new Date().toISOString() });
            return;
          }
          const triggerId = triggerIdFromDeliverySource(item.sourceId);
          const automation = item.purpose === "defer" || !!triggerId
            || (!item.sourceId && item.prompt.startsWith(LEGACY_DEFER_RESULT_PROMPT_PREFIX));
          const generation = automation ? store.chatGeneration(item.sessionId) : undefined;
          if (automation && (generation === null || store.get(item.id)?.claimToken !== claimToken)) return;
          const clientMessageId = chatMessageDeliveryClientId(item.id);
          const trigger = clientMessageId ? undefined : parseTriggerMessagePrompt(item.prompt);
          if (
            trigger
            && sessionManager.isSessionBusy(item.sessionId)
            && sessionManager.getPendingUserInputCount(item.sessionId) > 0
          ) {
            await sessionManager.steerSession(item.sessionId, item.prompt, undefined, undefined, {
              sender: { kind: "trigger", ...(trigger.name ? { name: trigger.name } : {}) },
            });
            store.complete(item.id, { claimToken });
            return;
          }
          if (options.contextHygiene && !clientMessageId && !sessionManager.isSessionBusy(item.sessionId)) {
            await options.contextHygiene.maybeCompactBeforeColdWake(item.sessionId, triggerId || trigger ? "trigger" : "deferred_prompt");
            if (store.get(item.id)?.claimToken !== claimToken) return;
          }
          await sessionManager.startWorkAndWaitForDelivery(item.sessionId, item.prompt, undefined, {
            completionAttention: true,
            origin: "defer",
            // A cold resume can span both retirement and reopening.
            ...(automation ? { canDeliver: () => store.chatGeneration(item.sessionId) === generation } : {}),
            ...(clientMessageId ? { clientMessageId } : { promptSource: "automation-defer" }),
          });
          // False means it was cancelled or reactivated meanwhile; that state wins.
          store.complete(item.id, { claimToken });
        },
        failed: (item, claimToken, error) => {
          if (store.get(item.id)?.claimToken !== claimToken) return;
          if (item.attempts >= MAX_ATTEMPTS) {
            giveUp(item, error, claimToken);
            return;
          }
          // The claim already counted this try.
          const retryAt = new Date(Date.now() + computeRetryBackoffMs(item.attempts)).toISOString();
          console.warn(
            `[outbox-runner] Retrying message ${item.id} after attempt ${item.attempts}/${MAX_ATTEMPTS}: ${error}`,
          );
          if (!store.release(item.id, claimToken, { error, retryAt })) {
            console.error(`[outbox-runner] Failed to re-queue message ${item.id}`);
          }
        },
      };
    },
  });
}

export type DeferredPromptRunner = ReturnType<typeof createDeferredPromptRunner>;
