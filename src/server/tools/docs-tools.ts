import { toolFailure, toolFailureWithContext } from "../tool-results.js";
import type { AppContext } from "../app-context.js";
import { PRE_DELETE_SNAPSHOT_MIN_INTERVAL_MS } from "../docs-snapshot-store.js";
import type { DbField } from "../docs-store.js";
import { docsFtsUnavailablePayload, isDocsFtsUnavailableError, type DocsFtsMutationResult, type DocsFtsUnavailablePayload } from "../docs-index.js";
import {
  defineBridgeTool,
  registerBridgeToolDefinitions,
  type BridgeToolDefinition,
  type BridgeToolsMcpServer,
} from "../agent-tools-mcp/index.js";

function normalizeDocsToolFailure(error: unknown) {
  if (isDocsFtsUnavailableError(error)) {
    const payload = docsFtsUnavailablePayload(error);
    return toolFailureWithContext(payload.error, {
      code: payload.code,
      operation: payload.operation,
      health: payload.health,
    }, {
      toolTelemetry: {
        docsFtsStatus: payload.health.status,
        ...(!payload.health.ok ? { docsFtsDetectedBy: payload.health.detectedBy } : {}),
      },
    });
  }
  return toolFailure(error instanceof Error ? error.message : String(error));
}

function docsIndexMutationWarning(result: DocsFtsMutationResult | undefined): { indexed?: false; indexError?: DocsFtsUnavailablePayload } {
  return result && !result.indexed
    ? { indexed: false, indexError: result.indexError }
    : {};
}

