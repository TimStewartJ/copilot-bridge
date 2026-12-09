export interface TriggerDecisionSpec {
  question: string;
  notifyMessage: string;
}

export type TriggerDecisionResult =
  | { route: "continue" | "notify" }
  | { route: "worker"; reason: "needs_context" | "uncertain" | "refused" | "unavailable" | "busy" | "evidence" };
