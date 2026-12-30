import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, pageToken } from "./preset.js";

const calendarId = z.string().min(1).max(256).regex(/^(?!\.{1,2}$)[^/\\?#\s]+$/).optional().describe("Default 'primary'.");
const timestamp = z.iso.datetime({ offset: true }).max(64).regex(/T\d{2}:\d{2}:\d{2}/, "RFC3339 timestamps require seconds");
const eventBoundary = z.union([z.iso.date(), timestamp]);

function eventDateTime(value: string) {
  return value.includes("T") ? { dateTime: value } : { date: value };
}

// events.list ignores fractional seconds on both query bounds.
function listBoundSeconds(timestamp: string): number {
  return Math.floor(Date.parse(timestamp) / 1000);
}

const service = {
  host: "www.googleapis.com",
  reference: "/workspace/calendar/api/v3/reference",
  badge: "GC",
  color: "#4285f4",
  logo: "google-calendar.svg",
} as const;

export const calendar = googlePreset(service, {
  id: "google-calendar",
  title: "Google Calendar",
  description: "List calendars and read their events.",
  scope: "calendar.readonly",
  access: "read",
  tools: [
    defineConnectorTool({
      name: "list_calendars",
      description: "List Google Calendars accessible by the signed-in account.",
      schema: z.object({ pageToken }).strict(),
      idempotent: true,
      run: (api, input) => api.request("GET", "/calendar/v3/users/me/calendarList", { query: input }),
    }),
    defineConnectorTool({
      name: "list_events",
      description: "List events on a Google Calendar within a time range.",
      schema: z
        .object({
          pageToken,
          calendarId,
          timeMin: timestamp.optional().describe("RFC3339 lower bound."),
          timeMax: timestamp.optional().describe("RFC3339 upper bound."),
          query: z.string().max(256).optional().describe("Free text search."),
          maxResults: z.number().int().min(1).max(100).optional().describe("Default 20."),
        })
        .strict()
        .refine(({ timeMin, timeMax }) => !timeMin || !timeMax || listBoundSeconds(timeMin) < listBoundSeconds(timeMax),
          "timeMax must follow timeMin at whole-second precision"),
      idempotent: true,
      run: (api, input) =>
        api.request(
          "GET",
          `/calendar/v3/calendars/${encodeURIComponent(input.calendarId ?? "primary")}/events`,
          {
            query: {
              pageToken: input.pageToken,
              singleEvents: "true",
              orderBy: "startTime",
              timeMin: input.timeMin,
              timeMax: input.timeMax,
              q: input.query,
              maxResults: String(input.maxResults ?? 20),
            },
          },
        ),
    }),
  ],
});

export const calendarWrite = googlePreset(service, {
  id: "google-calendar-write",
  title: "Google Calendar Write",
  description: "Create events on a calendar you can edit.",
  scope: "calendar.events",
  access: "write",
  tools: [
    defineConnectorTool({
      name: "create_event",
      description: "Create a new Google Calendar event.",
      schema: z
        .object({
          calendarId,
          summary: z.string().min(1).max(512),
          description: z.string().max(8192).optional(),
          location: z.string().max(512).optional(),
          startIso: eventBoundary.describe("Inclusive start: YYYY-MM-DD for all-day events, or an RFC3339 timestamp with offset."),
          endIso: eventBoundary.describe("Exclusive end, in the same format as startIso. For one all-day event, use the next date."),
          attendees: z.array(z.string().email()).max(50).optional(),
        })
        .strict()
        .refine(({ startIso, endIso }) => startIso.includes("T") === endIso.includes("T"), "Use two dates or two timestamps")
        .refine(({ startIso, endIso }) => Date.parse(startIso) < Date.parse(endIso), "Event end must follow start"),
      idempotent: false,
      run: (api, input) =>
        api.request(
          "POST",
          `/calendar/v3/calendars/${encodeURIComponent(input.calendarId ?? "primary")}/events`,
          {
            body: {
              summary: input.summary,
              ...(input.description ? { description: input.description } : {}),
              ...(input.location ? { location: input.location } : {}),
              start: eventDateTime(input.startIso),
              end: eventDateTime(input.endIso),
              ...(input.attendees ? { attendees: input.attendees.map((email) => ({ email })) } : {}),
            },
          },
        ),
    }),
  ],
});
