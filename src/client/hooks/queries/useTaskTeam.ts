import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { configureTaskTeam, fetchTaskTeam, stopTeamRun } from "../../api";
import { queryKeys } from "../../queryClient";

export function useTaskTeam(taskId: string) {
  return useQuery({ enabled: !!taskId, queryKey: queryKeys.taskTeam(taskId), queryFn: ({ signal }) => fetchTaskTeam(taskId, signal) });
}

export function useConfigureTeam(taskId: string) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (coordinatorId: string | null) => configureTaskTeam(taskId, coordinatorId),
    onSettled: () => cache.invalidateQueries({ queryKey: queryKeys.taskTeam(taskId) }),
  });
}

export function useStopTeam(taskId: string) {
  const cache = useQueryClient();
  return useMutation({ mutationFn: () => stopTeamRun(taskId), onSettled: () => cache.invalidateQueries({ queryKey: queryKeys.taskTeam(taskId) }) });
}
