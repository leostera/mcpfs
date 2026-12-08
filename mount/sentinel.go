package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	defaultMaxHydrationEntries = 1024
	defaultStatOpenGrace       = 500 * time.Millisecond
)

var errGatewayUnauthorized = errors.New("gateway unauthorized")

type cachedHydration struct {
	data       []byte
	fetchedAt  time.Time
	lastStatAt time.Time
}

type inflightFetch struct {
	done chan struct{}
	data []byte
	err  error
}

type SentinelHydrator struct {
	gatewayURLOverride string
	ttl                time.Duration
	statGrace          time.Duration
	maxEntries         int
	client             *http.Client
	nowFunc            func() time.Time

	mu             sync.Mutex
	token          string
	tokenRefresher func() (string, error)
	cache          map[string]cachedHydration
	inflight       map[string]*inflightFetch
}

func NewSentinelHydrator(gatewayURLOverride, token string, ttl time.Duration) *SentinelHydrator {
	return &SentinelHydrator{
		gatewayURLOverride: strings.TrimRight(gatewayURLOverride, "/"),
		token:              token,
		ttl:                ttl,
		statGrace:          defaultStatOpenGrace,
		maxEntries:         defaultMaxHydrationEntries,
		client:             &http.Client{Timeout: 15 * time.Second},
		nowFunc:            time.Now,
		cache:              make(map[string]cachedHydration),
		inflight:           make(map[string]*inflightFetch),
	}
}

func (h *SentinelHydrator) Enabled() bool {
	if h == nil {
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.token != ""
}

func (h *SentinelHydrator) UpdateToken(token string) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.token = strings.TrimSpace(token)
	h.mu.Unlock()
}

func (h *SentinelHydrator) SetTokenRefresher(fn func() (string, error)) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.tokenRefresher = fn
	h.mu.Unlock()
}

func (h *SentinelHydrator) now() time.Time {
	if h.nowFunc != nil {
		return h.nowFunc()
	}
	return time.Now()
}

// FetchResource fetches live bytes with standard TTL caching (alias for FetchForStat).
func (h *SentinelHydrator) FetchResource(manifest *CatalogManifest, server, uri string) ([]byte, error) {
	return h.FetchForStat(manifest, server, uri)
}

// FetchForStat serves NFS GETATTR: returns cached bytes when within TTL and
// records lastStatAt so the immediately following NFS Open/Read sees identical
// byte length even if TTL expires in the millisecond between GETATTR and READ.
func (h *SentinelHydrator) FetchForStat(manifest *CatalogManifest, server, uri string) ([]byte, error) {
	return h.fetch(manifest, server, uri, true)
}

// FetchForOpen serves NFS Open/Read: accepts a cached entry either within TTL
// OR within statGrace of the most recent Stat to prevent size/payload truncation.
func (h *SentinelHydrator) FetchForOpen(manifest *CatalogManifest, server, uri string) ([]byte, error) {
	return h.fetch(manifest, server, uri, false)
}

func (h *SentinelHydrator) fetch(manifest *CatalogManifest, server, uri string, isStat bool) ([]byte, error) {
	if manifest == nil {
		return nil, fmt.Errorf("missing mcpfs.json manifest")
	}
	key := server + "\x00" + uri
	now := h.now()

	h.mu.Lock()
	if entry, ok := h.cache[key]; ok {
		withinTTL := now.Sub(entry.fetchedAt) < h.ttl
		withinStatGrace := !isStat && !entry.lastStatAt.IsZero() && now.Sub(entry.lastStatAt) < h.statGrace
		if withinTTL || withinStatGrace {
			if isStat {
				entry.lastStatAt = now
				h.cache[key] = entry
			}
			h.mu.Unlock()
			return entry.data, nil
		}
	}
	if flight, ok := h.inflight[key]; ok {
		h.mu.Unlock()
		<-flight.done
		return flight.data, flight.err
	}
	flight := &inflightFetch{done: make(chan struct{})}
	h.inflight[key] = flight
	h.mu.Unlock()

	data, err := h.fetchUncachedWithRefresh(manifest, server, uri)
	fetchedAt := h.now()

	h.mu.Lock()
	delete(h.inflight, key)
	if err == nil {
		h.storeCacheLocked(key, data, fetchedAt, isStat)
	}
	h.mu.Unlock()

	flight.data = data
	flight.err = err
	close(flight.done)
	return data, err
}

