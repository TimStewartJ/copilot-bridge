import type { Response, Router } from "express";
import { PROMPT_CAPTURE_PATH, PROMPT_OVERRIDES_PATH, type PromptCaptureError } from "../shared/prompt-inspector.js";
import type { AppContext } from "./app-context.js";
import { SettingsValidationError } from "./settings-store.js";
import { parsePromptCaptureRequest, PromptCaptureFailure } from "./prompt-inspector.js";

export function registerPromptInspectorRoutes(router: Router, ctx: AppContext): void {
  router.post(PROMPT_CAPTURE_PATH.replace(/^\/api/, ""), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const left = new AbortController();
    res.on("close", () => { if (!res.writableEnded) left.abort(); });
    try {
      if (!ctx.promptInspector) throw new PromptCaptureFailure("unsupported", "The prompt inspector is not available on this Bridge.");
      const capture = await ctx.promptInspector.capture(parsePromptCaptureRequest(req.body), left.signal);
      if (!res.destroyed) res.json(capture);
    } catch (error) {
      if (res.destroyed) return;
      const failure = error instanceof PromptCaptureFailure
        ? error
        : new PromptCaptureFailure("failed", "The prompt could not be captured. Try again.");
      const body: PromptCaptureError = { code: failure.code, error: failure.message };
      res.status(failure.status).json(body);
    }
  });

  const save = (res: Response, key: string, override: unknown) => {
    try {
      res.json(ctx.settingsStore.setPromptOverride(key, override));
    } catch (error) {
      const invalid = error instanceof SettingsValidationError;
      res.status(invalid ? 400 : 500).json({ error: invalid ? error.message : "The change could not be saved. Try again." });
    }
  };
  const overridePath = `${PROMPT_OVERRIDES_PATH.replace(/^\/api/, "")}/:key`;
  // An empty body must not read as a delete.
  router.put(overridePath, (req, res) => save(res, String(req.params.key), req.body ?? {}));
  router.delete(overridePath, (req, res) => save(res, String(req.params.key), null));
}
