export type SearchScope = "global" | "task" | "session";
export type SearchKind = "all" | "chat" | "task" | "doc";

export interface BridgeSearchRequest {
  q: string;
  scope?: SearchScope;
  taskId?: string;
  sessionId?: string;
  kind?: SearchKind;
  limit?: number;
  /** Pages matching messages in session scope; grouped results in other scopes. */
  offset?: number;
  /** Refresh results and progress without checking every chat for changes again. */
  refreshOnly?: boolean;
  /** Tasks and docs: match any of the words. Chats always do, those with all of them first. */
  anyWord?: boolean;
  /** ISO range, `after` inclusive, `before` exclusive; messages by send time, else by activity. */
  after?: string;
  before?: string;
}

export interface SearchMessageMatch {
  sourceEventId: string;
  role: "user" | "assistant" | "agent" | "automation";
  timestamp?: string;
  snippet: string;
}

export interface SearchChatHit {
  sessionId: string;
  title: string;
  taskId?: string;
  taskTitle?: string;
  archived: boolean;
  matches: SearchMessageMatch[];
  matchCount: number;
  /** Query words found nowhere in the chat or its title; absent when it has them all. */
  missingWords?: string[];
}

export interface SearchTaskHit {
  taskId: string;
  title: string;
  snippet: string;
  archived: boolean;
}

export interface SearchDocHit {
  path: string;
  title: string;
  snippet: string;
}

export interface SearchSection<T> {
  items: T[];
  total: number;
}

export interface BridgeSearchResponse {
  chats: SearchSection<SearchChatHit>;
  tasks: SearchSection<SearchTaskHit>;
  docs: SearchSection<SearchDocHit>;
  coverage: {
    state: "ready" | "indexing" | "partial";
    /** Independent of errors or incomplete coverage; absent on older servers. */
    reconciling?: boolean;
    indexedSessions: number;
    totalSessions: number;
    errors: string[];
  };
}
