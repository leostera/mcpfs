import { useCallback, useEffect, useRef, useState } from "react";
import type { AccountEvent } from "../src/account/mcp/ws-events-types";
import {
  validateIncomingSourceName,
  validateOptionalCallbackUrl,
  type EventSubscriptionView,
  type IncomingWebhookSourcesResponse,
  type IncomingWebhookSourceView,
  type PublicWebhookView,
  type ServerEventsSetupResponse,
  type ServerEventsStatus,
  type ServerEventsTestResponse,
  type UpstreamSep3415View,
} from "./events-setup-model";

export type EventsApiRequester = <T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
) => Promise<T>;

export interface RevealedWebhookState {
  readonly webhook: PublicWebhookView;
  readonly secret: string;
}

export interface RevealedSubscriptionSecretState {
  readonly subscription: EventSubscriptionView;
  readonly secret: string;
}

export interface UseServerEventsPanelParams {
  readonly serverName: string;
  readonly serverLabel?: string;
  readonly onSignedOut?: () => void;
  readonly onNotify?: (message: string) => void;
  readonly request: EventsApiRequester;
  readonly isUnauthorizedError: (err: unknown) => boolean;
  readonly subscribeEvents: (listener: (event: AccountEvent) => void) => () => void;
}

export interface ServerEventsSetupActionOptions {
  readonly mode?: "auto" | "sep3415" | "webhook";
  readonly createNewWebhook?: boolean;
  readonly callbackUrl?: string;
  readonly callbackLabel?: string;
}

export interface UseServerEventsPanelResult {
  readonly status: ServerEventsStatus | null;
  readonly loading: boolean;
  readonly busy: string | null;
  readonly error: string | null;
  readonly setError: (next: string | null) => void;
  readonly revealedWebhook: RevealedWebhookState | null;
  readonly revealedSubSecret: RevealedSubscriptionSecretState | null;
  readonly callbackUrl: string;
  readonly setCallbackUrl: (next: string) => void;
  readonly callbackLabel: string;
  readonly setCallbackLabel: (next: string) => void;
  readonly confirmDeleteWebhookId: string | null;
  readonly setConfirmDeleteWebhookId: (next: string | null) => void;
  readonly lastTestBanner: string | null;
  readonly loadStatus: () => Promise<void>;
  readonly handleSetup: (opts?: ServerEventsSetupActionOptions) => Promise<void>;
  readonly handleForwardSubmit: () => Promise<void>;
  readonly handleSendTest: () => Promise<void>;
  readonly handleDeleteWebhook: (id: string) => Promise<void>;
  readonly handleRotateWebhookSecret: (id: string) => Promise<void>;
  readonly handleDeleteOutboundSub: (id: string) => Promise<void>;
}

/**
 * Manages per-server event/webhook status, one-step setup, one-time secret
 * reveal state, and live updates. Parent callbacks are held in refs so parent
 * re-renders (e.g. toast mount/dismiss) never wipe revealed one-time secrets
 * or trigger redundant fetches; state resets strictly when `serverName` changes.
 */
