export const ACCOUNT_EVENT_TOPICS = [
  "resources",
  "workspaces",
  "servers",
  "agents",
  "sessions",
  "activity",
  "upstream",
  "elicitations",
] as const;

export type AccountEventTopic = (typeof ACCOUNT_EVENT_TOPICS)[number];

export interface ResourceChangedEvent {
  readonly type: "resource.changed";
  readonly topic: "resources";
  readonly at: string;
  readonly scope: "skills" | "workspace" | "upstream";
  readonly server?: string;
  readonly workspace?: string;
  readonly path: string;
  readonly uri: string;
  readonly effect: "created" | "updated" | "deleted";
  readonly revision?: string;
  readonly previousRevision?: string;
  readonly commit?: string;
}

export interface WorkspaceChangedEvent {
  readonly type: "workspace.changed";
  readonly topic: "workspaces";
  readonly at: string;
  readonly workspace: string;
  readonly effect: "created" | "deleted";
}

export interface ServerChangedEvent {
  readonly type: "server.changed";
  readonly topic: "servers";
  readonly at: string;
  readonly server?: string;
  readonly effect: "upserted" | "deleted" | "synced" | "oauth_updated";
}

export interface AgentChangedEvent {
  readonly type: "agent.changed";
  readonly topic: "agents";
  readonly at: string;
  readonly agentId?: string;
  readonly effect: "created" | "updated" | "deleted" | "run_completed";
}

export interface SessionChangedEvent {
  readonly type: "session.changed";
  readonly topic: "sessions";
  readonly at: string;
  readonly deviceId?: string;
  readonly effect: "created" | "revoked" | "revoked_all";
}

export interface ActivityRecordedEvent {
  readonly type: "activity.recorded";
  readonly topic: "activity";
  readonly at: string;
  readonly server: string;
  readonly tool: string;
  readonly status: "ok" | "error";
}

export interface UpstreamWebhookEvent {
  readonly type: "upstream.event";
  readonly topic: "upstream";
  readonly at: string;
  readonly server: string;
  readonly subscriptionId: string;
  readonly eventType: string;
  readonly deliveryId?: string;
  readonly uri?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type ElicitationAccountEvent =
  | {
      readonly type: "elicitation.requested";
      readonly topic: "elicitations";
      readonly at: string;
      readonly id: string;
      readonly server: string;
      readonly tool: string;
      readonly mode: "form" | "url";
      readonly message: string;
      readonly requestedSchema?: Record<string, unknown>;
      readonly url?: string;
      readonly expiresAt: string;
    }
  | {
      readonly type: "elicitation.resolved";
      readonly topic: "elicitations";
      readonly at: string;
      readonly id: string;
      readonly server: string;
      readonly tool: string;
      readonly action: "accept" | "decline" | "cancel" | "timeout";
    };

export type AccountEvent =
  | ResourceChangedEvent
  | WorkspaceChangedEvent
  | ServerChangedEvent
  | AgentChangedEvent
  | SessionChangedEvent
  | ActivityRecordedEvent
  | UpstreamWebhookEvent
  | ElicitationAccountEvent;

export interface WsServerHelloMessage {
  readonly type: "hello";
  readonly version: 1;
  readonly topics: readonly AccountEventTopic[];
  readonly serverTime: string;
}

export interface WsServerSubscribedMessage {
  readonly type: "subscribed";
  readonly topics: readonly AccountEventTopic[];
}

export interface WsServerPongMessage {
  readonly type: "pong";
  readonly serverTime: string;
}

export interface WsServerErrorMessage {
  readonly type: "error";
  readonly code: string;
  readonly message: string;
}

export type WsServerMessage =
  | AccountEvent
  | WsServerHelloMessage
  | WsServerSubscribedMessage
  | WsServerPongMessage
  | WsServerErrorMessage;
