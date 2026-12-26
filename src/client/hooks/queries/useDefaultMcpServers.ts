import { useQueries, useQuery } from "@tanstack/react-query";
import { GITHUB_MCP_SERVER_ID, type PromptChatType } from "../../../shared/prompt-inspector.js";
import { taskAncestors } from "../../../shared/task-tree.js";
import { fetchMcpServers, fetchTagMcpServers, type McpServer, type Task } from "../../api";

/** Every tag a task has, its own or from a parent task. */
export function taskTagIds(tasks: readonly Task[], taskId: string): string[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const own = byId.get(taskId);
  const chain = own ? [...taskAncestors(byId, taskId), own] : [];
  return [...new Set(chain.flatMap((task) => (task.tags ?? []).map((tag) => tag.id)))];
}

/** Attached to every chat and absent from the registry, so an explicit list must name it. */
const GITHUB_SERVER = { id: GITHUB_MCP_SERVER_ID, name: "GitHub (built in)" };

/** The MCP servers and which of them a new chat of this kind gets, tags included. */
export function useDefaultMcpServers(chatType: PromptChatType, tagIds: readonly string[]) {
  const servers = useQuery({ queryKey: ["mcp-servers"], queryFn: () => fetchMcpServers() });
  const tagged = useQueries({
    queries: tagIds.map((id) => ({ queryKey: ["tag-mcp-servers", id], queryFn: () => fetchTagMcpServers(id) })),
  });
  const fromTags = new Set(tagged.flatMap((query) => (query.data ?? []).map((server) => server.serverId)));
  const isDefault = (server: McpServer) => server.enabledByDefault
    || (chatType === "helm" && server.enabledForHelm)
    || fromTags.has(server.id);
  const failed = [servers, ...tagged].filter((query) => query.isError && !query.data);
  return {
    servers: [GITHUB_SERVER, ...(servers.data ?? [])],
    defaultIds: [GITHUB_SERVER.id, ...(servers.data ?? []).filter(isDefault).map((server) => server.id)],
    ready: servers.data !== undefined && tagged.every((query) => query.data !== undefined),
    failed: failed.length > 0,
    retry: () => Promise.all(failed.map((query) => query.refetch())),
  };
}
