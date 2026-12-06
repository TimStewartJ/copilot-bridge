import { useQuery } from "@tanstack/react-query";
import { fetchSessionAttachments } from "../../api";
import { queryClient, queryKeys } from "../../queryClient";

export function useSessionAttachmentsQuery(
  sessionId: string | null | undefined,
  options?: { enabled?: boolean },
) {
  const enabled = Boolean(sessionId) && (options?.enabled ?? true);
  return useQuery({
    queryKey: queryKeys.sessionAttachments(sessionId ?? ""),
    queryFn: ({ signal }) => fetchSessionAttachments(sessionId!, { signal }),
    enabled,
    refetchOnWindowFocus: false,
    staleTime: 10_000,
  }, queryClient);
}
