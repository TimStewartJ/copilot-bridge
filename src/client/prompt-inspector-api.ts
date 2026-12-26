import { API_BASE, ApiError } from "./api";
import { isRecord } from "../shared/is-record.js";
import {
  PROMPT_CAPTURE_PATH,
  PROMPT_OVERRIDES_PATH,
  type PromptCapture,
  type PromptCaptureErrorCode,
  type PromptCaptureRequest,
  type PromptOverride,
  type PromptOverrideKey,
  type PromptOverrides,
} from "../shared/prompt-inspector.js";

const ERROR_CODES: Record<PromptCaptureErrorCode, true> = {
  busy: true, invalid_request: true, not_signed_in: true, unsupported: true, timed_out: true, failed: true,
};

function isErrorCode(value: unknown): value is PromptCaptureErrorCode {
  return typeof value === "string" && Object.hasOwn(ERROR_CODES, value);
}

/** The server answered, but without a prompt; anything else means it was not reached. */
export class PromptCaptureFailure extends Error {
  constructor(readonly code: PromptCaptureErrorCode, message: string) {
    super(message);
    this.name = "PromptCaptureFailure";
  }
}

export async function capturePrompt(request: PromptCaptureRequest, signal?: AbortSignal): Promise<PromptCapture> {
  const res = await fetch(`${API_BASE}${PROMPT_CAPTURE_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal,
  });
  if (res.ok) return await res.json() as PromptCapture;
  const body: unknown = await res.json().catch(() => null);
  const code = isRecord(body) && isErrorCode(body.code) ? body.code : "failed";
  const message = isRecord(body) && typeof body.error === "string" ? body.error : res.statusText;
  throw new PromptCaptureFailure(code, message);
}

/** Changes one part, or returns it to its default for null; answers with every saved override. */
export async function savePromptOverride(key: PromptOverrideKey, override: PromptOverride | null): Promise<PromptOverrides> {
  const res = await fetch(`${API_BASE}${PROMPT_OVERRIDES_PATH}/${encodeURIComponent(key)}`, override
    ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(override) }
    : { method: "DELETE" });
  if (res.ok) return await res.json() as PromptOverrides;
  const body: unknown = await res.json().catch(() => null);
  throw new ApiError(isRecord(body) && typeof body.error === "string" ? body.error : res.statusText, res.status);
}
