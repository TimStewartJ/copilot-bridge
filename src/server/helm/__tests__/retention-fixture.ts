import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMockSessionManager, makeTestDir } from "../../__tests__/helpers.js";
import type { DatabaseSync } from "../../db.js";
import { createDeferredPromptStore } from "../../deferred-prompt-store.js";
import { createSessionMetaStore } from "../../session-meta-store.js";
import { createTriggerStore } from "../../triggers/store.js";

export function retentionFixture(db: DatabaseSync, copilotHome = makeTestDir("helm-history")) {
  const folder = (sessionId: string) => join(copilotHome, "session-state", sessionId);
  function persist(sessionId: string, type = "assistant.message") {
    const dir = folder(sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "workspace.yaml"), `id: ${sessionId}\n`);
    writeFileSync(join(dir, "events.jsonl"), JSON.stringify({ type, data: { content: "Route options" } }));
  }
  return {
    persist, copilotHome,
    voiceJobManager: { hasOpenJobForSession: (_sessionId: string) => false },
    sessionManager: {
      ...createMockSessionManager(),
      readSessionsFromDisk: async (ids: readonly string[]) => ids
        .filter((id) => existsSync(join(folder(id), "workspace.yaml")))
        .map((sessionId) => ({ sessionId })),
    },
    sessionMetaStore: createSessionMetaStore(db),
    triggerStore: createTriggerStore(db),
    deferredPromptStore: createDeferredPromptStore(db),
  };
}
