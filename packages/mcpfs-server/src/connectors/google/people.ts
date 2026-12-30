import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, pageToken, resourceId } from "./preset.js";

const personFields = "names,emailAddresses";

const service = {
  host: "people.googleapis.com",
  reference: "/people/api/rest",
  badge: "PE",
  color: "#1a73e8",
  category: "comms",
} as const;

export const people = googlePreset(service, {
  id: "google-people",
  title: "Google People",
  description: "Read names and email addresses from your Google contacts.",
  scope: "contacts.readonly",
  access: "read",
  tools: [
    defineConnectorTool({
      name: "list_contacts",
      description: "List contacts for the signed-in user.",
      schema: z.object({ pageSize: z.number().int().min(1).max(1000).optional(), pageToken }).strict(),
      idempotent: true,
      run: (api, input) => api.request("GET", "/v1/people/me/connections", {
        query: { personFields, pageSize: String(input.pageSize ?? 20), pageToken: input.pageToken },
      }),
    }),
    defineConnectorTool({
      name: "get_contact",
      description: "Read a contact by ID (the part after people/ in its resourceName).",
      schema: z.object({ personId: resourceId }).strict(),
      idempotent: true,
      run: (api, { personId }) => api.request("GET", `/v1/people/${encodeURIComponent(personId)}`, { query: { personFields } }),
    }),
  ],
});

export const peopleWrite = googlePreset(service, {
  id: "google-people-write",
  title: "Google People Write",
  description: "Create Google contacts.",
  scope: "contacts",
  access: "write",
  tools: [
    defineConnectorTool({
      name: "create_contact",
      description: "Create a contact with a name and optional email address.",
      schema: z.object({
        givenName: z.string().min(1).max(256),
        familyName: z.string().min(1).max(256).optional(),
        email: z.email().optional(),
      }).strict(),
      idempotent: false,
      run: (api, { givenName, familyName, email }) => api.request("POST", "/v1/people:createContact", {
        query: { personFields },
        body: { names: [{ givenName, familyName }], ...(email ? { emailAddresses: [{ value: email }] } : {}) },
      }),
    }),
  ],
});
