import type { AppContext } from "../app-context.js";
import { CALENDAR_MAX_BATCH } from "../../shared/calendar.js";
import { isRecord } from "../../shared/is-record.js";
import { CalendarNotFoundError, CalendarValidationError } from "../calendar-store.js";
import { createCalendarSources } from "../calendar-router.js";
import { buildCalendar, CalendarRangeError } from "../calendar-view.js";
import { getServerTimezone } from "../triggers/timing.js";
import { toolFailure } from "../tool-results.js";
import {
  defineBridgeTool,
  registerBridgeToolDefinitions,
  type BridgeToolDefinition,
  type BridgeToolsMcpServer,
} from "../agent-tools-mcp/index.js";

const EVENT_FIELDS_COMPACT = {
  title: { type: "string" },
  allDay: { type: "boolean" },
  start: { type: "string" },
  end: { type: "string" },
  timezone: { type: "string" },
  repeat: {
    type: ["object", "null"],
    properties: {
      every: { type: "string", enum: ["day", "week", "month", "year"] },
      interval: { type: "number" },
      until: { type: "string" },
    },
    required: ["every"],
  },
  location: { type: ["string", "null"] },
  notes: { type: ["string", "null"] },
  taskId: { type: ["string", "null"] },
  externalId: { type: ["string", "null"] },
  source: { type: ["string", "null"] },
} as const;

const EVENT_FIELDS = {
  ...EVENT_FIELDS_COMPACT,
  allDay: { ...EVENT_FIELDS_COMPACT.allDay, description: "True for date-only start and inclusive end." },
  start: { ...EVENT_FIELDS_COMPACT.start, description: "ISO date-time with offset, or YYYY-MM-DD for all-day." },
  end: { ...EVENT_FIELDS_COMPACT.end, description: "Same format as start; defaults to one hour timed or one day all-day." },
  timezone: { ...EVENT_FIELDS_COMPACT.timezone, description: "IANA zone for recurring local times; defaults to the Bridge's zone." },
  repeat: {
    ...EVENT_FIELDS_COMPACT.repeat,
    description: "Null stops repeats.",
    properties: {
      ...EVENT_FIELDS_COMPACT.repeat.properties,
      interval: { ...EVENT_FIELDS_COMPACT.repeat.properties.interval, description: "Units between repeats; default 1." },
      until: { ...EVENT_FIELDS_COMPACT.repeat.properties.until, description: "Last allowed start date (YYYY-MM-DD)." },
    },
  },
  taskId: { ...EVENT_FIELDS_COMPACT.taskId, description: "Linked Bridge task." },
  externalId: { ...EVENT_FIELDS_COMPACT.externalId, description: "Unique source event ID, up to 512 characters." },
  source: { ...EVENT_FIELDS_COMPACT.source, description: "Short lowercase import source, e.g. outlook. Needs externalId; users can hide each source." },
} as const;

type CalendarEventFields = {
  title?: string;
  allDay?: boolean;
  start?: string;
  end?: string;
  timezone?: string;
  repeat?: { every: "day" | "week" | "month" | "year"; interval?: number; until?: string } | null;
  location?: string | null;
  notes?: string | null;
  taskId?: string | null;
  externalId?: string | null;
  source?: string | null;
};
type CalendarListArgs = { from: string; to: string; timezone?: string; includeRuns?: boolean };
type CalendarEventCreateArgs = CalendarEventFields & {
  events?: Array<CalendarEventFields & { title: string; start: string }>;
};
type CalendarEventUpdateArgs = CalendarEventFields & { eventId: string };
type CalendarEventDeleteArgs = { eventId?: string; eventIds?: string[] };

function calendarToolFailure(error: unknown) {
  if (error instanceof CalendarValidationError || error instanceof CalendarNotFoundError || error instanceof CalendarRangeError) {
    return toolFailure(error.message);
  }
  throw error;
}

const withDefaults = (event: unknown) => (isRecord(event) ? { allDay: false, timezone: getServerTimezone(), ...event } : event);

