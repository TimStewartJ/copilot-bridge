import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { configureTaskTeam, fetchTaskTeam } from "../../api";
import { queryKeys } from "../../queryClient";
import type { TeamConfig } from "../../../shared/team-outcomes";

export function useTaskTeam(taskId: string) {
  return useQuery({ enabled: !!taskId, queryKey: queryKeys.taskTeam(taskId), queryFn: ({ signal }) => fetchTaskTeam(taskId, signal) });
}

export function useConfigureTeam(taskId: string) {
  const cache = useQueryClient();
  const key = queryKeys.taskTeam(taskId);
  return useMutation({
    mutationFn: (config: TeamConfig) => configureTaskTeam(taskId, config),
    onSuccess: data => { cache.setQueryData(key, data); },
    onSettled: () => cache.invalidateQueries({ queryKey: key }),
  });
}
