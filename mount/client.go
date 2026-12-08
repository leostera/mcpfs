package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os/exec"
	"strings"
	"time"
)

type ApiClient struct {
	cfg    CliConfig
	client *http.Client
}

func NewApiClient(cfg CliConfig) *ApiClient {
	return &ApiClient{
		cfg:    cfg,
		client: &http.Client{Timeout: 60 * time.Second},
	}
}

type WhoamiResponse struct {
	OK       bool   `json:"ok"`
	Service  string `json:"service"`
	AuthMode string `json:"authMode"`
	User     string `json:"user"`
}

type ServerConfigInput struct {
	Name            string            `json:"name"`
	URL             string            `json:"url"`
	Headers         map[string]string `json:"headers,omitempty"`
	ResourceMode    string            `json:"resourceMode,omitempty"`
	StaticResources []string          `json:"staticResources,omitempty"`
	Resources       []string          `json:"resources,omitempty"`
}

type RedactedServer struct {
	Name            string   `json:"name"`
	URL             string   `json:"url"`
	HasHeaders      bool     `json:"hasHeaders"`
	ResourceMode    string   `json:"resourceMode"`
	StaticResources []string `json:"staticResources"`
	Resources       []string `json:"resources"`
}

type SyncSummary struct {
	Servers           int `json:"servers"`
	Tools             int `json:"tools"`
	StaticResources   int `json:"staticResources"`
	DynamicResources  int `json:"dynamicResources"`
	ResourceTemplates int `json:"resourceTemplates"`
	Skills            int `json:"skills"`
	Files             int `json:"files"`
}

type SyncRecord struct {
	Repo     string      `json:"repo"`
	Remote   string      `json:"remote"`
	Commit   string      `json:"commit"`
	Changed  bool        `json:"changed"`
	SyncedAt string      `json:"syncedAt"`
	Summary  SyncSummary `json:"summary"`
}

type BundleInspectResponse struct {
	Bundle    string           `json:"bundle"`
	Servers   []RedactedServer `json:"servers"`
	UpdatedAt string           `json:"updatedAt"`
	LastSync  *SyncRecord      `json:"lastSync"`
}

type SyncResponse struct {
	SyncRecord
	CloneToken            string `json:"cloneToken"`
	GatewayToken          string `json:"gatewayToken"`
	GatewayTokenExpiresAt string `json:"gatewayTokenExpiresAt"`
}

type TokensResponse struct {
	Repo                  string `json:"repo"`
	Remote                string `json:"remote"`
	CloneToken            string `json:"cloneToken"`
	GatewayToken          string `json:"gatewayToken"`
	GatewayTokenExpiresAt string `json:"gatewayTokenExpiresAt"`
}

func (a *ApiClient) authHeaders() (map[string]string, error) {
	headers := make(map[string]string)
	switch a.cfg.AuthMode {
	case AuthAccess:
		jwt, err := fetchCloudflaredAccessToken(a.cfg.GatewayURL)
		if err != nil {
			return nil, err
		}
		headers["Cf-Access-Jwt-Assertion"] = jwt
	case AuthBearer:
		if a.cfg.Token != "" {
			headers["Authorization"] = "Bearer " + a.cfg.Token
		}
	case AuthLocal:
		// No header required for local dev
	}
	return headers, nil
}

func fetchCloudflaredAccessToken(appURL string) (string, error) {
	cmd := exec.Command("cloudflared", "access", "token", "-app="+appURL)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("cloudflared access token failed (try `mcpfs login %s --access`): %w: %s", appURL, err, strings.TrimSpace(string(out)))
	}
	tok := strings.TrimSpace(string(out))
	if tok == "" {
		return "", fmt.Errorf("cloudflared returned empty Access token for %s", appURL)
	}
	return tok, nil
}

func runCloudflaredLogin(appURL string) error {
	cmd := exec.Command("cloudflared", "access", "login", appURL)
	cmd.Stdin = nil
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("cloudflared access login failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (a *ApiClient) doJSON(method, path string, reqBody any, respOut any) error {
	var bodyReader io.Reader
	if reqBody != nil {
		b, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(b)
	}

	req, err := http.NewRequest(method, a.cfg.GatewayURL+path, bodyReader)
	if err != nil {
		return err
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	authH, err := a.authHeaders()
	if err != nil {
		return err
	}
	for k, v := range authH {
		req.Header.Set(k, v)
	}

	resp, err := a.client.Do(req)
	if err != nil {
		return fmt.Errorf("%s %s failed: %w", method, path, err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errObj struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errObj) == nil && errObj.Error != "" {
			return &ApiError{Status: resp.StatusCode, Message: errObj.Error}
		}
		return &ApiError{Status: resp.StatusCode, Message: strings.TrimSpace(string(raw))}
	}
	if respOut != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, respOut); err != nil {
			return fmt.Errorf("invalid JSON response from %s %s: %w", method, path, err)
		}
	}
	return nil
}

type ApiError struct {
	Status  int
	Message string
}

func (e *ApiError) Error() string {
	return fmt.Sprintf("HTTP %d: %s", e.Status, e.Message)
}

func (a *ApiClient) Whoami() (*WhoamiResponse, error) {
	var res WhoamiResponse
	if err := a.doJSON(http.MethodGet, "/api/whoami", nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (a *ApiClient) GetBundle(bundle string) (*BundleInspectResponse, error) {
	var res BundleInspectResponse
	if err := a.doJSON(http.MethodGet, "/api/bundles/"+url.PathEscape(bundle), nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (a *ApiClient) SetBundle(bundle string, servers []ServerConfigInput) (*BundleInspectResponse, error) {
	var res BundleInspectResponse
	body := map[string]any{"servers": servers}
	if err := a.doJSON(http.MethodPut, "/api/bundles/"+url.PathEscape(bundle), body, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (a *ApiClient) SyncBundle(bundle string) (*SyncResponse, error) {
	var res SyncResponse
	if err := a.doJSON(http.MethodPost, "/api/bundles/"+url.PathEscape(bundle)+"/sync", nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (a *ApiClient) MintTokens(bundle string) (*TokensResponse, error) {
	var res TokensResponse
	if err := a.doJSON(http.MethodPost, "/api/bundles/"+url.PathEscape(bundle)+"/tokens", nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}
