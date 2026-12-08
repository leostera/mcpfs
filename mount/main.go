package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

type stringSliceFlag []string

func (s *stringSliceFlag) String() string { return strings.Join(*s, ", ") }
func (s *stringSliceFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}

	cmd := os.Args[1]
	args := os.Args[2:]

	// Backward compatibility: if invoked directly with --remote/--mount (used by smoke-volume.ts)
	if strings.HasPrefix(cmd, "-") {
		if err := cmdDaemon(os.Args[1:]); err != nil {
			fatal(err)
		}
		return
	}

	var err error
	switch cmd {
	case "login":
		err = cmdLogin(args)
	case "whoami":
		err = cmdWhoami()
	case "logout":
		err = cmdLogout()
	case "add":
		err = cmdAdd(args)
	case "rm", "remove":
		err = cmdRemove(args)
	case "apply":
		err = cmdApply(args)
	case "show", "inspect":
		err = cmdShow(args)
	case "sync":
		err = cmdSync(args)
	case "mount":
		err = cmdMount(args)
	case "unmount", "umount":
		err = cmdUnmount(args)
	case "refresh":
		err = cmdRefresh(args)
	case "status", "ls":
		err = cmdStatus()
	case "logs":
		err = cmdLogs(args)
	case "_daemon":
		err = cmdDaemon(args)
	case "-h", "--help", "help":
		printUsage()
	default:
		fmt.Fprintf(os.Stderr, "mcpfs: unknown command %q\n\n", cmd)
		printUsage()
		os.Exit(2)
	}

	if err != nil {
		fatal(err)
	}
}

func fatal(err error) {
	fmt.Fprintf(os.Stderr, "mcpfs: %v\n", err)
	os.Exit(1)
}

func printUsage() {
	fmt.Print(`mcpfs — manage Cloudflare Artifacts MCP volumes natively on macOS

Auth:
  mcpfs login <url> [--access | --token <token>]   Authenticate against your mcpfs gateway
  mcpfs whoami                                     Show current gateway & identity
  mcpfs logout                                     Clear saved auth config

Bundles (upstream MCP servers):
  mcpfs add <bundle> <name> <mcp-url> [flags]      Add or update an MCP server in a bundle
  mcpfs rm <bundle> <name>                         Remove an MCP server from a bundle
  mcpfs apply <bundle> -f <file.json>              Apply a declarative bundle JSON file
  mcpfs show <bundle>                              Show bundle servers & last sync commit
  mcpfs sync <bundle>                              Discover MCPs & commit to Cloudflare Artifacts

Volumes (native macOS NFSv3, no sudo / no macFUSE):
  mcpfs mount <bundle> [--dir <path>] [--sync]     Mount bundle as a native macOS volume
  mcpfs unmount <bundle | --all>                   Unmount a volume & stop its daemon
  mcpfs refresh <bundle> [--sync]                  Pull latest Artifacts commit into mounted volume
  mcpfs status                                     List mounted volumes & HEAD commits
  mcpfs logs <bundle>                              Print daemon logs for a mounted volume
`)
}

func cmdLogin(args []string) error {
	fs := flag.NewFlagSet("login", flag.ExitOnError)
	useAccess := fs.Bool("access", false, "Authenticate via Cloudflare Access (cloudflared)")
	bearerToken := fs.String("token", "", "Authenticate with a static bearer token")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: mcpfs login <gateway-url> [--access | --token <token>]")
	}

	rawURL := strings.TrimRight(fs.Arg(0), "/")
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return fmt.Errorf("invalid gateway URL %q (must start with http:// or https://)", rawURL)
	}

	isLocal := parsed.Hostname() == "127.0.0.1" || parsed.Hostname() == "localhost"
	mode := AuthLocal
	switch {
	case *useAccess:
		mode = AuthAccess
	case *bearerToken != "":
		mode = AuthBearer
	case !isLocal:
		// Default remote HTTPS deployments to Cloudflare Access when cloudflared is present.
		if _, lookErr := exec.LookPath("cloudflared"); lookErr == nil {
			mode = AuthAccess
		}
	}

	if mode == AuthAccess {
		if _, err := fetchCloudflaredAccessToken(rawURL); err != nil {
			fmt.Printf("Opening Cloudflare Access login for %s...\n", rawURL)
			if loginErr := runCloudflaredLogin(rawURL); loginErr != nil {
				return loginErr
			}
		}
	}

	cfg := CliConfig{
		GatewayURL: rawURL,
		AuthMode:   mode,
		Token:      *bearerToken,
	}

	client := NewApiClient(cfg)
	who, err := client.Whoami()
	if err != nil {
		return fmt.Errorf("login check failed against %s: %w", rawURL, err)
	}
	cfg.User = who.User
	if err := saveConfig(cfg); err != nil {
		return err
	}

	fmt.Printf("Logged in to %s\n", cfg.GatewayURL)
	fmt.Printf("  mode: %s\n", cfg.AuthMode)
	fmt.Printf("  user: %s\n", cfg.User)
	return nil
}