export function createCalendarToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  const store = ctx.calendarStore;
  if (!store) return [];
  const calendarCtx = { ...ctx, calendarStore: store };
  return [
    defineBridgeTool("calendar_list", {
      description: "Read the user's main calendar: Bridge events, checklist deadlines, task revisits and optional upcoming trigger runs.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "First date (YYYY-MM-DD)." },
          to: { type: "string", description: "Inclusive YYYY-MM-DD, up to 62 days after from." },
          timezone: { type: "string", description: "IANA zone of dates; default Bridge zone." },
          includeRuns: { type: "boolean", description: "Upcoming trigger runs; default false." },
        },
        required: ["from", "to"],
      },
      handler: async (args: CalendarListArgs) => {
        try {
          const calendar = buildCalendar(createCalendarSources(calendarCtx), {
            from: args.from, to: args.to, timezone: args.timezone ?? getServerTimezone(),
          });
          return args.includeRuns ? calendar : { ...calendar, items: calendar.items.filter((item) => item.kind !== "run"), runCounts: undefined };
        } catch (error) {
          return calendarToolFailure(error);
        }
      },
    }),
    defineBridgeTool("calendar_event_create", {
      description: `Add to the user's Bridge calendar. Pass one event's fields or events (max ${CALENDAR_MAX_BATCH}, all or none). A matching externalId updates in place: keep eventId, and keep taskId unless supplied. Reports created/updated/unchanged per event. No alerts; add a reminder if needed.`,
      parameters: {
        type: "object",
        properties: {
          ...EVENT_FIELDS,
          events: {
            type: "array",
            maxItems: CALENDAR_MAX_BATCH,
            description: "Each item takes the single-event fields above.",
            items: { type: "object", properties: EVENT_FIELDS_COMPACT, required: ["title", "start"] },
          },
        },
      },
      handler: async (args: CalendarEventCreateArgs) => {
        const { events, ...single } = args ?? {};
        try {
          if (events === undefined) {
            const [saved] = store.saveEvents([withDefaults(single)], "agent");
            return { success: true, result: saved.result, event: saved.event };
          }
          if (Object.keys(single).length) return toolFailure("Pass events or one event's fields, not both");
          const saved = store.saveEvents((events as unknown[]).map(withDefaults), "agent");
          const count = (result: string) => saved.filter((entry) => entry.result === result).length;
          return {
            success: true,
            created: count("created"),
            updated: count("updated"),
            unchanged: count("unchanged"),
            results: saved.map(({ result, event }) => ({ eventId: event.id, ...(event.externalId ? { externalId: event.externalId } : {}), result })),
          };
        } catch (error) {
          return calendarToolFailure(error);
        }
      },
    }),
    defineBridgeTool("calendar_event_update", {
      description: "Edit an event and all its repeats. Changing allDay requires start and end.",
      parameters: {
        type: "object",
        properties: { eventId: { type: "string", description: "ID from calendar_list." }, ...EVENT_FIELDS },
        required: ["eventId"],
      },
      handler: async (args: CalendarEventUpdateArgs) => {
        const { eventId, ...updates } = args ?? {};
        try {
          return { success: true, event: store.updateEvent(eventId, updates) };
        } catch (error) {
          return calendarToolFailure(error);
        }
      },
    }),
    defineBridgeTool("calendar_event_delete", {
      description: `Delete events and all their repeats. Only when the user asks or to remove events with an externalId no longer in the source calendar. Pass eventId or eventIds, not both (max ${CALENDAR_MAX_BATCH}). A batch reports deleted and missing IDs.`,
      parameters: {
        type: "object",
        properties: {
          eventId: { type: "string", description: "ID from calendar_list." },
          eventIds: { type: "array", maxItems: CALENDAR_MAX_BATCH, items: { type: "string" } },
        },
      },
      handler: async (args: CalendarEventDeleteArgs) => {
        try {
          if (args?.eventIds !== undefined) {
            if (args.eventId !== undefined) return toolFailure("Pass eventId or eventIds, not both");
            return { success: true, ...store.deleteEvents(args.eventIds) };
          }
          if (typeof args?.eventId !== "string" || !args.eventId) return toolFailure("Pass eventId or eventIds");
          store.deleteEvent(args.eventId);
          return { success: true };
        } catch (error) {
          return calendarToolFailure(error);
        }
      },
    }),
  ];
}

export function registerCalendarTools(
  server: BridgeToolsMcpServer,
  ctx: AppContext,
  options: { hiddenTools?: ReadonlySet<string> } = {},
): void {
  registerBridgeToolDefinitions(
    server,
    createCalendarToolDefinitions(ctx).filter((tool) => !options.hiddenTools?.has(tool.name)),
  );
}
