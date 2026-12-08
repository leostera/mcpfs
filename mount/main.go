package main

import (
	"flag"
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

func main() {
	remote := flag.String("remote", "", "Cloudflare Artifacts Git remote URL (required)")
	cloneToken := flag.String("clone-token", os.Getenv("ARTIFACTS_TOKEN"), "Artifacts read token (or ARTIFACTS_TOKEN env)")
	gatewayToken := flag.String("gateway-token", os.Getenv("MCPFS_TOKEN"), "Gateway bearer token for sentinel hydration (or MCPFS_TOKEN env)")
	gatewayURL := flag.String("gateway-url", os.Getenv("MCPFS_GATEWAY_URL"), "Optional Gateway URL override")
	branch := flag.String("branch", "main", "Git branch to mount")
	mountPoint := flag.String("mount", "", "Local directory to mount as a native volume (required)")
	cacheDir := flag.String("cache-dir", "", "Optional directory for bare blobless Git cache")
	ttl := flag.Duration("ttl", 1*time.Second, "Cache TTL for hydrated dynamic MCP resources")
	refreshInterval := flag.Duration("refresh", 5*time.Second, "Background git fetch interval (0 to disable)")
	noHydrate := flag.Bool("no-hydrate", false, "Disable sentinel hydration (serve raw Git scripts only)")
	flag.Parse()

	if *remote == "" || *mountPoint == "" {
		fmt.Fprintf(os.Stderr, "Usage: mcpfs-mount --remote <artifacts-git-url> --mount <dir> [--clone-token ...] [--gateway-token ...]\n")
		os.Exit(2)
	}

	absMount, err := filepath.Abs(*mountPoint)
	if err != nil {
		log.Fatalf("invalid mount path: %v", err)
	}
	if err := os.MkdirAll(absMount, 0o755); err != nil {
		log.Fatalf("failed to create mount dir %s: %v", absMount, err)
	}

	repoCache := *cacheDir
	tempCache := false
	if repoCache == "" {
		tmp, err := os.MkdirTemp("", "mcpfs-artifacts-git-")
		if err != nil {
			log.Fatalf("failed to create temp cache dir: %v", err)
		}
		repoCache = filepath.Join(tmp, "repo.git")
		tempCache = true
		defer os.RemoveAll(tmp)
	}

	store, err := NewGitArtifactStore(*remote, *cloneToken, *branch, repoCache)
	if err != nil {
		log.Fatalf("failed to open Artifacts repo: %v", err)
	}

	var hydrator *SentinelHydrator
	if !*noHydrate {
		hydrator = NewSentinelHydrator(*gatewayURL, *gatewayToken, *ttl)
	}

	vfs := NewMcpfsVolumeFS(store, hydrator)
	handler := nfshelper.NewCachingHandler(nfshelper.NewNullAuthHandler(vfs), 4096)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatalf("failed to listen on loopback: %v", err)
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
		log.Fatalf("native NFS mount failed: %v", err)
	}

	snap := store.Snapshot()
	fmt.Printf(
		"READY mount=%s port=%d head=%s hydrate=%t\n",
		absMount,
		port,
		snap.Head,
		hydrator.Enabled(),
	)

	// Background refresh + SIGHUP on-demand refresh
	stopRefresh := make(chan struct{})
	sighup := make(chan os.Signal, 1)
	signal.Notify(sighup, syscall.SIGHUP)
	go func() {
		var tickerC <-chan time.Time
		if *refreshInterval > 0 {
			t := time.NewTicker(*refreshInterval)
			defer t.Stop()
			tickerC = t.C
		}
		for {
			select {
			case <-stopRefresh:
				return
			case <-tickerC:
				if err := store.Fetch(); err != nil {
					log.Printf("refresh warning: %v", err)
				}
			case <-sighup:
				if err := store.Fetch(); err != nil {
					log.Printf("SIGHUP refresh warning: %v", err)
				} else {
					fmt.Printf("REFRESHED head=%s\n", store.Snapshot().Head)
				}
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
	_ = listener.Close()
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
