import type { DatabaseSync } from "./db.js";
import type { McpServerConfig } from "./mcp-config.js";
import { createMcpServerStore } from "./mcp-server-store.js";
import { normalizeTagNameKey } from "./tag-name.js";
import { runTransaction } from "./db-transaction.js";
import type { RecordTaskEdit, TaskEditActor } from "./task-edit-telemetry.js";

// ── Types ─────────────────────────────────────────────────────────

export const TAG_COLORS = [
  "blue", "purple", "amber", "rose", "cyan", "orange", "slate", "emerald", "indigo", "pink",
] as const;

export type TagColor = (typeof TAG_COLORS)[number];

export class InvalidTagColorError extends Error {
  constructor(readonly color: string) {
    super(`Invalid tag color "${color}". Expected one of: ${TAG_COLORS.join(", ")}`);
    this.name = "InvalidTagColorError";
  }
}


export interface Tag {
  id: string;
  name: string;
  color: TagColor;
  instructions: string;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface TagMcpServer {
  /** Registry server id. `id` is included for client selection UIs. */
  id: string;
  serverId: string;
  serverName: string;
  config: McpServerConfig;
}

export interface ResolvedTagConfig {
  tags: Tag[];
  mergedInstructions: string;
  mcpServerIds: string[];
}

// ── Factory ───────────────────────────────────────────────────────

type TagRow = {
  id: string;
  name: string;
  color: string;
  instructions: string;
  order: number;
  createdAt: string;
  updatedAt: string;
};

export function createTagStore(db: DatabaseSync, recordEdit?: RecordTaskEdit) {
  const mcpServerStore = createMcpServerStore(db);

  function hydrate(row: TagRow): Tag {
    return {
      id: row.id,
      name: row.name,
      color: row.color as TagColor,
      instructions: row.instructions,
      order: row.order,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function nextColor(): TagColor {
    const used = new Set(
      (db.prepare("SELECT color FROM tags").all() as Array<{ color: string }>).map((r) => r.color),
    );
    return TAG_COLORS.find((c) => !used.has(c)) ?? TAG_COLORS[0];
  }

  // ── CRUD ──────────────────────────────────────────────────────────

  function listTags(): Tag[] {
    return (db.prepare('SELECT * FROM tags ORDER BY "order"').all() as TagRow[]).map(hydrate);
  }

  function getTag(id: string): Tag | undefined {
    const row = db.prepare("SELECT * FROM tags WHERE id = ?").get(id) as TagRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  function getTagByName(name: string): Tag | undefined {
    const row = db.prepare("SELECT * FROM tags WHERE nameKey = ?").get(normalizeTagNameKey(name)) as TagRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  function createTag(name: string, color?: TagColor): Tag {
    if (getTagByName(name)) throw new Error(`Tag "${name}" already exists`);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const count = (db.prepare("SELECT COUNT(*) as cnt FROM tags").get() as { cnt: number }).cnt;
    const resolvedColor = color && TAG_COLORS.includes(color) ? color : nextColor();
    const nameKey = normalizeTagNameKey(name);

    db.prepare(`
      INSERT INTO tags (id, name, nameKey, color, instructions, "order", createdAt, updatedAt)
      VALUES (?, ?, ?, ?, '', ?, ?, ?)
    `).run(id, name, nameKey, resolvedColor, count, now, now);

    return getTag(id)!;
  }

  function updateTag(
    id: string,
    updates: Partial<Pick<Tag, "name" | "color" | "instructions">>,
  ): Tag {
    const row = db.prepare("SELECT * FROM tags WHERE id = ?").get(id);
    if (!row) throw new Error(`Tag ${id} not found`);

    const fields: string[] = ["updatedAt = ?"];
    const values: string[] = [new Date().toISOString()];

    if (updates.name !== undefined) {
      const existing = getTagByName(updates.name);
      if (existing && existing.id !== id) throw new Error(`Tag "${updates.name}" already exists`);
      fields.push("name = ?", "nameKey = ?");
      values.push(updates.name, normalizeTagNameKey(updates.name));
    }
    if (updates.color !== undefined) {
      // Throw rather than drop it, or callers report success for a change never saved.
      if (!TAG_COLORS.includes(updates.color)) {
        throw new InvalidTagColorError(updates.color);
      }
      fields.push("color = ?"); values.push(updates.color);
    }
    if (updates.instructions !== undefined) { fields.push("instructions = ?"); values.push(updates.instructions); }

    values.push(id);
    db.prepare(`UPDATE tags SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    return getTag(id)!;
  }

  /** Returns true when a tag row was actually removed. */
  function deleteTag(id: string): boolean {
    return runTransaction(db, () => {
      const result = db.prepare("DELETE FROM tags WHERE id = ?").run(id) as { changes?: number };
      if ((result.changes ?? 0) === 0) return false;
      // Re-order remaining tags
      const remaining = db.prepare('SELECT id FROM tags ORDER BY "order"').all() as Array<{ id: string }>;
      const stmt = db.prepare('UPDATE tags SET "order" = ? WHERE id = ?');
      remaining.forEach((r, i) => stmt.run(i, r.id));
      return true;
    });
  }

  function reorderTags(tagIds: string[]): Tag[] {
    runTransaction(db, () => {
      const stmt = db.prepare('UPDATE tags SET "order" = ? WHERE id = ?');
      for (let i = 0; i < tagIds.length; i++) {
        stmt.run(i, tagIds[i]);
      }
    });
    return listTags();
  }

  // ── Entity tag management ─────────────────────────────────────────

  function setEntityTags(entityType: "task" | "task_group", entityId: string, tagIds: string[], actor?: TaskEditActor): void {
    // Validate all tagIds exist
    for (const tagId of tagIds) {
      const tag = getTag(tagId);
      if (!tag) throw new Error(`Tag ${tagId} not found`);
    }

    const previous = actor && entityType === "task" && db.prepare("SELECT id FROM tasks WHERE id = ?").get(entityId)
      ? new Set(getEntityTags(entityType, entityId).map(tag => tag.id)) : undefined;
    // One transaction: a failure between delete and re-insert would strip the entity's tags.
    runTransaction(db, () => {
      db.prepare("DELETE FROM entity_tags WHERE entityType = ? AND entityId = ?").run(entityType, entityId);

      const stmt = db.prepare("INSERT INTO entity_tags (entityType, entityId, tagId) VALUES (?, ?, ?)");
      for (const tagId of tagIds) {
        stmt.run(entityType, entityId, tagId);
      }
    });
    if (actor && previous && (previous.size !== tagIds.length || tagIds.some(id => !previous.has(id)))) {
      recordEdit?.(actor, { operation: "task.update", taskId: entityId, fields: ["tags"] });
    }
  }

  function getEntityTags(entityType: "task" | "task_group", entityId: string): Tag[] {
    const rows = db.prepare(`
      SELECT t.* FROM tags t
      JOIN entity_tags et ON et.tagId = t.id
      WHERE et.entityType = ? AND et.entityId = ?
      ORDER BY t."order"
    `).all(entityType, entityId) as TagRow[];
    return rows.map(hydrate);
  }

  function getEntitiesByTag(tagId: string, entityType?: "task" | "task_group"): { entityType: string; entityId: string }[] {
    if (entityType) {
      return db.prepare("SELECT entityType, entityId FROM entity_tags WHERE tagId = ? AND entityType = ?").all(tagId, entityType) as Array<{ entityType: string; entityId: string }>;
    }
    return db.prepare("SELECT entityType, entityId FROM entity_tags WHERE tagId = ?").all(tagId) as Array<{ entityType: string; entityId: string }>;
  }

  function getEffectiveTaskTags(taskId: string, groupId?: string): Tag[] {
    const taskTags = getEntityTags("task", taskId);
    if (!groupId) return taskTags;

    const groupTags = getEntityTags("task_group", groupId);
    // Deduplicate by tag id
    const seen = new Set(taskTags.map((t) => t.id));
    for (const tag of groupTags) {
      if (!seen.has(tag.id)) {
        taskTags.push(tag);
        seen.add(tag.id);
      }
    }
    return taskTags;
  }

  // ── Tag MCP server management ────────────────────────────────────

  function assertTagExists(tagId: string): void {
    if (!getTag(tagId)) throw new Error(`Tag ${tagId} not found`);
  }

  function assertMcpServerExists(serverId: string): void {
    if (!mcpServerStore.getMcpServer(serverId)) throw new Error(`MCP server ${serverId} not found`);
  }

  function hydrateTagMcpServer(serverId: string): TagMcpServer {
    const server = mcpServerStore.getMcpServer(serverId);
    if (!server) throw new Error(`MCP server ${serverId} not found`);
    return {
      id: server.id,
      serverId: server.id,
      serverName: server.name,
      config: server.config,
    };
  }

  function getTagMcpServerIds(tagId: string): string[] {
    const rows = db.prepare(`
      SELECT ms.id
      FROM tag_mcp_server_refs refs
      JOIN mcp_servers ms ON ms.id = refs.serverId
      WHERE refs.tagId = ?
      ORDER BY ms.name COLLATE NOCASE
    `).all(tagId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  function getTagMcpServers(tagId: string): TagMcpServer[] {
    return getTagMcpServerIds(tagId).map(hydrateTagMcpServer);
  }

  function replaceTagMcpServerRefs(tagId: string, serverIds: string[]): TagMcpServer[] {
    assertTagExists(tagId);
    const uniqueServerIds = [...new Set(serverIds)];
    for (const serverId of uniqueServerIds) {
      assertMcpServerExists(serverId);
    }

    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM tag_mcp_server_refs WHERE tagId = ?").run(tagId);

      const stmt = db.prepare("INSERT INTO tag_mcp_server_refs (tagId, serverId) VALUES (?, ?)");
      for (const serverId of uniqueServerIds) {
        stmt.run(tagId, serverId);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return getTagMcpServers(tagId);
  }

  function addTagMcpServerRef(tagId: string, serverId: string): TagMcpServer {
    assertTagExists(tagId);
    assertMcpServerExists(serverId);
    db.prepare(`
      INSERT OR IGNORE INTO tag_mcp_server_refs (tagId, serverId)
      VALUES (?, ?)
    `).run(tagId, serverId);
    return hydrateTagMcpServer(serverId);
  }

  function removeTagMcpServerRef(tagId: string, serverId: string): void {
    db.prepare("DELETE FROM tag_mcp_server_refs WHERE tagId = ? AND serverId = ?").run(tagId, serverId);
  }

  // ── Tag resolution ───────────────────────────────────────────────

  function resolveEffectiveTags(taskId: string, groupId?: string): ResolvedTagConfig {
    const tags = getEffectiveTaskTags(taskId, groupId);

    const instructionParts: string[] = [];
    const mcpServerIds: string[] = [];
    const seenMcpServerIds = new Set<string>();

    for (const tag of tags) {
      if (tag.instructions.trim()) {
        instructionParts.push(`[${tag.name}] ${tag.instructions.trim()}`);
      }
      for (const serverId of getTagMcpServerIds(tag.id)) {
        if (!seenMcpServerIds.has(serverId)) {
          mcpServerIds.push(serverId);
          seenMcpServerIds.add(serverId);
        }
      }
    }

    return {
      tags,
      mergedInstructions: instructionParts.join("\n\n"),
      mcpServerIds,
    };
  }

  return {
    listTags, getTag, getTagByName, createTag, updateTag, deleteTag, reorderTags,
    setEntityTags, getEntityTags, getEntitiesByTag, getEffectiveTaskTags,
    getTagMcpServerIds, getTagMcpServers,
    replaceTagMcpServerRefs, addTagMcpServerRef, removeTagMcpServerRef,
    resolveEffectiveTags,
  };
}

export type TagStore = ReturnType<typeof createTagStore>;