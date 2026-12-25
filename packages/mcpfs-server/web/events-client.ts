import type { AccountEvent } from "../src/account/mcp/ws-events-types";
import {
  activitySwrCache,
  agentsSwrCache,
  devicesSwrCache,
  serversSwrCache,
  workspacesSwrCache,
} from "./cache-slots";

export type { AccountEvent };

const WS_PING_INTERVAL_MS = 30_000;
const WS_RECONNECT_INITIAL_MS = 1_000;
const WS_RECONNECT_MAX_MS = 30_000;
const WS_CLOSE_SESSION_REVOKED = 4401;

type EventListener = (event: AccountEvent) => void;

const listeners = new Set<EventListener>();

export function subscribeAccountEvents(listener: EventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isAccountEvent(raw: unknown): raw is AccountEvent {
  if (typeof raw !== "object" || raw === null || !("type" in raw) || !("topic" in raw)) {
    return false;
  }
  const eventType = raw.type;
  const eventTopic = raw.topic;
  if (typeof eventType !== "string" || typeof eventTopic !== "string") return false;
  return (
    eventType === "resource.changed" ||
    eventType === "workspace.changed" ||
    eventType === "server.changed" ||
    eventType === "agent.changed" ||
    eventType === "session.changed" ||
    eventType === "activity.recorded" ||
    eventType === "upstream.event"
  );
}

function invalidateSwrForEvent(event: AccountEvent): void {
  switch (event.topic) {
    case "servers":
      serversSwrCache.clear();
      break;
    case "workspaces":
      workspacesSwrCache.clear();
      break;
    case "sessions":
      devicesSwrCache.clear();
      break;
    case "agents":
      agentsSwrCache.clear();
      break;
    case "activity":
      activitySwrCache.clear();
      break;
    case "resources":
      if (event.scope === "workspace") {
        workspacesSwrCache.clear();
      }
      break;
  }
}

// Plain "ping" hits the DO WebSocket auto-response without waking hibernation.
function startHibernatingPingLoop(ws: WebSocket): number {
  return window.setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send("ping");
    }
  }, WS_PING_INTERVAL_MS);
}

export interface AccountEventStreamOptions {
  readonly onEvent?: (event: AccountEvent) => void;
  readonly onSessionRevoked?: () => void;
}

export function startAccountEventStream(options: AccountEventStreamOptions = {}): () => void {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") {
    return () => {};
  }

  let closed = false;
  let socket: WebSocket | null = null;
  let pingTimer: number | null = null;
  let reconnectTimer: number | null = null;
  let backoffMs = WS_RECONNECT_INITIAL_MS;

  const clearTimers = () => {
    if (pingTimer !== null) {
      window.clearInterval(pingTimer);
      pingTimer = null;
    }
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== null) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, WS_RECONNECT_MAX_MS);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (closed) return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/api/events`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.addEventListener("open", () => {
      if (closed || socket !== ws) return;
      backoffMs = WS_RECONNECT_INITIAL_MS;
      clearTimers();
      pingTimer = startHibernatingPingLoop(ws);
    });

    ws.addEventListener("message", (msgEvent) => {
      if (typeof msgEvent.data !== "string" || msgEvent.data === "pong") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(msgEvent.data);
      } catch {
        return;
      }
      if (!isAccountEvent(parsed)) return;
      invalidateSwrForEvent(parsed);
      options.onEvent?.(parsed);
      for (const listener of listeners) {
        try {
          listener(parsed);
        } catch {
          // Isolate subscriber errors.
        }
      }
    });

    ws.addEventListener("close", (closeEvent) => {
      if (socket === ws) {
        socket = null;
      }
      clearTimers();
      if (closed) return;
      if (closeEvent.code === WS_CLOSE_SESSION_REVOKED) {
        closed = true;
        options.onSessionRevoked?.();
        return;
      }
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });
  };

  const handleWake = () => {
    if (closed) return;
    if (document.visibilityState === "hidden") return;
    if (!socket || socket.readyState === WebSocket.CLOSED) {
      clearTimers();
      backoffMs = WS_RECONNECT_INITIAL_MS;
      connect();
    }
  };

  window.addEventListener("online", handleWake);
  document.addEventListener("visibilitychange", handleWake);
  connect();

  return () => {
    closed = true;
    clearTimers();
    window.removeEventListener("online", handleWake);
    document.removeEventListener("visibilitychange", handleWake);
    if (socket) {
      try {
        socket.close(1000, "Client unmounted");
      } catch {
        // Ignore already-closed socket.
      }
      socket = null;
    }
  };
}