export function useServerEventsPanel({
  serverName,
  serverLabel,
  onSignedOut,
  onNotify,
  request,
  isUnauthorizedError,
  subscribeEvents,
}: UseServerEventsPanelParams): UseServerEventsPanelResult {
  const [status, setStatus] = useState<ServerEventsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealedWebhook, setRevealedWebhook] = useState<RevealedWebhookState | null>(null);
  const [revealedSubSecret, setRevealedSubSecret] =
    useState<RevealedSubscriptionSecretState | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [callbackLabel, setCallbackLabel] = useState("");
  const [confirmDeleteWebhookId, setConfirmDeleteWebhookId] = useState<string | null>(null);
  const [lastTestBanner, setLastTestBanner] = useState<string | null>(null);

  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const requestRef = useRef(request);
  requestRef.current = request;
  const isUnauthorizedRef = useRef(isUnauthorizedError);
  isUnauthorizedRef.current = isUnauthorizedError;
  const subscribeEventsRef = useRef(subscribeEvents);
  subscribeEventsRef.current = subscribeEvents;
  const serverLabelRef = useRef(serverLabel);
  serverLabelRef.current = serverLabel;
  const activeServerRef = useRef(serverName);
  activeServerRef.current = serverName;
  const loadSeqRef = useRef(0);

  const loadStatus = useCallback(async () => {
    const reqSeq = ++loadSeqRef.current;
    const targetServer = serverName;
    setLoading(true);
    setError(null);
    try {
      const res = await requestRef.current<ServerEventsStatus>(
        "GET",
        `/api/servers/${encodeURIComponent(targetServer)}/events`,
      );
      if (reqSeq !== loadSeqRef.current || activeServerRef.current !== targetServer) return;
      setStatus(res);
    } catch (err) {
      if (reqSeq !== loadSeqRef.current || activeServerRef.current !== targetServer) return;
      if (isUnauthorizedRef.current(err)) {
        onSignedOutRef.current?.();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load event status");
    } finally {
      if (reqSeq === loadSeqRef.current && activeServerRef.current === targetServer) {
        setLoading(false);
      }
    }
  }, [serverName]);

  // Reset per-server state and fetch ONLY when `serverName` changes.
  useEffect(() => {
    setStatus(null);
    setError(null);
    setBusy(null);
    setRevealedWebhook(null);
    setRevealedSubSecret(null);
    setConfirmDeleteWebhookId(null);
    setLastTestBanner(null);
    setCallbackUrl("");
    setCallbackLabel("");
    void loadStatus();
  }, [serverName, loadStatus]);

  useEffect(() => {
    return subscribeEventsRef.current((event) => {
      if (event.type === "upstream.event" && event.server === serverName) {
        void loadStatus();
      }
    });
  }, [serverName, loadStatus]);

  const handleSetup = useCallback(
    async (opts?: ServerEventsSetupActionOptions) => {
      const targetServer = serverName;
      const actionKey = opts?.callbackUrl ? "forward" : "setup";
      setBusy(actionKey);
      setError(null);
      setLastTestBanner(null);
      try {
        const payload: Record<string, unknown> = {
          mode: opts?.mode ?? "auto",
          ...(opts?.createNewWebhook ? { createNewWebhook: true } : {}),
          ...(opts?.callbackUrl ? { callbackUrl: opts.callbackUrl } : {}),
          ...(opts?.callbackLabel ? { callbackLabel: opts.callbackLabel } : {}),
        };
        const res = await requestRef.current<ServerEventsSetupResponse>(
          "POST",
          `/api/servers/${encodeURIComponent(targetServer)}/events/setup`,
          payload,
        );
        if (activeServerRef.current !== targetServer) return;
        setStatus(res);
        if (res.webhook && res.webhookSecret) {
          setRevealedWebhook({ webhook: res.webhook, secret: res.webhookSecret });
        }
        if (res.eventSubscription?.secret) {
          setRevealedSubSecret({
            subscription: res.eventSubscription,
            secret: res.eventSubscription.secret,
          });
        }
        const label = serverLabelRef.current ?? targetServer;
        if (opts?.callbackUrl) {
          setCallbackUrl("");
          setCallbackLabel("");
          onNotifyRef.current?.(`Subscribed ${opts.callbackUrl} to ${label} events`);
        } else if (res.mode === "sep3415_upstream") {
          onNotifyRef.current?.(`MCP events active for ${label}`);
        } else if (res.created) {
          onNotifyRef.current?.(`Created signed webhook for ${label}`);
        } else {
          onNotifyRef.current?.(`Events already configured for ${label}`);
        }
      } catch (err) {
        if (activeServerRef.current !== targetServer) return;
        if (isUnauthorizedRef.current(err)) {
          onSignedOutRef.current?.();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to set up events");
      } finally {
        if (activeServerRef.current === targetServer) {
          setBusy(null);
        }
      }
    },
    [serverName],
  );

  const handleForwardSubmit = useCallback(async () => {
    const validationErr = validateOptionalCallbackUrl(callbackUrl);
    if (validationErr || !callbackUrl.trim()) {
      setError(validationErr ?? "Enter an https:// webhook callback URL.");
      return;
    }
    await handleSetup({
      callbackUrl: callbackUrl.trim(),
      ...(callbackLabel.trim() ? { callbackLabel: callbackLabel.trim() } : {}),
    });
  }, [callbackUrl, callbackLabel, handleSetup]);

  const handleSendTest = useCallback(async () => {
    const targetServer = serverName;
    setBusy("test");
    setError(null);
    setLastTestBanner(null);
    try {
      const res = await requestRef.current<ServerEventsTestResponse>(
        "POST",
        `/api/servers/${encodeURIComponent(targetServer)}/events/test`,
      );
      if (activeServerRef.current !== targetServer) return;
      setLastTestBanner(`Sent test event #${res.seq} (${res.eventType})`);
      onNotifyRef.current?.(`Sent test event for ${serverLabelRef.current ?? targetServer}`);
      await loadStatus();
    } catch (err) {
      if (activeServerRef.current !== targetServer) return;
      if (isUnauthorizedRef.current(err)) {
        onSignedOutRef.current?.();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to send test event");
    } finally {
      if (activeServerRef.current === targetServer) {
        setBusy(null);
      }
    }
  }, [serverName, loadStatus]);

  const handleDeleteWebhook = useCallback(
    async (id: string) => {
      const targetServer = serverName;
      setBusy(`del-wh:${id}`);
      setError(null);
      try {
        await requestRef.current("DELETE", `/api/webhooks/${encodeURIComponent(id)}`);
        if (activeServerRef.current !== targetServer) return;
        setRevealedWebhook((prev) => (prev?.webhook.id === id ? null : prev));
        setConfirmDeleteWebhookId(null);
        onNotifyRef.current?.("Removed webhook");
        await loadStatus();
      } catch (err) {
        if (activeServerRef.current !== targetServer) return;
        if (isUnauthorizedRef.current(err)) {
          onSignedOutRef.current?.();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to remove webhook");
      } finally {
        if (activeServerRef.current === targetServer) {
          setBusy(null);
        }
      }
    },
    [serverName, loadStatus],
  );

  const handleRotateWebhookSecret = useCallback(
    async (id: string) => {
      const targetServer = serverName;
      setBusy(`rotate-wh:${id}`);
      setError(null);
      try {
        const res = await requestRef.current<{
          readonly webhook: PublicWebhookView;
          readonly webhookSecret: string;
        }>("POST", `/api/webhooks/${encodeURIComponent(id)}/secret`, {});
        if (activeServerRef.current !== targetServer) return;
        setRevealedWebhook({ webhook: res.webhook, secret: res.webhookSecret });
        onNotifyRef.current?.("Rotated signing secret — copy it now, it is shown once");
        await loadStatus();
      } catch (err) {
        if (activeServerRef.current !== targetServer) return;
        if (isUnauthorizedRef.current(err)) {
          onSignedOutRef.current?.();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to rotate webhook secret");
      } finally {
        if (activeServerRef.current === targetServer) {
          setBusy(null);
        }
      }
    },
    [serverName, loadStatus],
  );

  const handleDeleteOutboundSub = useCallback(
    async (id: string) => {
      const targetServer = serverName;
      setBusy(`del-sub:${id}`);
      setError(null);
      try {
        await requestRef.current("DELETE", `/api/events/subscriptions/${encodeURIComponent(id)}`);
        if (activeServerRef.current !== targetServer) return;
        setRevealedSubSecret((prev) => (prev?.subscription.id === id ? null : prev));
        onNotifyRef.current?.("Removed outbound subscription");
        await loadStatus();
      } catch (err) {
        if (activeServerRef.current !== targetServer) return;
        if (isUnauthorizedRef.current(err)) {
          onSignedOutRef.current?.();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to remove subscription");
      } finally {
        if (activeServerRef.current === targetServer) {
          setBusy(null);
        }
      }
    },
    [serverName, loadStatus],
  );

  return {
    status,
    loading,
    busy,
    error,
    setError,
    revealedWebhook,
    revealedSubSecret,
    callbackUrl,
    setCallbackUrl,
    callbackLabel,
    setCallbackLabel,
    confirmDeleteWebhookId,
    setConfirmDeleteWebhookId,
    lastTestBanner,
    loadStatus,
    handleSetup,
    handleForwardSubmit,
    handleSendTest,
    handleDeleteWebhook,
    handleRotateWebhookSecret,
    handleDeleteOutboundSub,
  };
}

export interface UseSettingsWebhooksParams {
  readonly onSignedOut: () => void;
  readonly onNotify: (message: string) => void;
  readonly request: EventsApiRequester;
  readonly isUnauthorizedError: (err: unknown) => boolean;
}

export interface UseSettingsWebhooksResult {
  readonly sources: readonly IncomingWebhookSourceView[];
  readonly serverWebhooks: readonly PublicWebhookView[];
  readonly upstreamSubs: readonly UpstreamSep3415View[];
  readonly outboundSubs: readonly EventSubscriptionView[];
  readonly loading: boolean;
  readonly sourceName: string;
  readonly setSourceName: (next: string) => void;
  readonly busy: string | null;
  readonly error: string | null;
  readonly setError: (next: string | null) => void;
  readonly revealedSource: IncomingWebhookSourceView | null;
  readonly loadAll: () => Promise<void>;
  readonly handleCreateSource: () => Promise<void>;
  readonly handleTestSource: (source: IncomingWebhookSourceView) => Promise<void>;
  readonly handleRevokeSource: (source: IncomingWebhookSourceView) => Promise<void>;
  readonly handleDeleteServerWebhook: (id: string) => Promise<void>;
  readonly handleRotateServerWebhookSecret: (id: string) => Promise<void>;
  readonly revealedServerWebhook: RevealedWebhookState | null;
  readonly handleDeleteOutboundSub: (id: string) => Promise<void>;
}

/**
 * Loads and manages webhook sources & subscriptions for SettingsPage.
 * Keeps callbacks in refs so shell re-renders never trigger redundant fetch bursts,
 * and propagates 401/errors via Promise.allSettled instead of swallowing failures.
 */
export function useSettingsWebhooks({
  onSignedOut,
  onNotify,
  request,
  isUnauthorizedError,
}: UseSettingsWebhooksParams): UseSettingsWebhooksResult {
  const [sources, setSources] = useState<readonly IncomingWebhookSourceView[]>([]);
  const [serverWebhooks, setServerWebhooks] = useState<readonly PublicWebhookView[]>([]);
  const [upstreamSubs, setUpstreamSubs] = useState<readonly UpstreamSep3415View[]>([]);
  const [outboundSubs, setOutboundSubs] = useState<readonly EventSubscriptionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [sourceName, setSourceName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealedSource, setRevealedSource] = useState<IncomingWebhookSourceView | null>(null);
  const [revealedServerWebhook, setRevealedServerWebhook] = useState<RevealedWebhookState | null>(
    null,
  );

  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const requestRef = useRef(request);
  requestRef.current = request;
  const isUnauthorizedRef = useRef(isUnauthorizedError);
  isUnauthorizedRef.current = isUnauthorizedError;

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [sourcesRes, webhooksRes, upstreamRes, subsRes] = await Promise.allSettled([
        requestRef.current<IncomingWebhookSourcesResponse>("GET", "/api/events/sources"),
        requestRef.current<{ readonly webhooks: readonly PublicWebhookView[] }>(
          "GET",
          "/api/webhooks",
        ),
        requestRef.current<{ readonly subscriptions: readonly UpstreamSep3415View[] }>(
          "GET",
          "/api/events/upstream",
        ),
        requestRef.current<{ readonly subscriptions: readonly EventSubscriptionView[] }>(
          "GET",
          "/api/events/subscriptions",
        ),
      ]);

      const results = [sourcesRes, webhooksRes, upstreamRes, subsRes];
      for (const result of results) {
        if (result.status === "rejected" && isUnauthorizedRef.current(result.reason)) {
          onSignedOutRef.current();
          return;
        }
      }

      if (sourcesRes.status === "fulfilled") {
        setSources(sourcesRes.value.sources);
      }
      if (webhooksRes.status === "fulfilled") {
        setServerWebhooks(webhooksRes.value.webhooks);
      }
      if (upstreamRes.status === "fulfilled") {
        setUpstreamSubs(upstreamRes.value.subscriptions);
      }
      if (subsRes.status === "fulfilled") {
        setOutboundSubs(subsRes.value.subscriptions);
      }

      const firstError = results.find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (firstError) {
        setError(
          firstError.reason instanceof Error
            ? firstError.reason.message
            : "Failed to load webhook configuration",
        );
      } else {
        setError(null);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateSource = useCallback(async () => {
    const validationError = validateIncomingSourceName(sourceName);
    if (validationError) {
      setError(validationError);
      return;
    }
    setBusy("create-source");
    setError(null);
    try {
      const created = await requestRef.current<IncomingWebhookSourceView>(
        "POST",
        "/api/events/sources",
        { name: sourceName.trim() },
      );
      setRevealedSource(created);
      setSourceName("");
      onNotifyRef.current(`Created incoming webhook source "${created.name}"`);
      await loadAll();
    } catch (err) {
      if (isUnauthorizedRef.current(err)) {
        onSignedOutRef.current();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to create incoming webhook source");
    } finally {
      setBusy(null);
    }
  }, [sourceName, loadAll]);

  const handleTestSource = useCallback(async (source: IncomingWebhookSourceView) => {
    setBusy(`test-source:${source.id}`);
    setError(null);
    try {
      await requestRef.current("POST", `/api/events/sources/${encodeURIComponent(source.id)}/test`);
      onNotifyRef.current(`Sent test event to ${source.server}`);
    } catch (err) {
      if (isUnauthorizedRef.current(err)) {
        onSignedOutRef.current();
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to send test event");
    } finally {
      setBusy(null);
    }
  }, []);

  const handleRevokeSource = useCallback(
    async (source: IncomingWebhookSourceView) => {
      setBusy(`revoke-source:${source.id}`);
      setError(null);
      try {
        await requestRef.current("DELETE", `/api/events/sources/${encodeURIComponent(source.id)}`);
        setRevealedSource((prev) => (prev?.id === source.id ? null : prev));
        onNotifyRef.current(`Revoked incoming source "${source.name}"`);
        await loadAll();
      } catch (err) {
        if (isUnauthorizedRef.current(err)) {
          onSignedOutRef.current();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to revoke incoming source");
      } finally {
        setBusy(null);
      }
    },
    [loadAll],
  );

  const handleDeleteServerWebhook = useCallback(
    async (id: string) => {
      setBusy(`del-wh:${id}`);
      setError(null);
      try {
        await requestRef.current("DELETE", `/api/webhooks/${encodeURIComponent(id)}`);
        onNotifyRef.current("Removed server webhook");
        await loadAll();
      } catch (err) {
        if (isUnauthorizedRef.current(err)) {
          onSignedOutRef.current();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to remove webhook");
      } finally {
        setBusy(null);
      }
    },
    [loadAll],
  );

  const handleRotateServerWebhookSecret = useCallback(
    async (id: string) => {
      setBusy(`rotate-wh:${id}`);
      setError(null);
      try {
        const res = await requestRef.current<{
          readonly webhook: PublicWebhookView;
          readonly webhookSecret: string;
        }>("POST", `/api/webhooks/${encodeURIComponent(id)}/secret`, {});
        setRevealedServerWebhook({ webhook: res.webhook, secret: res.webhookSecret });
        onNotifyRef.current("Rotated signing secret — copy it now, it is shown once");
        await loadAll();
      } catch (err) {
        if (isUnauthorizedRef.current(err)) {
          onSignedOutRef.current();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to rotate webhook secret");
      } finally {
        setBusy(null);
      }
    },
    [loadAll],
  );

  const handleDeleteOutboundSub = useCallback(
    async (id: string) => {
      setBusy(`del-sub:${id}`);
      setError(null);
      try {
        await requestRef.current("DELETE", `/api/events/subscriptions/${encodeURIComponent(id)}`);
        onNotifyRef.current("Removed outbound subscription");
        await loadAll();
      } catch (err) {
        if (isUnauthorizedRef.current(err)) {
          onSignedOutRef.current();
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to remove subscription");
      } finally {
        setBusy(null);
      }
    },
    [loadAll],
  );

  return {
    sources,
    serverWebhooks,
    upstreamSubs,
    outboundSubs,
    loading,
    sourceName,
    setSourceName,
    busy,
    error,
    setError,
    revealedSource,
    loadAll,
    handleCreateSource,
    handleTestSource,
    handleRevokeSource,
    handleDeleteServerWebhook,
    handleRotateServerWebhookSecret,
    revealedServerWebhook,
    handleDeleteOutboundSub,
  };
}
