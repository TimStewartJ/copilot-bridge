import { isRecord } from "../shared/is-record.js";

export const PROVIDER_RETRY_DELAY_MS = 5_000;

export const PROVIDER_RETRY_PROMPT =
  "The model provider failed to complete the previous response, so Bridge is retrying this response once. "
  + "Continue from the saved conversation and finish answering the latest user request. "
  + "Check existing results before repeating any tool calls or actions that may already have completed.";

export type ProviderErrorCategory = "internal_server_error" | "incomplete_stream" | "other";

export interface ProviderErrorContext {
  incompleteStreamReason?: string;
}

const RETRYABLE_INCOMPLETE_STREAM_REASONS = new Set([
  "missing_finish_reason",
  "no_chunks",
]);

/** Validates an SDK snake_case `incompleteStreamReason` token for telemetry and classification. */
export function normalizeIncompleteStreamReason(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value) ? value : undefined;
}

function isInternalServerError(data: Record<string, unknown>): boolean {
  if (data.statusCode !== 400 && data.statusCode !== 500) return false;
  return typeof data.message === "string"
    // agent-text-audit: error (model provider errors)
    && /^(?:Execution failed:\s*)?(?:CAPIError:\s*)?(?:400|500)\s+internal server error(?:\s*\(Request[- ]ID: [^)]+\))?\s*$/i.test(data.message);
}

function isRetryableIncompleteStreamError(
  data: Record<string, unknown>,
  reason: string | undefined,
): boolean {
  if (!reason || !RETRYABLE_INCOMPLETE_STREAM_REASONS.has(reason)) return false;
  if (data.statusCode !== undefined) return false;
  if (data.errorType !== undefined && data.errorType !== "query") return false;
  return typeof data.message === "string" && data.message.includes(`(${reason})`);
}

export function classifyProviderError(
  data: unknown,
  context?: ProviderErrorContext,
): ProviderErrorCategory {
  if (!isRecord(data)) return "other";
  if (isInternalServerError(data)) return "internal_server_error";
  const reason = normalizeIncompleteStreamReason(context?.incompleteStreamReason);
  if (isRetryableIncompleteStreamError(data, reason)) return "incomplete_stream";
  return "other";
}

export function isRetryableProviderError(
  data: unknown,
  context?: ProviderErrorContext,
): boolean {
  return classifyProviderError(data, context) !== "other";
}

export function formatProviderRetryReason(
  data: unknown,
  context?: ProviderErrorContext,
): string {
  const category = classifyProviderError(data, context);
  if (category === "incomplete_stream") {
    const reason = normalizeIncompleteStreamReason(context?.incompleteStreamReason);
    return reason ? `incomplete stream (${reason})` : "incomplete stream";
  }
  return "internal server error";
}

export function providerErrorMetadata(
  data: unknown,
  context?: ProviderErrorContext,
): Record<string, unknown> {
  if (!isRecord(data)) return {};
  const requestId = typeof data.providerCallId === "string"
    && /^[A-Za-z0-9_.:-]{1,200}$/.test(data.providerCallId) ? data.providerCallId : undefined;
  const incompleteStreamReason = normalizeIncompleteStreamReason(context?.incompleteStreamReason);
  return {
    statusCode: typeof data.statusCode === "number" ? data.statusCode : undefined,
    providerCallId: requestId,
    category: classifyProviderError(data, context),
    ...(incompleteStreamReason ? { incompleteStreamReason } : {}),
  };
}
