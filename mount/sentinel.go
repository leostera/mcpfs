package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

type cachedHydration struct {
	data      []byte
	fetchedAt time.Time
}

type SentinelHydrator struct {
	gatewayURLOverride string
	token              string
	ttl                time.Duration
	client             *http.Client

	mu    sync.Mutex
	cache map[string]cachedHydration
}

func NewSentinelHydrator(gatewayURLOverride, token string, ttl time.Duration) *SentinelHydrator {
	return &SentinelHydrator{
		gatewayURLOverride: strings.TrimRight(gatewayURLOverride, "/"),
		token:              token,
		ttl:                ttl,
		client:             &http.Client{Timeout: 15 * time.Second},
		cache:              make(map[string]cachedHydration),
	}
}

func (h *SentinelHydrator) Enabled() bool {
	return h != nil && h.token != ""
}

func (h *SentinelHydrator) FetchResource(manifest *CatalogManifest, server, uri string) ([]byte, error) {
	if manifest == nil {
		return nil, fmt.Errorf("missing mcpfs.json manifest")
	}
	key := server + "\x00" + uri

	h.mu.Lock()
	if entry, ok := h.cache[key]; ok && time.Since(entry.fetchedAt) < h.ttl {
		h.mu.Unlock()
		return entry.data, nil
	}
	h.mu.Unlock()

	body, err := h.postResourceRead(manifest, server, uri)
	if err != nil {
		return nil, err
	}
	result, err := decodeResourceResponse(body)
	if err != nil {
		return nil, err
	}

	h.mu.Lock()
	h.cache[key] = cachedHydration{data: result, fetchedAt: time.Now()}
	h.mu.Unlock()
	return result, nil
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

	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+h.token)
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