func (h *SentinelHydrator) storeCacheLocked(key string, data []byte, now time.Time, isStat bool) {
	entry := cachedHydration{data: data, fetchedAt: now}
	if isStat {
		entry.lastStatAt = now
	}
	h.cache[key] = entry

	limit := h.maxEntries
	if limit <= 0 {
		limit = defaultMaxHydrationEntries
	}
	if len(h.cache) <= limit {
		return
	}

	// First sweep expired entries that are not actively pinned by a recent Stat.
	for k, v := range h.cache {
		if k == key {
			continue
		}
		expired := now.Sub(v.fetchedAt) >= h.ttl
		pinned := !v.lastStatAt.IsZero() && now.Sub(v.lastStatAt) < h.statGrace
		if expired && !pinned {
			delete(h.cache, k)
		}
	}

	// If still over capacity, evict the oldest entries until within limit.
	for len(h.cache) > limit {
		oldestKey := ""
		var oldestTime time.Time
		for k, v := range h.cache {
			if k == key {
				continue
			}
			if oldestKey == "" || v.fetchedAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.fetchedAt
			}
		}
		if oldestKey == "" {
			break
		}
		delete(h.cache, oldestKey)
	}
}

func (h *SentinelHydrator) fetchUncachedWithRefresh(manifest *CatalogManifest, server, uri string) ([]byte, error) {
	body, err := h.postResourceRead(manifest, server, uri)
	if errors.Is(err, errGatewayUnauthorized) {
		h.mu.Lock()
		refresher := h.tokenRefresher
		h.mu.Unlock()
		if refresher != nil {
			if newTok, refErr := refresher(); refErr == nil && newTok != "" {
				h.UpdateToken(newTok)
				body, err = h.postResourceRead(manifest, server, uri)
			}
		}
	}
	if err != nil {
		return nil, err
	}
	return decodeResourceResponse(body)
}

func (h *SentinelHydrator) postResourceRead(manifest *CatalogManifest, server, uri string) ([]byte, error) {
	gwBase := h.gatewayURLOverride
	if gwBase == "" {
		gwBase = strings.TrimRight(manifest.GatewayURL, "/")
	}
	endpoint := fmt.Sprintf("%s/gw/%s/resources/read", gwBase, url.PathEscape(manifest.Bundle))

	payload, err := json.Marshal(map[string]string{
		"server": server,
		"uri":    uri,
	})
	if err != nil {
		return nil, err
	}

	h.mu.Lock()
	token := h.token
	h.mu.Unlock()

	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := h.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("gateway resource fetch failed: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, fmt.Errorf("%w: %s", errGatewayUnauthorized, strings.TrimSpace(string(body)))
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("gateway HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return body, nil
}

func decodeResourceResponse(body []byte) ([]byte, error) {
	var parsed struct {
		Contents []struct {
			URI      string  `json:"uri"`
			MimeType string  `json:"mimeType,omitempty"`
			Text     *string `json:"text,omitempty"`
			Blob     *string `json:"blob,omitempty"`
		} `json:"contents"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("invalid gateway response: %w", err)
	}
	if len(parsed.Contents) == 1 {
		c := parsed.Contents[0]
		if c.Text != nil {
			result := []byte(*c.Text)
			if len(result) > 0 && result[len(result)-1] != '\n' {
				result = append(result, '\n')
			}
			return result, nil
		}
		if c.Blob != nil {
			decoded, err := base64.StdEncoding.DecodeString(*c.Blob)
			if err != nil {
				return nil, fmt.Errorf("invalid base64 resource blob: %w", err)
			}
			return decoded, nil
		}
		return body, nil
	}
	pretty, err := json.MarshalIndent(parsed.Contents, "", "  ")
	if err != nil {
		return body, nil
	}
	return append(pretty, '\n'), nil
}

func expandTemplateURI(uriTemplate, paramName, value string) string {
	placeholder := "{" + paramName + "}"
	return strings.ReplaceAll(uriTemplate, placeholder, url.PathEscape(value))
}
