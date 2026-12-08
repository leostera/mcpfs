package main

import (
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"time"

	nfs "github.com/willscott/go-nfs"
	nfshelper "github.com/willscott/go-nfs/helpers"
)

const (
	proactiveTokenRefreshInterval = 45 * time.Minute
	reactiveRefreshCooldown       = 10 * time.Second
	nfsHandleCacheSize            = 16384
)

type DaemonOptions struct {
	Bundle          string
	Remote          string
	CloneToken      string
	GatewayToken    string
	GatewayURL      string
	Branch          string
	MountPoint      string
	CacheDir        string
	TTL             time.Duration
	RefreshInterval time.Duration
	NoHydrate       bool
	ReadyFD         int
	LogPath         string
}

type tokenRefreshManager struct {
	bundle   string
	store    *GitArtifactStore
	hydrator *SentinelHydrator

	mu            sync.Mutex
	lastRefreshed time.Time
	lastCloneTok  string
	lastGwTok     string
}

func newTokenRefreshManager(bundle string, store *GitArtifactStore, hydrator *SentinelHydrator) *tokenRefreshManager {
	return &tokenRefreshManager{
		bundle:   bundle,
		store:    store,
		hydrator: hydrator,
	}
}

func (m *tokenRefreshManager) refreshTokens(force bool) (string, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if !force && !m.lastRefreshed.IsZero() && time.Since(m.lastRefreshed) < reactiveRefreshCooldown {
		return m.lastCloneTok, m.lastGwTok, nil
	}

	cfg, err := loadConfig()
	if err != nil {
		return "", "", fmt.Errorf("load cli config for token refresh: %w", err)
	}
	res, err := NewApiClient(*cfg).MintTokens(m.bundle)
	if err != nil {
		return "", "", fmt.Errorf("mint fresh tokens for %q: %w", m.bundle, err)
	}

	if err := m.store.UpdateToken(res.CloneToken); err != nil {
		log.Printf("warning: update git remote token: %v", err)
	}
	if m.hydrator != nil {
		m.hydrator.UpdateToken(res.GatewayToken)
	}
	if err := saveBundleToken(m.bundle, res.GatewayToken); err != nil {
		log.Printf("warning: save refreshed bundle token: %v", err)
	}

	m.lastRefreshed = time.Now()
	m.lastCloneTok = res.CloneToken
	m.lastGwTok = res.GatewayToken
	log.Printf("refreshed Artifacts & gateway tokens for bundle %q", m.bundle)
	return res.CloneToken, res.GatewayToken, nil
}

func runDaemon(opts DaemonOptions) error {
	absMount, err := filepath.Abs(opts.MountPoint)
	if err != nil {
		return fmt.Errorf("invalid mount path: %w", err)
	}
	if err := os.MkdirAll(absMount, 0o755); err != nil {
		return fmt.Errorf("failed to create mount dir %s: %w", absMount, err)
	}

	repoCache, cleanupCache, err := resolveCacheDir(opts.CacheDir)
	if err != nil {
		return err
	}
	defer cleanupCache()

	store, err := NewGitArtifactStore(opts.Remote, opts.CloneToken, opts.Branch, repoCache)
	if err != nil {
		return fmt.Errorf("failed to open Artifacts repo: %w", err)
	}

	var hydrator *SentinelHydrator
	if !opts.NoHydrate {
		hydrator = NewSentinelHydrator(opts.GatewayURL, opts.GatewayToken, opts.TTL)
	}

	var tokenMgr *tokenRefreshManager
	if opts.Bundle != "" {
		tokenMgr = newTokenRefreshManager(opts.Bundle, store, hydrator)
		store.SetTokenRefresher(func() (string, error) {
			cloneTok, _, refErr := tokenMgr.refreshTokens(false)
			return cloneTok, refErr
		})
		if hydrator != nil {
			hydrator.SetTokenRefresher(func() (string, error) {
				_, gwTok, refErr := tokenMgr.refreshTokens(false)
				return gwTok, refErr
			})
		}
	}

	listener, serveErr, err := startNFSServer(store, hydrator)
	if err != nil {
		return err
	}
	port := listener.Addr().(*net.TCPAddr).Port

	if err := mountLoopbackNFS(port, absMount); err != nil {
		closeLogged(listener, "nfs listener")
		return fmt.Errorf("native NFS mount failed: %w", err)
	}

	announceReady(opts, store.Snapshot(), absMount, port, hydrator.Enabled())

	stopRefresh := startRefreshLoop(store, tokenMgr, opts.Bundle, opts.RefreshInterval)
	waitForShutdown(absMount, serveErr)

	close(stopRefresh)
	unmountVolume(absMount)
	if opts.Bundle != "" {
		removeMountRecord(opts.Bundle)
	}
	closeLogged(listener, "nfs listener")
	return nil
}

func resolveCacheDir(configured string) (string, func(), error) {
	if configured != "" {
		return configured, func() {}, nil
	}
	tmp, err := os.MkdirTemp("", "mcpfs-artifacts-git-")
	if err != nil {
		return "", nil, fmt.Errorf("failed to create temp cache dir: %w", err)
	}
	cleanup := func() {
		if rmErr := os.RemoveAll(tmp); rmErr != nil {
			log.Printf("warning: remove temp cache %s: %v", tmp, rmErr)
		}
	}
	return filepath.Join(tmp, "repo.git"), cleanup, nil
}

