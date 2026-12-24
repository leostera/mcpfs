import type { CatalogPageResponse } from "../src/account/catalog/types";
import type {
  AgentInfo,
  AuditEntry,
  ConnectorTemplatesResponse,
  OAuthAppProvidersResponse,
  OAuthAppView,
  ServerInfo,
  SessionInfo,
  WorkspaceSummary,
} from "./api";
import { createSwrKeyedSlot, createSwrSlot } from "./swr-cache";

export const serversSwrCache = createSwrSlot<readonly ServerInfo[]>();
export const workspacesSwrCache = createSwrSlot<readonly WorkspaceSummary[]>();
export const devicesSwrCache = createSwrSlot<readonly SessionInfo[]>();
export const agentsSwrCache = createSwrSlot<readonly AgentInfo[]>();
export const activitySwrCache = createSwrSlot<readonly AuditEntry[]>();
export const connectorTemplatesSwrCache = createSwrSlot<ConnectorTemplatesResponse>();
export const catalogPagesSwrCache = createSwrKeyedSlot<CatalogPageResponse>();
export const oauthAppsSwrCache = createSwrSlot<readonly OAuthAppView[]>();
export const oauthAppProvidersSwrCache = createSwrSlot<OAuthAppProvidersResponse>();