function createPreDeleteSnapshot(ctx: AppContext): void {
  if (!ctx.docsSnapshotStore) return;
  try {
    ctx.docsSnapshotStore.createSnapshot({
      reason: "pre-delete",
      allowEmpty: false,
      skipIfRecentMs: PRE_DELETE_SNAPSHOT_MIN_INTERVAL_MS,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot delete docs page because pre-delete snapshot failed: ${message}`);
  }
}

export interface RegisterDocsToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

type DocsSearchArgs = { query: string; limit?: number; offset?: number };
type DocsPathArgs = { path: string };
type DocsWriteArgs = { path: string; content: string; userRequested?: boolean; referenceQuestion?: string };
type DocsEditArgs = { path: string; old_str: string; new_str: string };
type DocsListArgs = { folder?: string };
type DocsFolderArgs = { folder: string };
type DocsDbAddArgs = { folder: string; fields?: Record<string, unknown>; body?: string };
type DocsDbUpdateArgs = { folder: string; slug: string; fields?: Record<string, unknown>; body?: string };
type DocsDbQueryArgs = {
  folder: string;
  filters?: Record<string, unknown>;
  includeBody?: boolean;
  _sort?: string;
  _order?: "asc" | "desc";
  _limit?: number;
  _offset?: number;
};
type DocsDbCreateArgs = { folder: string; name: string; fields: DbField[] };
type DocsSnapshotCreateArgs = { reason?: string };
type DocsSnapshotRestoreArgs = { id: string; confirm: boolean };
type DocsDbDeleteArgs = { folder: string; slug: string };

export function createDocsToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  return ctx.docsStore && ctx.docsIndex ? [
    defineBridgeTool("docs_search", {
      description: "Search the knowledge base using full-text search. Returns matching pages with titles, snippets, and relevance scores. When no page has every word, it retries with any of the words and says so (matchedAnyWord).",
      parameters: { type: "object", properties: { query: { type: "string", description: "Search query text" }, limit: { type: "number", description: "Max results (default 20)" }, offset: { type: "number", description: "Offset for pagination (default 0)" } }, required: ["query"] },
      handler: async (args: DocsSearchArgs) => {
        try {
          const limit = args.limit ?? 20;
          const offset = args.offset ?? 0;
          const all = ctx.docsIndex!.search(args.query, limit, offset);
          const words = String(args.query ?? "").trim().split(/\s+/).filter(Boolean);
          if (all.total > 0 || words.length < 2) return all;
          const anyWord = ctx.docsIndex!.search(args.query, limit, offset, { anyWord: true });
          return anyWord.total > 0 ? { ...anyWord, matchedAnyWord: true } : all;
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_read", {
      description: "Read a knowledge base page by its path. Returns frontmatter metadata and markdown body.",
      parameters: { type: "object", properties: { path: { type: "string", description: "Page path relative to docs root (e.g., 'incidents/march-outage')" } }, required: ["path"] },
      handler: async (args: DocsPathArgs) => {
        try {
          const page = ctx.docsStore!.readPage(args.path);
          if (!page) return toolFailure(`Page not found: ${args.path}`);
          return { path: page.path, title: page.title, tags: page.tags, frontmatter: page.frontmatter, body: page.body };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_write", {
      description: "Create or replace a page the user would open to read or use. Material that mainly helps agents work stays with that work, not in Docs, unless the user asks. Search for an existing page first. A task update, tidy-up or note limit is not a request for a page. Tagged pages need a frontmatter description. Link using [[page-path|Display Text]]. For database entries use docs_db_add.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Page path relative to docs root (e.g., 'guides/room-access')" },
          content: { type: "string", description: "Raw markdown content (may include YAML frontmatter)" },
          userRequested: { type: "boolean", description: "For a new page: true only if the user asked to save this in Docs or to keep it for themselves, not just for a task update. A request to document a project means its repo unless the user says Docs." },
          referenceQuestion: { type: "string", description: "Otherwise, for a new page: the question the user would open it to answer, independently of this task's status. Write only what answers it. Not for material that mainly helps agents work." },
        },
        required: ["path", "content"],
      },
      handler: async (args: DocsWriteArgs) => {
        try {
          if (args.userRequested !== true && !args.referenceQuestion?.trim() && !ctx.docsStore!.hasPage(args.path)) {
            return toolFailure("New page not written. For a requested document set userRequested; for another page the user would open to read, give its referenceQuestion. Material that mainly helps agents work stays with that work instead.");
          }
          const page = ctx.docsStore!.writePage(args.path, args.content);
          const indexResult = ctx.docsIndex!.indexPage(page);
          return { path: page.path, success: true, ...docsIndexMutationWarning(indexResult) };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_edit", {
      description: "Make a surgical string replacement in a knowledge base page. Keep the page current by changing the text that is there. Do not add an entry for each change, even if the page already has some, unless the user asks for that. Finds exactly one occurrence of old_str in the raw markdown (frontmatter + body) and replaces it with new_str. Tagged pages must still have a frontmatter description after the edit. Supports [[wikilinks]] — use [[page-path]] or [[page-path|Display Text]] to link between pages. Errors if old_str is not found or matches multiple times — include more surrounding context to disambiguate.",
      parameters: { type: "object", properties: { path: { type: "string", description: "Page path relative to docs root (e.g., 'notes/my-page')" }, old_str: { type: "string", description: "The exact string to find in the raw page content" }, new_str: { type: "string", description: "The replacement string" } }, required: ["path", "old_str", "new_str"] },
      handler: async (args: DocsEditArgs) => {
        try {
          const updatedContent = ctx.docsStore!.previewEditPageContent(args.path, args.old_str, args.new_str);
          const page = ctx.docsStore!.writePage(args.path, updatedContent);
          const indexResult = ctx.docsIndex!.indexPage(page);
          return { path: page.path, success: true, ...docsIndexMutationWarning(indexResult) };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_list", {
      description: "List pages and folders in the knowledge base. Returns a tree structure with file/folder types and database folder indicators.",
      parameters: { type: "object", properties: { folder: { type: "string", description: "Folder path to list (omit for root)" } }, required: [] },
      handler: async (args: DocsListArgs) => {
        try {
          return { tree: ctx.docsStore!.listTree(args.folder) };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_db_schema", {
      description: "Get the schema for a database collection folder. Returns field names, types, options, and entry count. Call this before docs_db_add to discover valid fields.",
      parameters: { type: "object", properties: { folder: { type: "string", description: "Database folder name (e.g., 'incidents')" } }, required: ["folder"] },
      handler: async (args: DocsFolderArgs) => {
        try {
          const schema = ctx.docsStore!.readSchema(args.folder);
          if (!schema) return toolFailure(`No schema found for folder "${args.folder}"`);
          const entries = ctx.docsStore!.listDbEntries(args.folder);
          return { ...schema, entryCount: entries.length };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_db_add", {
      description: "Create a new entry in a database collection. Preferred shape: { folder: 'incidents', fields: { title: 'March Outage', severity: 'sev1' }, body: '# Notes' }. The server validates fields against the schema and generates the markdown file.",
      parameters: { type: "object", properties: { folder: { type: "string", description: "Database folder name (e.g., 'incidents')" }, fields: { type: "object", description: "Field values as key-value pairs. Preferred shape: { title: 'Entry title', ... }." }, body: { type: "string", description: "Optional markdown body content for the entry" } }, required: ["folder"] },
      handler: async (args: DocsDbAddArgs) => {
        try {
          const { fields, body } = ctx.docsStore!.normalizeDbEntryInput(args, "add", args.folder);
          const entry = ctx.docsStore!.addDbEntry(args.folder, fields, body);
          const page = ctx.docsStore!.readPage(entry.path);
          const indexResult = page ? ctx.docsIndex!.indexPage(page) : undefined;
          return { path: entry.path, slug: entry.slug, success: true, ...docsIndexMutationWarning(indexResult) };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_db_update", {
      description: "Update an existing database entry. Preferred shape: { folder: 'incidents', slug: 'march-outage', fields: { severity: 'sev2' }, body?: '# Updated notes' }. Only changed fields are updated; other fields are preserved.",
      parameters: { type: "object", properties: { folder: { type: "string", description: "Database folder name (e.g., 'incidents')" }, slug: { type: "string", description: "Entry slug (filename without .md, returned by docs_db_add or docs_db_query)" }, fields: { type: "object", description: "Field values to update (preferred shape: { fieldName: value })." }, body: { type: "string", description: "Optional new markdown body content" } }, required: ["folder", "slug"] },
      handler: async (args: DocsDbUpdateArgs) => {
        try {
          const { fields, body } = ctx.docsStore!.normalizeDbEntryInput(args, "update", args.folder);
          const entry = ctx.docsStore!.updateDbEntry(args.folder, args.slug, fields, body);
          const page = ctx.docsStore!.readPage(entry.path);
          const indexResult = page ? ctx.docsIndex!.indexPage(page) : undefined;
          return { path: entry.path, success: true, ...docsIndexMutationWarning(indexResult) };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_db_query", {
      description: "Query entries in a database collection by field values. Supports equality filters, multi-value OR (pass array), pagination, sorting, and optional markdown body inclusion.",
      parameters: { type: "object", properties: { folder: { type: "string", description: "Database folder name (e.g., 'incidents')" }, filters: { type: "object", description: "Field filters as key-value pairs. Arrays match any value (OR). Example: { severity: 'sev1' } or { severity: ['sev1', 'sev2'] }" }, includeBody: { type: "boolean", description: "When true, include each entry's markdown body content in the response." }, _sort: { type: "string", description: "Field to sort by (default: 'modified')" }, _order: { type: "string", enum: ["asc", "desc"], description: "Sort order (default: 'desc')" }, _limit: { type: "number", description: "Max results (default 50)" }, _offset: { type: "number", description: "Offset for pagination (default 0)" } }, required: ["folder"] },
      handler: async (args: DocsDbQueryArgs) => {
        try {
          return ctx.docsIndex!.queryByFolder(
            args.folder,
            args.filters,
            args._sort ? { field: args._sort, order: args._order ?? "desc" } : undefined,
            args._limit ?? 50,
            args._offset ?? 0,
            args.includeBody === true,
          );
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_db_create", {
      description: "Create a new database collection by defining a schema. Creates a folder with a _schema.yaml file. Supported field types: text, select, date, number, boolean, url.",
      parameters: { type: "object", properties: { folder: { type: "string", description: "Folder name for the new database (e.g., 'incidents')" }, name: { type: "string", description: "Human-readable name for the database (e.g., 'Incidents')" }, fields: { type: "array", description: "Array of field definitions", items: { type: "object", properties: { name: { type: "string" }, type: { type: "string", enum: ["text", "select", "date", "number", "boolean", "url"] }, options: { type: "array", items: { type: "string" }, description: "Options for select fields" }, required: { type: "boolean" } }, required: ["name", "type"] } } }, required: ["folder", "name", "fields"] },
      handler: async (args: DocsDbCreateArgs) => {
        try {
          ctx.docsStore!.writeSchema(args.folder, { name: args.name, fields: args.fields });
          ctx.docsIndex!.notifyChanged({ kind: "schema", path: args.folder });
          return { folder: args.folder, success: true };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    ...(ctx.docsSnapshotStore ? [
      defineBridgeTool("docs_snapshot_create", {
        description: "Create a full snapshot backup of the current docs folder. Snapshots are stored outside the live docs tree for recovery from accidental wipes or bad edits.",
        parameters: { type: "object", properties: { reason: { type: "string", description: "Optional snapshot reason label (default: manual)" } }, required: [] },
        handler: async (args: DocsSnapshotCreateArgs) => {
          try {
            const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "manual";
            const result = ctx.docsSnapshotStore!.createSnapshot({ reason, allowEmpty: true });
            return { success: true, ...result };
          } catch (error) {
            return normalizeDocsToolFailure(error);
          }
        },
      }),
      defineBridgeTool("docs_snapshot_list", {
        description: "List available full-folder docs snapshots, newest first.",
        parameters: { type: "object", properties: {}, required: [] },
        handler: async () => {
          try {
            return { snapshots: ctx.docsSnapshotStore!.listSnapshots() };
          } catch (error) {
            return normalizeDocsToolFailure(error);
          }
        },
      }),
      defineBridgeTool("docs_snapshot_restore", {
        description: "Restore the live docs folder from a snapshot. Requires confirm: true. The restore creates a pre-restore snapshot first and rebuilds the docs search index.",
        parameters: { type: "object", properties: { id: { type: "string", description: "Snapshot id returned by docs_snapshot_list" }, confirm: { type: "boolean", description: "Must be true to confirm replacing the live docs folder" } }, required: ["id", "confirm"] },
        handler: async (args: DocsSnapshotRestoreArgs) => {
          try {
            if (args.confirm !== true) throw new Error("confirm: true is required to restore a docs snapshot");
            const result = ctx.docsSnapshotStore!.restoreSnapshot(args.id);
            let reindexed = true;
            let reindexError: string | undefined;
            let reindexErrorCode: string | undefined;
            let reindexHealth: unknown;
            try {
              ctx.docsIndex!.reindex();
            } catch (error) {
              reindexed = false;
              if (isDocsFtsUnavailableError(error)) {
                const payload = docsFtsUnavailablePayload(error);
                reindexError = payload.error;
                reindexErrorCode = payload.code;
                reindexHealth = payload.health;
              } else {
                reindexError = error instanceof Error ? error.message : String(error);
              }
              const codeSuffix = reindexErrorCode ? ` (${reindexErrorCode})` : "";
              console.warn(`[docs-snapshots] Restore succeeded but reindex failed${codeSuffix}: ${reindexError}`);
            }
            return {
              success: true,
              reindexed,
              ...(reindexError ? { reindexError } : {}),
              ...(reindexErrorCode ? { reindexErrorCode } : {}),
              ...(reindexHealth ? { reindexHealth } : {}),
              ...result,
            };
          } catch (error) {
            return normalizeDocsToolFailure(error);
          }
        },
      }),
    ] : []),
    defineBridgeTool("docs_delete", {
      description: "Delete a knowledge base page. Creates a pre-delete snapshot when snapshot backups are available. Returns whether the page was found and deleted. Cannot delete pages inside database collections — use docs_db_delete for those.",
      parameters: { type: "object", properties: { path: { type: "string", description: "Page path relative to docs root (e.g., 'notes/my-page')" } }, required: ["path"] },
      handler: async (args: DocsPathArgs) => {
        try {
          const pagePath: string = args.path;
          const result = ctx.docsStore!.deleteUserPage(pagePath, () => createPreDeleteSnapshot(ctx));
          const indexResult = result.deleted ? ctx.docsIndex!.removePage(result.path) : undefined;
          return { ...result, ...docsIndexMutationWarning(indexResult) };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
    defineBridgeTool("docs_db_delete", {
      description: "Delete an entry from a database collection. Creates a pre-delete snapshot when snapshot backups are available, then removes the markdown file for the entry.",
      parameters: { type: "object", properties: { folder: { type: "string", description: "Database folder name (e.g., 'incidents')" }, slug: { type: "string", description: "Entry slug (filename without .md, returned by docs_db_add or docs_db_query)" } }, required: ["folder", "slug"] },
      handler: async (args: DocsDbDeleteArgs) => {
        try {
          const result = ctx.docsStore!.deleteDbEntry(args.folder, args.slug, () => createPreDeleteSnapshot(ctx));
          const indexResult = result.deleted ? ctx.docsIndex!.removePage(result.path) : undefined;
          return { folder: args.folder, slug: args.slug, deleted: result.deleted, ...docsIndexMutationWarning(indexResult) };
        } catch (error) {
          return normalizeDocsToolFailure(error);
        }
      },
    }),
  ] : [];
}

export function registerDocsTools(
  server: BridgeToolsMcpServer,
  ctx: AppContext,
  options: RegisterDocsToolsOptions = {},
): void {
  const definitions = createDocsToolDefinitions(ctx)
    .filter((tool) => !options.hiddenTools?.has(tool.name));
  registerBridgeToolDefinitions(server, definitions);
}
