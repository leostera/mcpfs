package main

import (
	"bytes"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"time"

	"github.com/go-git/go-billy/v5"
)

// McpfsVolumeFS is a read-only billy.Filesystem backed by a blobless Artifacts
// Git repository with optional live sentinel & URI-template hydration.
type McpfsVolumeFS struct {
	store    *GitArtifactStore
	hydrator *SentinelHydrator
}

func NewMcpfsVolumeFS(store *GitArtifactStore, hydrator *SentinelHydrator) *McpfsVolumeFS {
	return &McpfsVolumeFS{store: store, hydrator: hydrator}
}

type memFileInfo struct {
	name    string
	size    int64
	mode    fs.FileMode
	modTime time.Time
	isDir   bool
}

func (fi memFileInfo) Name() string       { return fi.name }
func (fi memFileInfo) Size() int64        { return fi.size }
func (fi memFileInfo) Mode() fs.FileMode  { return fi.mode }
func (fi memFileInfo) ModTime() time.Time { return fi.modTime }
func (fi memFileInfo) IsDir() bool        { return fi.isDir }
func (fi memFileInfo) Sys() any           { return nil }

type memReadFile struct {
	name   string
	reader *bytes.Reader
}

func (f *memReadFile) Name() string                          { return f.name }
func (f *memReadFile) Write([]byte) (int, error)             { return 0, os.ErrPermission }
func (f *memReadFile) Read(p []byte) (int, error)            { return f.reader.Read(p) }
func (f *memReadFile) ReadAt(p []byte, off int64) (int, error) { return f.reader.ReadAt(p, off) }
func (f *memReadFile) Seek(offset int64, whence int) (int64, error) {
	return f.reader.Seek(offset, whence)
}
func (f *memReadFile) Close() error         { return nil }
func (f *memReadFile) Lock() error          { return nil }
func (f *memReadFile) Unlock() error        { return nil }
func (f *memReadFile) Truncate(int64) error { return os.ErrPermission }

func (m *McpfsVolumeFS) hydrate(manifest *CatalogManifest, server, uri string, forStat bool) ([]byte, error) {
	if forStat {
		return m.hydrator.FetchForStat(manifest, server, uri)
	}
	return m.hydrator.FetchForOpen(manifest, server, uri)
}

func isIgnoredMetadataProbe(base string) bool {
	if strings.HasPrefix(base, ".") {
		return true
	}
	for i := 0; i < len(base); i++ {
		if base[i] < 0x20 || base[i] == 0x7f {
			return true
		}
	}
	return false
}

func (m *McpfsVolumeFS) resolve(rel string, forStat bool) (data []byte, info memFileInfo, isDir bool, err error) {
	snap := m.store.Snapshot()
	clean := cleanRel(rel)

	if clean == "" {
		return nil, memFileInfo{
			name:    "/",
			mode:    fs.ModeDir | 0o555,
			modTime: snap.LoadedAt,
			isDir:   true,
		}, true, nil
	}

	if _, ok := snap.Dirs[clean]; ok {
		return nil, memFileInfo{
			name:    path.Base(clean),
			mode:    fs.ModeDir | 0o555,
			modTime: snap.LoadedAt,
			isDir:   true,
		}, true, nil
	}

	// 1. Dynamic concrete resource sentinel -> hydrate live bytes from Cloudflare Gateway!
	if m.hydrator.Enabled() {
		if dyn, ok := snap.DynamicResources[clean]; ok {
			live, fetchErr := m.hydrate(snap.Manifest, dyn.Server, dyn.URI, forStat)
			if fetchErr == nil {
				return live, memFileInfo{
					name:    path.Base(clean),
					size:    int64(len(live)),
					mode:    0o444,
					modTime: time.Now(),
				}, false, nil
			}
			// Fallback to sentinel script if gateway is unreachable
		}
	}

	// 2. Normal file in the Artifacts Git tree (lazy blob hydration from Git!)
	if entry, ok := snap.Files[clean]; ok {
		blob, readErr := m.store.ReadBlob(entry.OID)
		if readErr != nil {
			return nil, memFileInfo{}, false, readErr
		}
		return blob, memFileInfo{
			name:    path.Base(clean),
			size:    int64(len(blob)),
			mode:    gitFileMode(entry.Executable),
			modTime: snap.LoadedAt,
		}, false, nil
	}

	// 3. Dynamic URI template child lookup! e.g. resources/records/team/42 -> expands :id!
	if m.hydrator.Enabled() {
		if live, info, ok := m.resolveTemplateChild(snap, clean, forStat); ok {
			return live, info, false, nil
		}
	}

	return nil, memFileInfo{}, false, os.ErrNotExist
}

