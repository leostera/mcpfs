import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, pageToken, resourceId } from "./preset.js";

const tasklistId = z.union([resourceId, z.literal("@default")]);

const service = {
  host: "tasks.googleapis.com",
  reference: "/workspace/tasks/reference/rest",
  badge: "GT",
  color: "#1a73e8",
} as const;

export const tasks = googlePreset(service, {
  id: "google-tasks",
  title: "Google Tasks",
  description: "Read task lists and their tasks.",
  scope: "tasks.readonly",
  access: "read",
  tools: [
    defineConnectorTool({
      name: "list_task_lists",
      description: "List the signed-in user's task lists.",
      schema: z.object({ maxResults: z.number().int().min(1).max(1000).optional(), pageToken }).strict(),
      idempotent: true,
      run: (api, { maxResults, pageToken }) => api.request("GET", "/tasks/v1/users/@me/lists", {
        query: { maxResults: String(maxResults ?? 20), pageToken },
      }),
    }),
    defineConnectorTool({
      name: "list_tasks",
      description: "List tasks in a task list. Use @default for the default list.",
      schema: z.object({ tasklistId, maxResults: z.number().int().min(1).max(100).optional(), pageToken }).strict(),
      idempotent: true,
      run: (api, { tasklistId, maxResults, pageToken }) => api.request("GET", `/tasks/v1/lists/${encodeURIComponent(tasklistId)}/tasks`, {
        query: { maxResults: String(maxResults ?? 20), pageToken },
      }),
    }),
  ],
});

export const tasksWrite = googlePreset(service, {
  id: "google-tasks-write",
  title: "Google Tasks Write",
  description: "Add tasks to a task list.",
  scope: "tasks",
  access: "write",
  tools: [
    defineConnectorTool({
      name: "create_task",
      description: "Add a task, optionally with notes.",
      schema: z.object({ tasklistId, title: z.string().min(1).max(1024), notes: z.string().max(8192).optional() }).strict(),
      idempotent: false,
      run: (api, { tasklistId, title, notes }) => api.request("POST", `/tasks/v1/lists/${encodeURIComponent(tasklistId)}/tasks`, {
        body: { title, notes },
      }),
    }),
  ],
});
