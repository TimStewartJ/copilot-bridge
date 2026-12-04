import { describe, expect, it } from "vitest";
import {
  classifyProviderError,
  isRetryableProviderError,
  providerErrorMetadata,
} from "../session-provider-retry.js";

describe("provider error classification", () => {
  it.each([400, 500])("accepts an explicit internal server error with status %s", (statusCode) => {
    expect(isRetryableProviderError({
      statusCode,
      message: `Execution failed: ${statusCode} internal server error (Request ID: request-1)`,
    })).toBe(true);
  });

  it.each(["missing_finish_reason", "no_chunks"])(
    "accepts an allowlisted incomplete-stream failure (%s) backed by structured context",
    (reason) => {
      const data = {
        errorType: "query",
        message: `Execution failed: The model's response ended without completing (${reason}). Try again, or switch to a different model.`,
      };
      expect(classifyProviderError(data, { incompleteStreamReason: reason })).toBe("incomplete_stream");
      expect(isRetryableProviderError(data, { incompleteStreamReason: reason })).toBe(true);
    },
  );

  it.each([
    [{ statusCode: 400, message: "Execution failed: 400 input item ID does not belong to this connection" }, undefined],
    [{ statusCode: 503, message: "Execution failed: 503 internal server error" }, undefined],
    [{ message: "Execution failed: 400 internal server error" }, undefined],
    [{ statusCode: 400, message: "A tool printed 400 internal server error" }, undefined],
    [{ errorType: "query", message: "The model's response ended without completing (missing_finish_reason)." }, undefined],
    [
      { errorType: "query", message: "The model's response ended without completing (invalid_chunk)." },
      { incompleteStreamReason: "invalid_chunk" },
    ],
    [
      { errorType: "query", message: "Unrelated query failure" },
      { incompleteStreamReason: "missing_finish_reason" },
    ],
    [
      { errorType: "rate_limit", message: "The model's response ended without completing (missing_finish_reason)." },
      { incompleteStreamReason: "missing_finish_reason" },
    ],
    [
      { statusCode: 500, errorType: "query", message: "The model's response ended without completing (missing_finish_reason)." },
      { incompleteStreamReason: "missing_finish_reason" },
    ],
    [null, undefined],
  ])("does not retry other failures: %j %j", (data, context) => {
    expect(isRetryableProviderError(data, context)).toBe(false);
  });

  it("records classification and bounded identifiers, not the error body", () => {
    expect(providerErrorMetadata({
      statusCode: 400,
      providerCallId: "request-1",
      message: "Execution failed: 400 internal server error",
      stack: "private stack",
    })).toEqual({ statusCode: 400, providerCallId: "request-1", category: "internal_server_error" });
    expect(providerErrorMetadata(
      { errorType: "query", message: "The model's response ended without completing (missing_finish_reason)." },
      { incompleteStreamReason: "missing_finish_reason" },
    )).toEqual({
      statusCode: undefined,
      providerCallId: undefined,
      category: "incomplete_stream",
      incompleteStreamReason: "missing_finish_reason",
    });
    expect(providerErrorMetadata(
      { providerCallId: "private\nbody" },
      { incompleteStreamReason: "Bad Reason!" },
    )).toEqual({ statusCode: undefined, providerCallId: undefined, category: "other" });
  });
});