func (m *McpfsVolumeFS) resolveTemplateChild(snap *TreeSnapshot, clean string, forStat bool) ([]byte, memFileInfo, bool) {
	parentDir := path.Dir(clean)
	if parentDir == "." {
		parentDir = ""
	}
	base := path.Base(clean)
	if isIgnoredMetadataProbe(base) {
		return nil, memFileInfo{}, false
	}
	tpls, ok := snap.TemplateDirs[parentDir]
	if !ok {
		return nil, memFileInfo{}, false
	}
	for _, tpl := range tpls {
		if base == tpl.SentinelRel {
			continue
		}
		uri := expandTemplateURI(tpl.URITemplate, tpl.ParamName, base)
		live, fetchErr := m.hydrate(snap.Manifest, tpl.Server, uri, forStat)
		if fetchErr != nil {
			continue
		}
		return live, memFileInfo{
			name:    base,
			size:    int64(len(live)),
			mode:    0o444,
			modTime: time.Now(),
		}, true
	}
	return nil, memFileInfo{}, false
}

func (m *McpfsVolumeFS) Stat(filename string) (os.FileInfo, error) {
	snap := m.store.Snapshot()
	clean := cleanRel(filename)

	if clean == "" {
		return memFileInfo{name: "/", mode: fs.ModeDir | 0o555, modTime: snap.LoadedAt, isDir: true}, nil
	}
	if _, ok := snap.Dirs[clean]; ok {
		return memFileInfo{name: path.Base(clean), mode: fs.ModeDir | 0o555, modTime: snap.LoadedAt, isDir: true}, nil
	}
	// For non-dynamic Git files (or when hydration is disabled), avoid hydrating the blob on Stat!
	_, isDyn := snap.DynamicResources[clean]
	if !m.hydrator.Enabled() || !isDyn {
		if entry, ok := snap.Files[clean]; ok {
			return memFileInfo{
				name:    path.Base(clean),
				size:    entry.Size,
				mode:    gitFileMode(entry.Executable),
				modTime: snap.LoadedAt,
			}, nil
		}
	}

	_, info, _, err := m.resolve(clean, true)
	if err != nil {
		return nil, err
	}
	return info, nil
}

func (m *McpfsVolumeFS) Lstat(filename string) (os.FileInfo, error) {
	return m.Stat(filename)
}

func (m *McpfsVolumeFS) Open(filename string) (billy.File, error) {
	data, _, isDir, err := m.resolve(filename, false)
	if err != nil {
		return nil, err
	}
	if isDir {
		return nil, os.ErrInvalid
	}
	return &memReadFile{name: filename, reader: bytes.NewReader(data)}, nil
}

func (m *McpfsVolumeFS) OpenFile(filename string, flag int, _ os.FileMode) (billy.File, error) {
	if flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0 {
		return nil, os.ErrPermission
	}
	return m.Open(filename)
}

func (m *McpfsVolumeFS) ReadDir(dirPath string) ([]os.FileInfo, error) {
	snap := m.store.Snapshot()
	clean := cleanRel(dirPath)
	children, ok := snap.Dirs[clean]
	if !ok {
		return nil, os.ErrNotExist
	}
	out := make([]os.FileInfo, 0, len(children))
	for _, name := range children {
		childPath := name
		if clean != "" {
			childPath = clean + "/" + name
		}
		if _, isDir := snap.Dirs[childPath]; isDir {
			out = append(out, memFileInfo{
				name:    name,
				mode:    fs.ModeDir | 0o555,
				modTime: snap.LoadedAt,
				isDir:   true,
			})
			continue
		}
		if entry, isFile := snap.Files[childPath]; isFile {
			mode := gitFileMode(entry.Executable)
			if m.hydrator.Enabled() {
				if _, isDyn := snap.DynamicResources[childPath]; isDyn {
					mode = 0o444
				}
			}
			// Never trigger live RPCs on ReadDir (`ls`)!
			out = append(out, memFileInfo{
				name:    name,
				size:    entry.Size,
				mode:    mode,
				modTime: snap.LoadedAt,
			})
		}
	}
	return out, nil
}

func (m *McpfsVolumeFS) Join(elem ...string) string { return path.Join(elem...) }
func (m *McpfsVolumeFS) Root() string               { return "/" }
func (m *McpfsVolumeFS) Capabilities() billy.Capability {
	return billy.ReadCapability
}

// Read-only stubs required by billy.Filesystem
func (m *McpfsVolumeFS) Create(string) (billy.File, error)           { return nil, os.ErrPermission }
func (m *McpfsVolumeFS) TempFile(string, string) (billy.File, error) { return nil, os.ErrPermission }
func (m *McpfsVolumeFS) Rename(string, string) error                 { return os.ErrPermission }
func (m *McpfsVolumeFS) Remove(string) error                         { return os.ErrPermission }
func (m *McpfsVolumeFS) MkdirAll(string, os.FileMode) error          { return os.ErrPermission }
func (m *McpfsVolumeFS) Symlink(string, string) error                { return os.ErrPermission }
func (m *McpfsVolumeFS) Readlink(string) (string, error)             { return "", os.ErrInvalid }
func (m *McpfsVolumeFS) Chroot(string) (billy.Filesystem, error)     { return m, nil }

var _ io.ReaderAt = (*memReadFile)(nil)
