import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { acknowledgeReviewFinding, fetchReviewFindings } from "../../api";
import { queryKeys } from "../../queryClient";

/** Under ["dashboard"], so the session events that refresh Home refresh this list too. */
const REVIEW_FINDINGS_KEY = [...queryKeys.dashboard, "review-findings"] as const;

export function useReviewFindingsQuery() {
  return useQuery({
    queryKey: REVIEW_FINDINGS_KEY,
    queryFn: async ({ signal }) => (await fetchReviewFindings(signal)).findings,
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,
  });
}

export function useAcknowledgeReviewFinding() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: acknowledgeReviewFinding,
    onSuccess: () => client.invalidateQueries({ queryKey: REVIEW_FINDINGS_KEY }),
  });
}