func startNFSServer(store *GitArtifactStore, hydrator *SentinelHydrator) (net.Listener, <-chan error, error) {
	vfs := NewMcpfsVolumeFS(store, hydrator)
	handler := nfshelper.NewCachingHandler(nfshelper.NewNullAuthHandler(vfs), nfsHandleCacheSize)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, nil, fmt.Errorf("failed to listen on loopback: %w", err)
	}
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- nfs.Serve(listener, handler)
	}()
	return listener, serveErr, nil
}

func announceReady(opts DaemonOptions, snap *TreeSnapshot, absMount string, port int, hydrate bool) {
	gwURL := opts.GatewayURL
	if gwURL == "" && snap.Manifest != nil {
		gwURL = snap.Manifest.GatewayURL
	}
	if opts.Bundle != "" {
		rec := MountRecord{
			Bundle:     opts.Bundle,
			MountPoint: absMount,
			PID:        os.Getpid(),
			Port:       port,
			Head:       snap.Head,
			Remote:     opts.Remote,
			GatewayURL: gwURL,
			Hydrate:    hydrate,
			StartedAt:  time.Now().UTC().Format(time.RFC3339),
			LogPath:    opts.LogPath,
		}
		if err := saveMountRecord(rec); err != nil {
			log.Printf("warning: save mount record: %v", err)
		}
	}

	readyLine := fmt.Sprintf("READY mount=%s port=%d head=%s hydrate=%t\n", absMount, port, snap.Head, hydrate)
	fmt.Print(readyLine)
	if opts.ReadyFD > 0 {
		if f := os.NewFile(uintptr(opts.ReadyFD), "ready-pipe"); f != nil {
			if _, err := f.WriteString(readyLine); err != nil {
				log.Printf("warning: write ready pipe: %v", err)
			}
			closeLogged(f, "ready pipe")
		}
	}
}

func startRefreshLoop(
	store *GitArtifactStore,
	tokenMgr *tokenRefreshManager,
	bundle string,
	interval time.Duration,
) chan struct{} {
	stopCh := make(chan struct{})
	sighup := make(chan os.Signal, 1)
	signal.Notify(sighup, syscall.SIGHUP)

	go func() {
		defer signal.Stop(sighup)

		var tickerC <-chan time.Time
		if interval > 0 {
			t := time.NewTicker(interval)
			defer t.Stop()
			tickerC = t.C
		}

		var tokenTickerC <-chan time.Time
		if tokenMgr != nil {
			tt := time.NewTicker(proactiveTokenRefreshInterval)
			defer tt.Stop()
			tokenTickerC = tt.C
		}

		for {
			select {
			case <-stopCh:
				return
			case <-tickerC:
				refreshStore(store, bundle, false)
			case <-tokenTickerC:
				if _, _, err := tokenMgr.refreshTokens(true); err != nil {
					log.Printf("proactive token refresh warning: %v", err)
				}
			case <-sighup:
				refreshStore(store, bundle, true)
			}
		}
	}()
	return stopCh
}

func refreshStore(store *GitArtifactStore, bundle string, announce bool) {
	if err := store.Fetch(); err != nil {
		log.Printf("refresh warning: %v", err)
		return
	}
	newHead := store.Snapshot().Head
	if bundle != "" {
		if rec, err := loadMountRecord(bundle); err == nil {
			rec.Head = newHead
			if saveErr := saveMountRecord(*rec); saveErr != nil {
				log.Printf("warning: update mount record: %v", saveErr)
			}
		}
	}
	if announce {
		fmt.Printf("REFRESHED head=%s\n", newHead)
	}
}

func waitForShutdown(absMount string, serveErr <-chan error) {
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)
	select {
	case sig := <-sigCh:
		log.Printf("received %s, unmounting %s...", sig, absMount)
	case err := <-serveErr:
		log.Printf("nfs server exited: %v", err)
	}
}

func closeLogged(c interface{ Close() error }, label string) {
	if err := c.Close(); err != nil {
		log.Printf("warning: close %s: %v", label, err)
	}
}

func mountLoopbackNFS(port int, mountPoint string) error {
	if runtime.GOOS != "darwin" {
		return fmt.Errorf("native loopback mount helper currently targets macOS (darwin); got %s", runtime.GOOS)
	}
	opts := fmt.Sprintf(
		"nolocks,vers=3,tcp,rsize=65536,wsize=65536,noac,port=%d,mountport=%d,soft,timeo=10",
		port,
		port,
	)
	cmd := exec.Command("/sbin/mount_nfs", "-o", opts, "127.0.0.1:/", mountPoint)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("mount_nfs: %w: %s", err, string(out))
	}
	return nil
}

func unmountVolume(mountPoint string) {
	if err := exec.Command("/sbin/umount", mountPoint).Run(); err != nil {
		if forceErr := exec.Command("/sbin/umount", "-f", mountPoint).Run(); forceErr != nil {
			log.Printf("warning: unmount %s: %v", mountPoint, forceErr)
		}
	}
}
