import { useLocation } from "react-router-dom";
import HelmHome from "../helm/HelmHome";
import HelmPage from "../helm/HelmPage";
import HomeLinks from "./HomeLinks";
import type { ReactNode } from "react";
import type { PullToRefreshScrollRestoration } from "./PullToRefresh";

interface DashboardProps {
  onSelectTask: (id: string, opts?: { checklistItemId?: string }) => void;
  onSelectSession: (sessionId: string, taskId?: string) => void;
  scrollRestoration?: PullToRefreshScrollRestoration;
  /** The chats; Helm's brief opens over them, or has its own tab on a phone. */
  helmTalk: ReactNode;
}
export default function Dashboard({ helmTalk, ...home }: DashboardProps) {
  const briefRoute = useLocation().pathname !== "/helm";
  return <div className="flex flex-1 min-h-0 flex-col">
    <HomeLinks />
    <HelmPage briefRoute={briefRoute} talk={helmTalk} brief={<HelmHome {...home} />} />
  </div>;
}