func cmdWhoami() error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	who, err := NewApiClient(*cfg).Whoami()
	if err != nil {
		return err
	}
	fmt.Printf("gateway: %s\nmode:    %s\nuser:    %s\n", cfg.GatewayURL, who.AuthMode, who.User)
	return nil
}

func cmdLogout() error {
	p, err := configFilePath()
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	fmt.Println("Logged out.")
	return nil
}

func cmdAdd(args []string) error {
	fs := flag.NewFlagSet("add", flag.ExitOnError)
	var headers stringSliceFlag
	var staticRes stringSliceFlag
	var explicitRes stringSliceFlag
	fs.Var(&headers, "header", "Upstream HTTP header Key=Value (repeatable)")
	fs.Var(&staticRes, "static", "Resource URI to snapshot statically into Git (repeatable)")
	fs.Var(&explicitRes, "resource", "Explicit concrete resource URI to register (repeatable)")
	resourceMode := fs.String("resource-mode", "dynamic", "Default mode for listed resources: dynamic or static")
	doSync := fs.Bool("sync", false, "Sync bundle to Artifacts immediately after adding")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 3 {
		return fmt.Errorf("usage: mcpfs add <bundle> <server-name> <mcp-url> [--header K=V] [--static URI] [--resource URI] [--sync]")
	}

	bundle := fs.Arg(0)
	serverName := fs.Arg(1)
	serverURL := fs.Arg(2)

	// Note: Go's flag.FlagSet stops parsing at the first positional arg, so also parse flags after positional args!
	if fs.NArg() > 3 {
		if err := fs.Parse(fs.Args()[3:]); err != nil {
			return err
		}
	}

	headerMap := make(map[string]string)
	for _, h := range headers {
		k, v, ok := strings.Cut(h, "=")
		if !ok || strings.TrimSpace(k) == "" {
			return fmt.Errorf("invalid --header %q (expected Key=Value)", h)
		}
		headerMap[strings.TrimSpace(k)] = v
	}

	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	client := NewApiClient(*cfg)

	// Load existing local server manifest (so headers of other servers are preserved client-side when updating).
	// For existing servers on the gateway without local secret copies, we preserve their URL & settings cleanly.
	var servers []ServerConfigInput
	if existing, err := client.GetBundle(bundle); err == nil {
		for _, s := range existing.Servers {
			if s.Name == serverName {
				continue
			}
			servers = append(servers, ServerConfigInput{
				Name:            s.Name,
				URL:             s.URL,
				ResourceMode:    s.ResourceMode,
				StaticResources: s.StaticResources,
				Resources:       s.Resources,
			})
		}
	}

	entry := ServerConfigInput{
		Name:            serverName,
		URL:             serverURL,
		ResourceMode:    *resourceMode,
		StaticResources: staticRes,
		Resources:       explicitRes,
	}
	if len(headerMap) > 0 {
		entry.Headers = headerMap
	}
	servers = append(servers, entry)

	// Merge any locally stored server secrets for sibling servers so `mcpfs add` doesn't wipe another server's header.
	mergeSavedServerHeaders(bundle, servers)
	if len(headerMap) > 0 {
		saveLocalServerHeaders(bundle, serverName, headerMap)
	}

	res, err := client.SetBundle(bundle, servers)
	if err != nil {
		return err
	}
	fmt.Printf("Configured bundle %q (%d server(s)):\n", res.Bundle, len(res.Servers))
	for _, s := range res.Servers {
		authTag := ""
		if s.HasHeaders {
			authTag = " [auth headers]"
		}
		fmt.Printf("  - %-12s %s%s\n", s.Name, s.URL, authTag)
	}

	if *doSync {
		return doSyncBundle(client, bundle)
	}
	return nil
}

