import { ChartColumn } from "lucide-react";
import { DS, cx } from "../design/tokens";
import { CopilotUsageSection } from "./settings/CopilotUsageSection";
import { ChatGradesSection } from "./settings/ChatGradesSection";

/** The Usage page: local Copilot usage and chat grades, with a scroller of its own. */
export default function UsageView() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* A phone shows the shared back header instead (mobile-route-meta). */}
      <div className="hidden shrink-0 items-center gap-2 border-b border-border px-4 py-3 sm:px-6 md:flex">
        <h1 className={cx(DS.text.title, "flex items-center gap-2")}>
          <ChartColumn size={16} className="text-text-muted" aria-hidden="true" />
          Usage
        </h1>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto w-full max-w-5xl">
          <div className={cx(DS.surface.group, "min-w-0 divide-y divide-border p-4 sm:p-5 [&>section]:py-5 [&>section:first-child]:pt-0 [&>section:last-child]:pb-0")}>
            <CopilotUsageSection />
            <ChatGradesSection />
          </div>
        </div>
      </div>
    </div>
  );
}
