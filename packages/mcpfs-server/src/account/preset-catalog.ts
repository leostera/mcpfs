import { parseConnectorConfigJson } from "../connectors/config.js";
import { listConnectorMcpTools } from "../connectors/registry.js";
import { findConnectorTemplate } from "../connectors/templates.js";
import { queryToolCatalogRows, readServerRows, resolveEffectiveServerStatus, upsertServerToolCatalogAtomic } from "./store.js";

/** Prune cached operations removed from a fixed preset before exposing search or describe. */
export function reconcilePresetCatalog(storage: DurableObjectStorage): void {
  const changes = [];
  for (const row of readServerRows(storage.sql)) {
    if (row.kind !== "oauth_api") continue;
    const config = parseConnectorConfigJson(row.connector_config_json);
    if (!config || !findConnectorTemplate(config.templateId)?.access) continue;
    const status = resolveEffectiveServerStatus(row);
    if (status === "needs_client" || status === "needs_sign_in") continue;
    const cached = queryToolCatalogRows(storage.sql, [row.name]);
    // Search can surface cached tools during a transient error; reconcile those too.
    if (!cached.length && status !== "ready") continue;
    const tools = listConnectorMcpTools(config);
    const matches = tools.length === cached.length && tools.every(tool => cached.some(c =>
      c.tool_name === tool.name && c.description === (tool.description ?? "") &&
      c.input_schema_json === JSON.stringify(tool.inputSchema) &&
      c.output_schema_json === (tool.outputSchema ? JSON.stringify(tool.outputSchema) : null)));
    if (!matches) changes.push({ name: row.name, url: config.apiOrigin, tools });
  }
  upsertServerToolCatalogAtomic(storage, changes, new Date().toISOString());
}
