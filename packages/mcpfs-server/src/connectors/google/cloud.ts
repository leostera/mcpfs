import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, pageToken } from "./preset.js";

// Service Usage identifies consumers by project NUMBER, not a display name/URL.
// Use the same explicit numeric identifier across both presets.
const projectNumber = z.string().regex(/^[1-9][0-9]{0,31}$/, "Expected a numeric Google Cloud project number");
const serviceName = z.string().max(128).regex(/^[a-z][a-z0-9-]{0,62}\.googleapis\.com$/, "Expected a Google API service name, e.g. docs.googleapis.com");
const operationId = z.string().min(1).max(256).regex(/^(?!\.{1,2}$)[a-zA-Z0-9._~-]+$/, "Expected the ID after operations/ in the enable response");
const service = {
  host: "serviceusage.googleapis.com",
  reference: "/",
  category: "cloud",
  badge: "GC",
  color: "#4285f4",
} as const;

export const cloudProjects = {
  ...googlePreset({ ...service, host: "cloudresourcemanager.googleapis.com" }, {
    id: "google-cloud-projects",
    title: "Google Cloud Projects",
    description: "Read a known project's metadata and direct IAM policy. Does not modify the project or OAuth app.",
    scope: "cloud-platform.read-only",
    access: "read",
    tools: [
      defineConnectorTool({
        name: "get_project",
        description: "Read project metadata by project number (not the project display name).",
        schema: z.object({ projectNumber }).strict(),
        idempotent: true,
        run: (api, { projectNumber }) => api.request("GET", `/v3/projects/${projectNumber}`),
      }),
      defineConnectorTool({
        name: "get_project_iam_policy",
        description: "Read the project's direct IAM bindings, including conditions. Not inherited policies or effective access.",
        schema: z.object({ projectNumber }).strict(),
        // Google's read method uses POST; it does not mutate IAM.
        idempotent: true,
        run: (api, { projectNumber }) => api.request("POST", `/v3/projects/${projectNumber}:getIamPolicy`, {
          body: { options: { requestedPolicyVersion: 3 } },
        }),
      }),
    ],
  }),
  reference: "https://docs.cloud.google.com/resource-manager/reference/rest/v3/projects",
};

export const cloudServices = {
  ...googlePreset(service, {
    id: "google-cloud-services",
    title: "Google Cloud APIs",
    description: "Read enabled APIs and individual API status for a known Google Cloud project.",
    scope: "cloud-platform.read-only",
    access: "read",
    tools: [
      defineConnectorTool({
        name: "list_services",
        description: "List APIs in a project, enabled by default. Follow nextPageToken explicitly for further pages.",
        schema: z.object({
          projectNumber, state: z.enum(["ENABLED", "DISABLED", "ALL"]).optional(),
          pageSize: z.number().int().min(1).max(200).optional(), pageToken,
        }).strict(),
        idempotent: true,
        run: (api, { projectNumber, state, pageSize, pageToken }) => api.request("GET", `/v1/projects/${projectNumber}/services`, {
          query: { filter: state === "ALL" ? undefined : `state:${state ?? "ENABLED"}`, pageSize: String(pageSize ?? 50), pageToken },
        }),
      }),
      defineConnectorTool({
        name: "get_service",
        description: "Read one Google API's configuration and enabled/disabled state for a project.",
        schema: z.object({ projectNumber, serviceName }).strict(),
        idempotent: true,
        run: (api, { projectNumber, serviceName }) => api.request("GET", `/v1/projects/${projectNumber}/services/${serviceName}`),
      }),
    ],
  }),
  reference: "https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services",
};

export const cloudServicesWrite = {
  ...googlePreset(service, {
    id: "google-cloud-services-write",
    title: "Google Cloud Enable APIs",
    description: "Opt in to enabling Google APIs. Requires Service Usage enable permission; enabling APIs can have billing/security implications.",
    // Discovery permits this narrower service-management grant; don't ask for
    // cloud-platform merely because this is a Cloud connector.
    scope: "service.management",
    access: "write",
    tools: [
      defineConnectorTool({
        name: "enable_service",
        description: "Enable one Google API after owner approval. confirm must be true. Returns an operation; do not blindly retry an ambiguous response.",
        schema: z.object({
          projectNumber, serviceName,
          confirm: z.literal(true).describe("Assert that the owner approved enabling this API in this project, including billing/security implications."),
        }).strict(),
        idempotent: false,
        run: (api, { projectNumber, serviceName }) => api.request("POST", `/v1/projects/${projectNumber}/services/${serviceName}:enable`, { body: {} }),
      }),
      defineConnectorTool({
        name: "get_operation",
        description: "Read an enable operation's status. Pass only the ID after operations/ from enable_service; done may include an error, not success.",
        schema: z.object({ operationId }).strict(),
        idempotent: true,
        run: (api, { operationId }) => api.request("GET", `/v1/operations/${encodeURIComponent(operationId)}`),
      }),
    ],
  }),
  reference: "https://docs.cloud.google.com/service-usage/docs/reference/rest/v1/services/enable",
};
