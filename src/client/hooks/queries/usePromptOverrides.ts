import { useCallback, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { PromptOverride, PromptOverrideKey, PromptOverrides } from "../../../shared/prompt-inspector.js";
import { ApiError } from "../../api";
import { savePromptOverride } from "../../prompt-inspector-api";

export type OverrideSave = { state: "saving"; override: PromptOverride | null } | { state: "failed"; message: string };

/** Saves prompt edits one at a time and keeps the server's answer until the next capture. */
export function usePromptOverrides() {
  const [saved, setSaved] = useState<PromptOverrides | null>(null);
  const [revision, setRevision] = useState(0);
  const [saves, setSaves] = useState<Partial<Record<PromptOverrideKey, OverrideSave>>>({});
  /** Rows showing the editor before any custom text is saved. */
  const [editing, setEditing] = useState<Partial<Record<PromptOverrideKey, boolean>>>({});
  const setRowEditing = useCallback((key: PromptOverrideKey, on: boolean) => {
    setEditing((current) => ({ ...current, [key]: on }));
  }, []);

  const { mutate } = useMutation({
    mutationFn: ({ key, override }: { key: PromptOverrideKey; override: PromptOverride | null }) => savePromptOverride(key, override),
    networkMode: "always",
    // Each answer is the whole map, so answers must arrive in the order the edits were made.
    scope: { id: "prompt-overrides" },
    onSuccess: (map, { key }) => {
      setSaved(map);
      setRevision((current) => current + 1);
      setSaves((current) => ({ ...current, [key]: undefined }));
      setRowEditing(key, false);
    },
    onError: (error, { key }) => {
      const message = error instanceof ApiError ? error.message : `Couldn't save: ${error.message}`;
      setSaves((current) => ({ ...current, [key]: { state: "failed", message } }));
    },
  });

  /** Null goes back to the default. */
  const save = useCallback((key: PromptOverrideKey, override: PromptOverride | null) => {
    setSaves((current) => ({ ...current, [key]: { state: "saving", override } }));
    mutate({ key, override });
  }, [mutate]);
  /** A new capture carries the saved edits itself. */
  const captured = useCallback(() => setSaved(null), []);

  return useMemo(
    () => ({ saved, revision, saves, editing, setRowEditing, save, captured }),
    [saved, revision, saves, editing, setRowEditing, save, captured],
  );
}

export type PromptOverrideState = ReturnType<typeof usePromptOverrides>;
