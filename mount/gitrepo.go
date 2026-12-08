package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type GitFileEntry struct {
	Path       string
	OID        string
	Executable bool
	Size       int64
}

type CatalogManifest struct {
	Bundle     string          `json:"bundle"`
	GatewayURL string          `json:"gatewayUrl"`
	Servers    []CatalogServer `json:"servers"`
}

type CatalogServer struct {
	Name              string                    `json:"name"`
	URL               string                    `json:"url"`
	Resources         []CatalogResource         `json:"resources"`
	ResourceTemplates []CatalogResourceTemplate `json:"resourceTemplates"`
}

type CatalogResource struct {
	URI         string `json:"uri"`
	Name        string `json:"name"`
	Description string `json:"description"`
	MimeType    string `json:"mimeType"`
	Mode        string `json:"mode"`
	Path        string `json:"path"`
}

type CatalogResourceTemplate struct {
	URITemplate string `json:"uriTemplate"`
	Name        string `json:"name"`
	Description string `json:"description"`
	MimeType    string `json:"mimeType"`
	Path        string `json:"path"`
}

type DynamicResourceSpec struct {
	Server   string
	URI      string
	MimeType string
}

type TemplateDirSpec struct {
	Server      string
	URITemplate string
	ParamName   string
	SentinelRel string // e.g. ":id"
}

type TreeSnapshot struct {
	Head             string
	LoadedAt         time.Time
	Files            map[string]GitFileEntry
	Dirs             map[string][]string // dir ("" for root) -> sorted child basenames
	Manifest         *CatalogManifest
	DynamicResources map[string]DynamicResourceSpec // clean relpath -> spec
	TemplateDirs     map[string]TemplateDirSpec     // parent dir relpath -> template spec
}

type GitArtifactStore struct {
	cacheDir   string
	authRemote string
	branch     string

	mu        sync.RWMutex
	snapshot  *TreeSnapshot
	blobCache map[string][]byte
}

func NewGitArtifactStore(remote, cloneToken, branch, cacheDir string) (*GitArtifactStore, error) {
	if branch == "" {
		branch = "main"
	}
	authRemote, err := injectBasicAuth(remote, cloneToken)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(cacheDir), 0o755); err != nil {
		return nil, err
	}

	store := &GitArtifactStore{
		cacheDir:   cacheDir,
		authRemote: authRemote,
		branch:     branch,
		blobCache:  make(map[string][]byte),
	}

	if err := store.initClone(); err != nil {
		return nil, err
	}
	if err := store.ReloadSnapshot(); err != nil {
		return nil, err
	}
	return store, nil
}

func injectBasicAuth(rawURL, token string) (string, error) {
	if token == "" {
		return rawURL, nil
	}
	secret := strings.SplitN(token, "?expires=", 2)[0]
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", fmt.Errorf("invalid remote url: %w", err)
	}
	u.User = url.UserPassword("x", secret)
	return u.String(), nil
}

