package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMcpfsVolumeFSMultiTemplateAndMultiServer(t *testing.T) {
	var requested []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Server string `json:"server"`
			URI    string `json:"uri"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		requested = append(requested, body.Server+":"+body.URI)

		switch body.URI {
		case "records://status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"contents": []map[string]string{{"uri": body.URI, "text": "live-status"}},
			})
		case "records://item/slug-abc":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"contents": []map[string]string{{"uri": body.URI, "text": "by-slug"}},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	}))
	defer srv.Close()

	snap := &TreeSnapshot{
		Head:     "abc123",
		LoadedAt: time.Now(),
		Files: map[string]GitFileEntry{
			"resources/records/status":       {Path: "resources/records/status", OID: "oid1", Executable: true, Size: 100},
			"alpha/resources/records/status": {Path: "alpha/resources/records/status", OID: "oid1", Executable: true, Size: 100},
			"resources/records/item/:id":     {Path: "resources/records/item/:id", OID: "oid2", Executable: true, Size: 80},
			"resources/records/item/:slug":   {Path: "resources/records/item/:slug", OID: "oid3", Executable: true, Size: 80},
			"resources/org/:org/team/:id":    {Path: "resources/org/:org/team/:id", OID: "oid4", Executable: true, Size: 80},
		},
		Dirs: map[string][]string{
			"":                       {"alpha", "resources"},
			"alpha":                  {"resources"},
			"alpha/resources":        {"records"},
			"alpha/resources/records": {"status"},
			"resources":              {"org", "records"},
			"resources/records":      {"item", "status"},
			"resources/records/item": {":id", ":slug"},
		},
		DynamicResources: make(map[string]DynamicResourceSpec),
		TemplateDirs:     make(map[string][]TemplateDirSpec),
		Manifest: &CatalogManifest{
			Bundle:     "multi",
			GatewayURL: srv.URL,
			Servers: []CatalogServer{
				{
					Name: "alpha",
					Resources: []CatalogResource{
						{URI: "records://status", Mode: "dynamic", Path: "resources/records/status"},
					},
					ResourceTemplates: []CatalogResourceTemplate{
						{URITemplate: "records://by-id/{id}", Path: "resources/records/item/:id"},
						{URITemplate: "records://item/{slug}", Path: "resources/records/item/:slug"},
						// Multi-parameter template must NOT be indexed as a broken single-segment leaf
						{URITemplate: "org://{org}/team/{id}", Path: "resources/org/:org/team/:id"},
					},
				},
				{Name: "beta"},
			},
		},
	}
	for _, s := range snap.Manifest.Servers {
		indexServerEntries(snap, s, true)
	}

	store := &GitArtifactStore{snapshot: snap, blobCache: make(map[string][]byte)}
	hydrator := NewSentinelHydrator(srv.URL, "tok", time.Second)
	vfs := NewMcpfsVolumeFS(store, hydrator)

	// 1. Multi-template directory falls through from :id (404) to :slug (200)
	f, err := vfs.Open("resources/records/item/slug-abc")
	if err != nil {
		t.Fatalf("Open multi-template child failed: %v", err)
	}
	got, _ := io.ReadAll(f)
	if string(got) != "by-slug\n" {
		t.Fatalf("expected by-slug, got %q", string(got))
	}

	// 2. Multi-server per-server path also hydrates dynamically
	f2, err := vfs.Open("alpha/resources/records/status")
	if err != nil {
		t.Fatalf("Open per-server dynamic resource failed: %v", err)
	}
	got2, _ := io.ReadAll(f2)
	if string(got2) != "live-status\n" {
		t.Fatalf("expected live-status, got %q", string(got2))
	}

	// 3. Multi-param template dir is NOT indexed (never sends unexpanded {org})
	if len(snap.TemplateDirs["resources/org/:org/team"]) != 0 {
		t.Fatalf("multi-param template should not be indexed in TemplateDirs")
	}

	// 4. Finder / AppleDouble / Icon\r probes must NOT fire gateway RPCs
	before := len(requested)
	if _, err := vfs.Stat("resources/records/item/.DS_Store"); !os.IsNotExist(err) {
		t.Fatalf("expected ENOENT for .DS_Store, got %v", err)
	}
	if _, err := vfs.Stat("resources/records/item/Icon\r"); !os.IsNotExist(err) {
		t.Fatalf("expected ENOENT for Icon\\r, got %v", err)
	}
	if len(requested) != before {
		t.Fatalf("Finder probes fired unexpected RPCs: %v", requested[before:])
	}

	// 5. With hydration disabled, Stat on dynamic resource must NOT call ReadBlob
	vfsNoHydrate := NewMcpfsVolumeFS(store, nil)
	fi, err := vfsNoHydrate.Stat("resources/records/status")
	if err != nil {
		t.Fatalf("Stat with --no-hydrate failed (tried to ReadBlob?): %v", err)
	}
	if fi.Size() != 100 {
		t.Fatalf("expected fast ls-tree size 100, got %d", fi.Size())
	}
}

func TestGitArtifactStorePrunesStaleBlobCacheOnReload(t *testing.T) {
	tmp := t.TempDir()
	work := filepath.Join(tmp, "work")
	bare := filepath.Join(tmp, "origin.git")
	cache := filepath.Join(tmp, "cache.git")

	runGit(t, tmp, "init", "--bare", "--initial-branch=main", bare)
	runGit(t, tmp, "clone", bare, work)
	runGit(t, work, "config", "user.email", "test@example.com")
	runGit(t, work, "config", "user.name", "test")

	writeFile(t, filepath.Join(work, "a.txt"), "version-1\n")
	runGit(t, work, "add", ".")
	runGit(t, work, "commit", "-m", "v1")
	runGit(t, work, "push", "origin", "main")

	store, err := NewGitArtifactStore(bare, "", "main", cache)
	if err != nil {
		t.Fatalf("NewGitArtifactStore failed: %v", err)
	}
	oidV1 := store.Snapshot().Files["a.txt"].OID
	if _, err := store.ReadBlob(oidV1); err != nil {
		t.Fatalf("ReadBlob v1 failed: %v", err)
	}

	writeFile(t, filepath.Join(work, "a.txt"), "version-2\n")
	runGit(t, work, "add", ".")
	runGit(t, work, "commit", "-m", "v2")
	runGit(t, work, "push", "origin", "main")

	if err := store.Fetch(); err != nil {
		t.Fatalf("Fetch v2 failed: %v", err)
	}
	store.mu.RLock()
	_, stillCached := store.blobCache[oidV1]
	store.mu.RUnlock()
	if stillCached {
		t.Fatalf("stale blob OID %s was not evicted from blobCache after ReloadSnapshot", oidV1)
	}
}

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %s failed: %v\n%s", strings.Join(args, " "), err, string(out))
	}
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}