func cmdRemove(args []string) error {
	if len(args) < 2 {
		return fmt.Errorf("usage: mcpfs rm <bundle> <server-name>")
	}
	bundle, serverName := args[0], args[1]
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	client := NewApiClient(*cfg)
	existing, err := client.GetBundle(bundle)
	if err != nil {
		return err
	}
	var next []ServerConfigInput
	removed := false
	for _, s := range existing.Servers {
		if s.Name == serverName {
			removed = true
			continue
		}
		next = append(next, ServerConfigInput{
			Name:            s.Name,
			URL:             s.URL,
			ResourceMode:    s.ResourceMode,
			StaticResources: s.StaticResources,
			Resources:       s.Resources,
		})
	}
	if !removed {
		return fmt.Errorf("server %q not found in bundle %q", serverName, bundle)
	}
	if len(next) == 0 {
		return fmt.Errorf("cannot remove the last server from bundle %q", bundle)
	}
	mergeSavedServerHeaders(bundle, next)
	if _, err := client.SetBundle(bundle, next); err != nil {
		return err
	}
	fmt.Printf("Removed %q from bundle %q (%d server(s) remaining).\n", serverName, bundle, len(next))
	return nil
}

func cmdApply(args []string) error {
	fs := flag.NewFlagSet("apply", flag.ExitOnError)
	filePath := fs.String("f", "", "Path to bundle JSON file")
	doSync := fs.Bool("sync", false, "Sync bundle after applying")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: mcpfs apply <bundle> -f <bundle.json> [--sync]")
	}
	bundle := fs.Arg(0)
	if fs.NArg() > 1 {
		if err := fs.Parse(fs.Args()[1:]); err != nil {
			return err
		}
	}
	if *filePath == "" {
		return fmt.Errorf("missing -f <bundle.json>")
	}

	raw, err := os.ReadFile(*filePath)
	if err != nil {
		return err
	}
	var doc struct {
		Servers []ServerConfigInput `json:"servers"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("invalid JSON in %s: %w", *filePath, err)
	}
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	client := NewApiClient(*cfg)
	res, err := client.SetBundle(bundle, doc.Servers)
	if err != nil {
		return err
	}
	fmt.Printf("Applied %d server(s) to bundle %q.\n", len(res.Servers), res.Bundle)
	if *doSync {
		return doSyncBundle(client, bundle)
	}
	return nil
}

func cmdShow(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: mcpfs show <bundle>")
	}
	bundle := args[0]
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	res, err := NewApiClient(*cfg).GetBundle(bundle)
	if err != nil {
		return err
	}
	fmt.Printf("bundle:  %s\ngateway: %s\nservers:\n", res.Bundle, cfg.GatewayURL)
	for _, s := range res.Servers {
		authTag := ""
		if s.HasHeaders {
			authTag = " [auth]"
		}
		fmt.Printf("  - %-12s %s (%s)%s\n", s.Name, s.URL, s.ResourceMode, authTag)
	}
	if res.LastSync != nil {
		s := res.LastSync
		fmt.Printf("last sync:\n")
		fmt.Printf("  repo:    %s\n", s.Repo)
		fmt.Printf("  commit:  %s (changed=%t)\n", shortSha(s.Commit), s.Changed)
		fmt.Printf("  summary: %d tools, %d static / %d dynamic resources, %d templates, %d skills (%d files)\n",
			s.Summary.Tools, s.Summary.StaticResources, s.Summary.DynamicResources,
			s.Summary.ResourceTemplates, s.Summary.Skills, s.Summary.Files)
	}
	return nil
}

func cmdSync(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: mcpfs sync <bundle>")
	}
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	return doSyncBundle(NewApiClient(*cfg), args[0])
}

func doSyncBundle(client *ApiClient, bundle string) error {
	res, err := client.SyncBundle(bundle)
	if err != nil {
		return err
	}
	if err := saveBundleToken(bundle, res.GatewayToken); err != nil {
		return err
	}
	status := "up-to-date"
	if res.Changed {
		status = "committed"
	}
	fmt.Printf("Synced %q -> %s (%s, commit %s)\n", bundle, res.Repo, status, shortSha(res.Commit))
	fmt.Printf("  %d servers | %d tools | %d static + %d dynamic resources | %d templates | %d skills | %d files\n",
		res.Summary.Servers, res.Summary.Tools, res.Summary.StaticResources,
		res.Summary.DynamicResources, res.Summary.ResourceTemplates, res.Summary.Skills, res.Summary.Files)

	// If this bundle is already mounted, nudge the mount daemon via SIGHUP!
	if rec, err := loadMountRecord(bundle); err == nil && isProcessAlive(rec.PID) {
		if err := syscall.Kill(rec.PID, syscall.SIGHUP); err == nil {
			fmt.Printf("  refreshed mounted volume at %s\n", rec.MountPoint)
		}
	}
	return nil
}

func cmdMount(args []string) error {
	fs := flag.NewFlagSet("mount", flag.ExitOnError)
	mountDir := fs.String("dir", "", "Mount directory (default: ~/mcpfs/<bundle>)")
	ttl := fs.Duration("ttl", 1*time.Second, "Sentinel hydration cache TTL")
	refresh := fs.Duration("refresh", 5*time.Second, "Background git fetch interval")
	noHydrate := fs.Bool("no-hydrate", false, "Disable live sentinel hydration")
	foreground := fs.Bool("foreground", false, "Run daemon in the foreground")
	doSync := fs.Bool("sync", false, "Sync bundle before mounting")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: mcpfs mount <bundle> [--dir <path>] [--sync] [--foreground]")
	}
	bundle := fs.Arg(0)
	if fs.NArg() > 1 {
		if err := fs.Parse(fs.Args()[1:]); err != nil {
			return err
		}
	}

	if existing, err := loadMountRecord(bundle); err == nil && isProcessAlive(existing.PID) {
		return fmt.Errorf("bundle %q is already mounted at %s (pid %d)", bundle, existing.MountPoint, existing.PID)
	}

	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	client := NewApiClient(*cfg)

	var remote, cloneToken, gatewayToken string
	if *doSync {
		syncRes, err := client.SyncBundle(bundle)
		if err != nil {
			return err
		}
		remote, cloneToken, gatewayToken = syncRes.Remote, syncRes.CloneToken, syncRes.GatewayToken
	} else {
		tokRes, err := client.MintTokens(bundle)
		if err != nil {
			var apiErr *ApiError
			if errors.As(err, &apiErr) && apiErr.Status == 404 {
				// Auto-sync on first mount!
				fmt.Printf("Bundle %q not synced yet — syncing to Cloudflare Artifacts...\n", bundle)
				syncRes, syncErr := client.SyncBundle(bundle)
				if syncErr != nil {
					return syncErr
				}
				remote, cloneToken, gatewayToken = syncRes.Remote, syncRes.CloneToken, syncRes.GatewayToken
			} else {
				return err
			}
		} else {
			remote, cloneToken, gatewayToken = tokRes.Remote, tokRes.CloneToken, tokRes.GatewayToken
		}
	}

	if err := saveBundleToken(bundle, gatewayToken); err != nil {
		return err
	}

	targetDir := *mountDir
	if targetDir == "" {
		targetDir, err = defaultMountDir(bundle)
		if err != nil {
			return err
		}
	}
	cacheDir, err := bundleCacheDir(bundle)
	if err != nil {
		return err
	}
	logPath, err := mountLogPath(bundle)
	if err != nil {
		return err
	}

	if *foreground {
		return runDaemon(DaemonOptions{
			Bundle:          bundle,
			Remote:          remote,
			CloneToken:      cloneToken,
			GatewayToken:    gatewayToken,
			GatewayURL:      cfg.GatewayURL,
			Branch:          "main",
			MountPoint:      targetDir,
			CacheDir:        cacheDir,
			TTL:             *ttl,
			RefreshInterval: *refresh,
			NoHydrate:       *noHydrate,
			LogPath:         logPath,
		})
	}

	// Spawn detached background daemon and wait on fd 3 ready pipe (zero polling / zero sleep!)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return err
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer logFile.Close()

	readyR, readyW, err := os.Pipe()
	if err != nil {
		return err
	}
	defer readyR.Close()

	exePath, err := os.Executable()
	if err != nil {
		return err
	}

	daemonArgs := []string{
		"_daemon",
		"--bundle", bundle,
		"--remote", remote,
		"--clone-token", cloneToken,
		"--gateway-token", gatewayToken,
		"--gateway-url", cfg.GatewayURL,
		"--mount", targetDir,
		"--cache-dir", cacheDir,
		"--ttl", ttl.String(),
		"--refresh", refresh.String(),
		"--log-path", logPath,
		"--ready-fd", "3",
	}
	if *noHydrate {
		daemonArgs = append(daemonArgs, "--no-hydrate")
	}

	child := exec.Command(exePath, daemonArgs...)
	child.Stdout = logFile
	child.Stderr = logFile
	child.ExtraFiles = []*os.File{readyW}
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

	if err := child.Start(); err != nil {
		_ = readyW.Close()
		return fmt.Errorf("failed to start mount daemon: %w", err)
	}
	_ = readyW.Close()

	// Wait for READY line on pipe
	doneCh := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(readyR)
		if scanner.Scan() {
			doneCh <- scanner.Text()
		} else {
			doneCh <- ""
		}
	}()

	select {
	case line := <-doneCh:
		if !strings.HasPrefix(line, "READY ") {
			tail := readLastLines(logPath, 20)
			return fmt.Errorf("mount daemon exited before becoming ready:\n%s", tail)
		}
		absMount, _ := filepath.Abs(targetDir)
		rec, _ := loadMountRecord(bundle)
		head := ""
		if rec != nil {
			head = shortSha(rec.Head)
		}
		fmt.Printf("Mounted %q at %s\n", bundle, absMount)
		fmt.Printf("  commit:  %s\n", head)
		fmt.Printf("  hydrate: %t (ttl %s)\n", !*noHydrate, ttl.String())
		fmt.Printf("  try:     ls %s\n", absMount)
		fmt.Printf("           %s/search\n", absMount)
		return nil
	case <-time.After(30 * time.Second):
		_ = child.Process.Kill()
		return fmt.Errorf("timed out waiting for mount daemon (see %s)", logPath)
	}
}

func cmdUnmount(args []string) error {
	fs := flag.NewFlagSet("unmount", flag.ExitOnError)
	all := fs.Bool("all", false, "Unmount all mounted mcpfs volumes")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if *all {
		recs, err := listMountRecords()
		if err != nil {
			return err
		}
		if len(recs) == 0 {
			fmt.Println("No mounted mcpfs volumes.")
			return nil
		}
		for _, rec := range recs {
			if err := unmountOne(rec); err != nil {
				fmt.Fprintf(os.Stderr, "warning: %s: %v\n", rec.Bundle, err)
			}
		}
		return nil
	}

	if fs.NArg() < 1 {
		return fmt.Errorf("usage: mcpfs unmount <bundle | --all>")
	}
	bundle := fs.Arg(0)
	rec, err := loadMountRecord(bundle)
	if err != nil {
		return fmt.Errorf("bundle %q is not mounted", bundle)
	}
	return unmountOne(*rec)
}

func unmountOne(rec MountRecord) error {
	if isProcessAlive(rec.PID) {
		_ = syscall.Kill(rec.PID, syscall.SIGTERM)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) && isProcessAlive(rec.PID) {
			time.Sleep(50 * time.Millisecond)
		}
		if isProcessAlive(rec.PID) {
			_ = syscall.Kill(rec.PID, syscall.SIGKILL)
		}
	}
	unmountVolume(rec.MountPoint)
	removeMountRecord(rec.Bundle)
	fmt.Printf("Unmounted %q (%s)\n", rec.Bundle, rec.MountPoint)
	return nil
}

func cmdRefresh(args []string) error {
	fs := flag.NewFlagSet("refresh", flag.ExitOnError)
	doSync := fs.Bool("sync", false, "Sync upstream MCP servers first before refreshing volume")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: mcpfs refresh <bundle> [--sync]")
	}
	bundle := fs.Arg(0)
	if fs.NArg() > 1 {
		if err := fs.Parse(fs.Args()[1:]); err != nil {
			return err
		}
	}

	if *doSync {
		cfg, err := loadConfig()
		if err != nil {
			return err
		}
		return doSyncBundle(NewApiClient(*cfg), bundle)
	}

	rec, err := loadMountRecord(bundle)
	if err != nil || !isProcessAlive(rec.PID) {
		return fmt.Errorf("bundle %q is not currently mounted", bundle)
	}
	if err := syscall.Kill(rec.PID, syscall.SIGHUP); err != nil {
		return err
	}
	fmt.Printf("Triggered refresh for %q at %s (pid %d)\n", bundle, rec.MountPoint, rec.PID)
	return nil
}

func cmdStatus() error {
	recs, err := listMountRecords()
	if err != nil {
		return err
	}
	if len(recs) == 0 {
		fmt.Println("No mounted mcpfs volumes.")
		return nil
	}
	for _, rec := range recs {
		state := "mounted"
		if !isProcessAlive(rec.PID) {
			state = "stale"
		}
		fmt.Printf("%-14s %-8s commit=%-12s mount=%s (pid %d)\n",
			rec.Bundle, state, shortSha(rec.Head), rec.MountPoint, rec.PID)
	}
	return nil
}

func cmdLogs(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: mcpfs logs <bundle>")
	}
	logPath, err := mountLogPath(args[0])
	if err != nil {
		return err
	}
	data, err := os.ReadFile(logPath)
	if err != nil {
		return err
	}
	fmt.Print(string(data))
	return nil
}

func cmdDaemon(args []string) error {
	fs := flag.NewFlagSet("_daemon", flag.ExitOnError)
	bundle := fs.String("bundle", "", "Bundle name")
	remote := fs.String("remote", "", "Cloudflare Artifacts Git remote URL")
	cloneToken := fs.String("clone-token", os.Getenv("ARTIFACTS_TOKEN"), "Artifacts read token")
	gatewayToken := fs.String("gateway-token", os.Getenv("MCPFS_TOKEN"), "Gateway bearer token")
	gatewayURL := fs.String("gateway-url", os.Getenv("MCPFS_GATEWAY_URL"), "Gateway URL override")
	branch := fs.String("branch", "main", "Git branch")
	mountPoint := fs.String("mount", "", "Mount directory")
	cacheDir := fs.String("cache-dir", "", "Bare Git cache directory")
	ttl := fs.Duration("ttl", 1*time.Second, "Sentinel hydration TTL")
	refresh := fs.Duration("refresh", 5*time.Second, "Background fetch interval")
	noHydrate := fs.Bool("no-hydrate", false, "Disable sentinel hydration")
	readyFD := fs.Int("ready-fd", 0, "Optional file descriptor to write READY line to")
	logPath := fs.String("log-path", "", "Daemon log file path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *remote == "" || *mountPoint == "" {
		return fmt.Errorf("_daemon requires --remote and --mount")
	}
	return runDaemon(DaemonOptions{
		Bundle:          *bundle,
		Remote:          *remote,
		CloneToken:      *cloneToken,
		GatewayToken:    *gatewayToken,
		GatewayURL:      *gatewayURL,
		Branch:          *branch,
		MountPoint:      *mountPoint,
		CacheDir:        *cacheDir,
		TTL:             *ttl,
		RefreshInterval: *refresh,
		NoHydrate:       *noHydrate,
		ReadyFD:         *readyFD,
		LogPath:         *logPath,
	})
}

func shortSha(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}

func readLastLines(path string, n int) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.TrimRight(string(data), "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// Keep a local 0600 map of server headers per bundle so `mcpfs add` can upsert one
// server without clearing another server's upstream auth headers.
func serverHeadersFile(bundle string) (string, error) {
	root, err := configRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "upstream-headers", bundle+".json"), nil
}

func saveLocalServerHeaders(bundle, server string, headers map[string]string) {
	p, err := serverHeadersFile(bundle)
	if err != nil {
		return
	}
	all := make(map[string]map[string]string)
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &all)
	}
	all[server] = headers
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	if data, err := json.MarshalIndent(all, "", "  "); err == nil {
		_ = os.WriteFile(p, append(data, '\n'), 0o600)
	}
}

func mergeSavedServerHeaders(bundle string, servers []ServerConfigInput) {
	p, err := serverHeadersFile(bundle)
	if err != nil {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return
	}
	all := make(map[string]map[string]string)
	if json.Unmarshal(raw, &all) != nil {
		return
	}
	for i := range servers {
		if len(servers[i].Headers) == 0 {
			if saved, ok := all[servers[i].Name]; ok && len(saved) > 0 {
				servers[i].Headers = saved
			}
		}
	}
}