func (s *GitArtifactStore) initClone() error {
	if _, err := os.Stat(filepath.Join(s.cacheDir, "HEAD")); err == nil {
		if _, setErr := s.gitOutput("remote", "set-url", "origin", s.authRemote); setErr == nil {
			if fetchErr := s.Fetch(); fetchErr == nil {
				return nil
			}
		}
		if rmErr := os.RemoveAll(s.cacheDir); rmErr != nil {
			return fmt.Errorf("reset stale git cache %s: %w", s.cacheDir, rmErr)
		}
	}
	cmd := exec.Command(
		"git", "clone",
		"--bare",
		"--filter=blob:none",
		"--single-branch",
		"--branch", s.branch,
		s.authRemote,
		s.cacheDir,
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("git clone failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (s *GitArtifactStore) Fetch() error {
	refspec := fmt.Sprintf("+refs/heads/%s:refs/heads/%s", s.branch, s.branch)
	cmd := exec.Command("git", "--git-dir", s.cacheDir, "fetch", "--filter=blob:none", "origin", refspec)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("git fetch failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return s.ReloadSnapshot()
}

func (s *GitArtifactStore) ReloadSnapshot() error {
	headBytes, err := s.gitOutput("rev-parse", fmt.Sprintf("refs/heads/%s", s.branch))
	if err != nil {
		return err
	}
	head := strings.TrimSpace(string(headBytes))

	s.mu.RLock()
	if s.snapshot != nil && s.snapshot.Head == head {
		s.mu.RUnlock()
		return nil
	}
	s.mu.RUnlock()

	treeOut, err := s.gitOutput("ls-tree", "-r", "-l", head)
	if err != nil {
		return err
	}

	snap := buildTreeSnapshot(head, string(treeOut))
	s.indexManifest(snap)

	s.mu.Lock()
	s.snapshot = snap
	s.mu.Unlock()
	return nil
}

func buildTreeSnapshot(head, treeOut string) *TreeSnapshot {
	files := make(map[string]GitFileEntry)
	dirSets := map[string]map[string]struct{}{"": {}}

	for _, line := range strings.Split(strings.TrimRight(treeOut, "\n"), "\n") {
		entry, ok := parseTreeLine(line)
		if !ok {
			continue
		}
		files[entry.Path] = entry
		registerAncestors(dirSets, entry.Path)
	}

	dirs := make(map[string][]string, len(dirSets))
	for dir, set := range dirSets {
		list := make([]string, 0, len(set))
		for name := range set {
			list = append(list, name)
		}
		sort.Strings(list)
		dirs[dir] = list
	}

	return &TreeSnapshot{
		Head:             head,
		LoadedAt:         time.Now(),
		Files:            files,
		Dirs:             dirs,
		DynamicResources: make(map[string]DynamicResourceSpec),
		TemplateDirs:     make(map[string]TemplateDirSpec),
	}
}

func parseTreeLine(line string) (GitFileEntry, bool) {
	tabIdx := strings.IndexByte(line, '\t')
	if tabIdx < 0 {
		return GitFileEntry{}, false
	}
	metaFields := strings.Fields(line[:tabIdx])
	if len(metaFields) < 4 || metaFields[1] != "blob" {
		return GitFileEntry{}, false
	}
	sizeVal, err := strconv.ParseInt(metaFields[3], 10, 64)
	if err != nil {
		sizeVal = 0
	}
	return GitFileEntry{
		Path:       unquoteGitPath(line[tabIdx+1:]),
		OID:        metaFields[2],
		Executable: metaFields[0] == "100755",
		Size:       sizeVal,
	}, true
}

func registerAncestors(dirSets map[string]map[string]struct{}, relPath string) {
	cur := relPath
	for {
		parent := path.Dir(cur)
		base := path.Base(cur)
		if parent == "." {
			parent = ""
		}
		if dirSets[parent] == nil {
			dirSets[parent] = make(map[string]struct{})
		}
		dirSets[parent][base] = struct{}{}
		if parent == "" {
			return
		}
		cur = parent
	}
}

func (s *GitArtifactStore) indexManifest(snap *TreeSnapshot) {
	mfEntry, ok := snap.Files["mcpfs.json"]
	if !ok {
		return
	}
	data, err := s.ReadBlob(mfEntry.OID)
	if err != nil {
		return
	}
	var mf CatalogManifest
	if json.Unmarshal(data, &mf) != nil {
		return
	}
	snap.Manifest = &mf
	for _, srv := range mf.Servers {
		indexServerEntries(snap, srv)
	}
}

func indexServerEntries(snap *TreeSnapshot, srv CatalogServer) {
	for _, res := range srv.Resources {
		if res.Mode == "dynamic" {
			snap.DynamicResources[cleanRel(res.Path)] = DynamicResourceSpec{
				Server:   srv.Name,
				URI:      res.URI,
				MimeType: res.MimeType,
			}
		}
	}
	for _, tpl := range srv.ResourceTemplates {
		cleanPath := cleanRel(tpl.Path)
		base := path.Base(cleanPath)
		if !strings.HasPrefix(base, ":") || len(base) <= 1 {
			continue
		}
		parentDir := path.Dir(cleanPath)
		if parentDir == "." {
			parentDir = ""
		}
		snap.TemplateDirs[parentDir] = TemplateDirSpec{
			Server:      srv.Name,
			URITemplate: tpl.URITemplate,
			ParamName:   base[1:],
			SentinelRel: base,
		}
	}
}

func (s *GitArtifactStore) Snapshot() *TreeSnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.snapshot
}

func (s *GitArtifactStore) ReadBlob(oid string) ([]byte, error) {
	s.mu.RLock()
	if cached, ok := s.blobCache[oid]; ok {
		s.mu.RUnlock()
		return cached, nil
	}
	s.mu.RUnlock()

	data, err := s.gitOutput("cat-file", "blob", oid)
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	s.blobCache[oid] = data
	s.mu.Unlock()
	return data, nil
}

func (s *GitArtifactStore) gitOutput(args ...string) ([]byte, error) {
	fullArgs := append([]string{"--git-dir", s.cacheDir}, args...)
	cmd := exec.Command("git", fullArgs...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git %s failed: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

func cleanRel(p string) string {
	p = strings.TrimPrefix(path.Clean("/"+p), "/")
	if p == "." {
		return ""
	}
	return p
}

func unquoteGitPath(p string) string {
	if len(p) >= 2 && p[0] == '"' && p[len(p)-1] == '"' {
		if u, err := strconv.Unquote(p); err == nil {
			return u
		}
	}
	return p
}

// Helper for FileMode calculation
func gitFileMode(executable bool) fs.FileMode {
	if executable {
		return 0o555
	}
	return 0o444
}
