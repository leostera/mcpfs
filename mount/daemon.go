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
	"syscall"
	"time"

	nfs "github.com/willscott/go-nfs"
	nfshelper "github.com/willscott/go-nfs/helpers"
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

func runDaemon(opts DaemonOptions) error {
	absMount, err := filepath.Abs(opts.MountPoint)
	if err != nil {
		return fmt.Errorf("invalid mount path: %w", err)
	}
	if err := os.MkdirAll(absMount, 0o755); err != nil {
		return fmt.Errorf("failed to create mount dir %s: %w", absMount, err)
	}

	repoCache := opts.CacheDir
	tempCache := false
	if repoCache == "" {
		tmp, err := os.MkdirTemp("", "mcpfs-artifacts-git-")
		if err != nil {
			return fmt.Errorf("failed to create temp cache dir: %w", err)
		}
		repoCache = filepath.Join(tmp, "repo.git")
		tempCache = true
		defer os.RemoveAll(tmp)
	}

	store, err := NewGitArtifactStore(opts.Remote, opts.CloneToken, opts.Branch, repoCache)
	if err != nil {
		return fmt.Errorf("failed to open Artifacts repo: %w", err)
	}

	var hydrator *SentinelHydrator
	if !opts.NoHydrate {
		hydrator = NewSentinelHydrator(opts.GatewayURL, opts.GatewayToken, opts.TTL)
	}

	vfs := NewMcpfsVolumeFS(store, hydrator)
	handler := nfshelper.NewCachingHandler(nfshelper.NewNullAuthHandler(vfs), 4096)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("failed to listen on loopback: %w", err)
	}
	port := listener.Addr().(*net.TCPAddr).Port

	serveErr := make(chan error, 1)
	go func() {
		serveErr <- nfs.Serve(listener, handler)
	}()

	if err := mountLoopbackNFS(port, absMount); err != nil {
		_ = listener.Close()
		if tempCache {
			_ = os.RemoveAll(filepath.Dir(repoCache))
		}
		return fmt.Errorf("native NFS mount failed: %w", err)
	}

	snap := store.Snapshot()
	gwURL := opts.GatewayURL
	if gwURL == "" && snap.Manifest != nil {
		gwURL = snap.Manifest.GatewayURL
	}

	if opts.Bundle != "" {
		_ = saveMountRecord(MountRecord{
			Bundle:     opts.Bundle,
			MountPoint: absMount,
			PID:        os.Getpid(),
			Port:       port,
			Head:       snap.Head,
			Remote:     opts.Remote,
			GatewayURL: gwURL,
			Hydrate:    hydrator.Enabled(),
			StartedAt:  time.Now().UTC().Format(time.RFC3339),
			LogPath:    opts.LogPath,
		})
	}

	readyLine := fmt.Sprintf(
		"READY mount=%s port=%d head=%s hydrate=%t\n",
		absMount,
		port,
		snap.Head,
		hydrator.Enabled(),
	)
	fmt.Print(readyLine)
	if opts.ReadyFD > 0 {
		if f := os.NewFile(uintptr(opts.ReadyFD), "ready-pipe"); f != nil {
			_, _ = f.WriteString(readyLine)
			_ = f.Close()
		}
	}

	// Background refresh + SIGHUP on-demand refresh
	stopRefresh := make(chan struct{})
	sighup := make(chan os.Signal, 1)
	signal.Notify(sighup, syscall.SIGHUP)
	go func() {
		var tickerC <-chan time.Time
		if opts.RefreshInterval > 0 {
			t := time.NewTicker(opts.RefreshInterval)
			defer t.Stop()
			tickerC = t.C
		}
		refreshOnce := func(announce bool) {
			if err := store.Fetch(); err != nil {
				log.Printf("refresh warning: %v", err)
				return
			}
			newHead := store.Snapshot().Head
			if opts.Bundle != "" {
				if rec, err := loadMountRecord(opts.Bundle); err == nil {
					rec.Head = newHead
					_ = saveMountRecord(*rec)
				}
			}
			if announce {
				fmt.Printf("REFRESHED head=%s\n", newHead)
			}
		}
		for {
			select {
			case <-stopRefresh:
				return
			case <-tickerC:
				refreshOnce(false)
			case <-sighup:
				refreshOnce(true)
			}
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		log.Printf("received %s, unmounting %s...", sig, absMount)
	case err := <-serveErr:
		log.Printf("nfs server exited: %v", err)
	}

	close(stopRefresh)
	unmountVolume(absMount)
	if opts.Bundle != "" {
		removeMountRecord(opts.Bundle)
	}
	_ = listener.Close()
	return nil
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
		_ = exec.Command("/sbin/umount", "-f", mountPoint).Run()
	}
}
