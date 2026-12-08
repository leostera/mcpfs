package main

import (
	"flag"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReorderFlagsParsesFlagsAfterPositionals(t *testing.T) {
	// Reproduces `mcpfs login <url> --token secret` where stdlib flag.Parse stopped at <url>
	args := []string{"https://mcpfs.example.com", "--token", "secret-123", "--access"}
	reordered := reorderFlags(args, map[string]bool{"token": true})

	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	useAccess := fs.Bool("access", false, "")
	tok := fs.String("token", "", "")
	if err := fs.Parse(reordered); err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if !*useAccess || *tok != "secret-123" || fs.Arg(0) != "https://mcpfs.example.com" {
		t.Fatalf("unexpected parse result: access=%v token=%q arg0=%q", *useAccess, *tok, fs.Arg(0))
	}
}

func TestValidateBundleNameBlocksPathTraversal(t *testing.T) {
	for _, bad := range []string{"", ".", "..", "../etc/passwd", "a/b", "-leading", ".hidden"} {
		if err := validateBundleName(bad); err == nil {
			t.Fatalf("expected invalid bundle name %q to be rejected", bad)
		}
	}
	for _, good := range []string{"dev", "team-a", "prod_1.0"} {
		if err := validateBundleName(good); err != nil {
			t.Fatalf("expected valid bundle name %q, got error: %v", good, err)
		}
	}
}

func TestExistingServersWithoutPropagatesNon404Errors(t *testing.T) {
	srv500 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"db timeout"}`))
	}))
	defer srv500.Close()

	client500 := NewApiClient(CliConfig{GatewayURL: srv500.URL, AuthMode: AuthLocal})
	if _, _, err := existingServersWithout(client500, "prod", "new-srv"); err == nil {
		t.Fatalf("expected HTTP 500 to propagate error instead of wiping existing servers")
	}

	srv404 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"not configured"}`))
	}))
	defer srv404.Close()

	client404 := NewApiClient(CliConfig{GatewayURL: srv404.URL, AuthMode: AuthLocal})
	servers, _, err := existingServersWithout(client404, "fresh", "s1")
	if err != nil {
		t.Fatalf("expected HTTP 404 to be treated as new bundle, got err: %v", err)
	}
	if len(servers) != 0 {
		t.Fatalf("expected 0 servers for new bundle, got %d", len(servers))
	}
}

func TestBuildDaemonArgsNeverExposesTokensInArgv(t *testing.T) {
	args := buildDaemonArgs(DaemonOptions{
		Bundle:       "prod",
		Remote:       "https://artifacts.example/mcpfs-prod.git",
		CloneToken:   "secret-clone-tok",
		GatewayToken: "secret-gw-tok",
		GatewayURL:   "https://mcpfs.example",
		MountPoint:   "/tmp/mcpfs/prod",
		CacheDir:     "/tmp/cache/prod.git",
	})
	joined := strings.Join(args, " ")
	if strings.Contains(joined, "secret-clone-tok") || strings.Contains(joined, "secret-gw-tok") {
		t.Fatalf("daemon argv leaked secrets: %s", joined)
	}
	if strings.Contains(joined, "--clone-token") || strings.Contains(joined, "--gateway-token") {
		t.Fatalf("daemon argv must pass tokens via env, not flags: %s", joined)
	}
}

func TestMatchesDaemonCommandPreventsStalePIDReuse(t *testing.T) {
	rec := MountRecord{
		Bundle:     "prod",
		MountPoint: "/Users/leo/mcpfs/prod",
		PID:        99999,
	}
	if matchesDaemonCommand("/Applications/Safari.app/Contents/MacOS/Safari", rec) {
		t.Fatalf("unrelated process must not match daemon record")
	}
	if matchesDaemonCommand("/usr/local/bin/mcpfs _daemon --bundle other --mount /Users/leo/mcpfs/other", rec) {
		t.Fatalf("different bundle daemon must not match")
	}
	if !matchesDaemonCommand("/usr/local/bin/mcpfs _daemon --bundle prod --mount /Users/leo/mcpfs/prod", rec) {
		t.Fatalf("matching daemon command line should match")
	}
}

func TestDeleteLocalServerHeadersRemovesStaleCredentials(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	saveLocalServerHeaders("demo", "s1", map[string]string{"Authorization": "Bearer secret1"})
	saveLocalServerHeaders("demo", "s2", map[string]string{"Authorization": "Bearer secret2"})

	deleteLocalServerHeaders("demo", "s1")

	servers := []ServerConfigInput{
		{Name: "s1", URL: "https://new-host.example/mcp"},
		{Name: "s2", URL: "https://s2.example/mcp"},
	}
	mergeSavedServerHeaders("demo", servers)
	if len(servers[0].Headers) != 0 {
		t.Fatalf("deleted server s1 still received stale headers: %v", servers[0].Headers)
	}
	if servers[1].Headers["Authorization"] != "Bearer secret2" {
		t.Fatalf("untouched server s2 lost its saved headers: %v", servers[1].Headers)
	}
}
