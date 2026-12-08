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

// reorderFlags moves flag tokens ahead of positional arguments so Go's stdlib
// flag.FlagSet parses flags regardless of whether users pass them before or
// after positional arguments (e.g. `mcpfs login <url> --token x`).
func reorderFlags(args []string, valueFlags map[string]bool) []string {
	var flags, positionals []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positionals = append(positionals, args[i:]...)
			break
		}
		if strings.HasPrefix(arg, "-") && arg != "-" {
			flags = append(flags, arg)
			if !strings.Contains(arg, "=") {
				name := strings.TrimLeft(arg, "-")
				if valueFlags[name] && i+1 < len(args) {
					i++
					flags = append(flags, args[i])
				}
			}
			continue
		}
		positionals = append(positionals, arg)
	}
	return append(flags, positionals...)
}

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}

	cmd := os.Args[1]
	args := os.Args[2:]

	// Direct flag invocation runs the daemon entrypoint for script automation.
	if strings.HasPrefix(cmd, "-") {
		if err := cmdDaemon(os.Args[1:]); err != nil {
			fmt.Fprintf(os.Stderr, "mcpfs: %v\n", err)
			os.Exit(1)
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
		fmt.Fprintf(os.Stderr, "mcpfs: %v\n", err)
		os.Exit(1)
	}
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
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	useAccess := fs.Bool("access", false, "Authenticate via Cloudflare Access (cloudflared)")
	bearerToken := fs.String("token", "", "Authenticate with a static bearer token")
	if err := fs.Parse(reorderFlags(args, map[string]bool{"token": true})); err != nil {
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

func parseHeaderFlags(headers []string) (map[string]string, error) {
	headerMap := make(map[string]string)
	for _, h := range headers {
		k, v, ok := strings.Cut(h, "=")
		if !ok || strings.TrimSpace(k) == "" {
			return nil, fmt.Errorf("invalid --header %q (expected Key=Value)", h)
		}
		headerMap[strings.TrimSpace(k)] = v
	}
	return headerMap, nil
}

func cmdAdd(args []string) error {
	fs := flag.NewFlagSet("add", flag.ContinueOnError)
	var headers, staticRes, explicitRes stringSliceFlag
	fs.Var(&headers, "header", "Upstream HTTP header Key=Value (repeatable)")
	fs.Var(&staticRes, "static", "Resource URI to snapshot statically into Git (repeatable)")
	fs.Var(&explicitRes, "resource", "Explicit concrete resource URI to register (repeatable)")
	resourceMode := fs.String("resource-mode", "dynamic", "Default mode for listed resources: dynamic or static")
	doSync := fs.Bool("sync", false, "Sync bundle to Artifacts immediately after adding")
	reordered := reorderFlags(args, map[string]bool{
		"header":        true,
		"static":        true,
		"resource":      true,
		"resource-mode": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 3 {
		return fmt.Errorf("usage: mcpfs add <bundle> <server-name> <mcp-url> [--header K=V] [--static URI] [--resource URI] [--sync]")
	}
	bundle, serverName, serverURL := fs.Arg(0), fs.Arg(1), fs.Arg(2)
	if err := validateBundleName(bundle); err != nil {
		return err
	}
	headerMap, err := parseHeaderFlags(headers)
	if err != nil {
		return err
	}
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	client := NewApiClient(*cfg)
	servers, existingURLs, err := existingServersWithout(client, bundle, serverName)
	if err != nil {
		return fmt.Errorf("inspect existing bundle %q: %w", bundle, err)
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
		saveLocalServerHeaders(bundle, serverName, headerMap)
	} else if prevURL, existed := existingURLs[serverName]; existed && prevURL != serverURL {
		// Never silently forward cached auth headers to a different server URL.
		deleteLocalServerHeaders(bundle, serverName)
	}
	servers = append(servers, entry)
	mergeSavedServerHeaders(bundle, servers)

	res, err := client.SetBundle(bundle, servers)
	if err != nil {
		return err
	}
	printConfiguredServers(res)
	if *doSync {
		return doSyncBundle(client, bundle)
	}
	return nil
}

func existingServersWithout(client *ApiClient, bundle, omitName string) ([]ServerConfigInput, map[string]string, error) {
	existing, err := client.GetBundle(bundle)
	if err != nil {
		var apiErr *ApiError
		if errors.As(err, &apiErr) && apiErr.Status == 404 {
			return nil, map[string]string{}, nil
		}
		return nil, nil, err
	}
	var servers []ServerConfigInput
	urls := make(map[string]string, len(existing.Servers))
	for _, s := range existing.Servers {
		urls[s.Name] = s.URL
		if s.Name == omitName {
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
	return servers, urls, nil
}

func printConfiguredServers(res *BundleInspectResponse) {
	fmt.Printf("Configured bundle %q (%d server(s)):\n", res.Bundle, len(res.Servers))
	for _, s := range res.Servers {
		authTag := ""
		if s.HasHeaders {
			authTag = " [auth headers]"
		}
		fmt.Printf("  - %-12s %s%s\n", s.Name, s.URL, authTag)
	}
}

func cmdRemove(args []string) error {
	if len(args) < 2 {
		return fmt.Errorf("usage: mcpfs rm <bundle> <server-name>")
	}
	bundle, serverName := args[0], args[1]
	if err := validateBundleName(bundle); err != nil {
		return err
	}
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
	deleteLocalServerHeaders(bundle, serverName)
	mergeSavedServerHeaders(bundle, next)
	if _, err := client.SetBundle(bundle, next); err != nil {
		return err
	}
	fmt.Printf("Removed %q from bundle %q (%d server(s) remaining).\n", serverName, bundle, len(next))
	return nil
}

func cmdApply(args []string) error {
	fs := flag.NewFlagSet("apply", flag.ContinueOnError)
	filePath := fs.String("f", "", "Path to bundle JSON file")
	doSync := fs.Bool("sync", false, "Sync bundle after applying")
	if err := fs.Parse(reorderFlags(args, map[string]bool{"f": true})); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: mcpfs apply <bundle> -f <bundle.json> [--sync]")
	}
	bundle := fs.Arg(0)
	if err := validateBundleName(bundle); err != nil {
		return err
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
	if err := validateBundleName(bundle); err != nil {
		return err
	}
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
	bundle := args[0]
	if err := validateBundleName(bundle); err != nil {
		return err
	}
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	return doSyncBundle(NewApiClient(*cfg), bundle)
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

	// If this bundle is already mounted, nudge the verified mount daemon via SIGHUP.
	if rec, err := loadMountRecord(bundle); err == nil && isDaemonAlive(*rec) {
		if err := syscall.Kill(rec.PID, syscall.SIGHUP); err == nil {
			fmt.Printf("  refreshed mounted volume at %s\n", rec.MountPoint)
		}
	}
	return nil
}

func resolveMountCredentials(client *ApiClient, bundle string, doSync bool) (string, string, string, error) {
	if doSync {
		syncRes, err := client.SyncBundle(bundle)
		if err != nil {
			return "", "", "", err
		}
		return syncRes.Remote, syncRes.CloneToken, syncRes.GatewayToken, nil
	}
	tokRes, err := client.MintTokens(bundle)
	if err == nil {
		return tokRes.Remote, tokRes.CloneToken, tokRes.GatewayToken, nil
	}
	var apiErr *ApiError
	if errors.As(err, &apiErr) && apiErr.Status == 404 {
		fmt.Printf("Bundle %q not synced yet — syncing to Cloudflare Artifacts...\n", bundle)
		syncRes, syncErr := client.SyncBundle(bundle)
		if syncErr != nil {
			return "", "", "", syncErr
		}
		return syncRes.Remote, syncRes.CloneToken, syncRes.GatewayToken, nil
	}
	return "", "", "", err
}

func cmdMount(args []string) error {
	fs := flag.NewFlagSet("mount", flag.ContinueOnError)
	mountDir := fs.String("dir", "", "Mount directory (default: ~/mcpfs/<bundle>)")
	ttl := fs.Duration("ttl", 1*time.Second, "Sentinel hydration cache TTL")
	refresh := fs.Duration("refresh", 5*time.Second, "Background git fetch interval")
	noHydrate := fs.Bool("no-hydrate", false, "Disable live sentinel hydration")
	foreground := fs.Bool("foreground", false, "Run daemon in the foreground")
	doSync := fs.Bool("sync", false, "Sync bundle before mounting")
	reordered := reorderFlags(args, map[string]bool{
		"dir":     true,
		"ttl":     true,
		"refresh": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: mcpfs mount <bundle> [--dir <path>] [--sync] [--foreground]")
	}
	bundle := fs.Arg(0)
	if err := validateBundleName(bundle); err != nil {
		return err
	}
	if existing, err := loadMountRecord(bundle); err == nil && isDaemonAlive(*existing) {
		return fmt.Errorf("bundle %q is already mounted at %s (pid %d)", bundle, existing.MountPoint, existing.PID)
	}

	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	remote, cloneToken, gatewayToken, err := resolveMountCredentials(NewApiClient(*cfg), bundle, *doSync)
	if err != nil {
		return err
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

	opts := DaemonOptions{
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
	}
	if *foreground {
		return runDaemon(opts)
	}
	return spawnBackgroundDaemon(opts)
}

// buildDaemonArgs intentionally excludes cloneToken and gatewayToken so secrets
// are passed via child environment variables instead of argv (visible in ps).
func buildDaemonArgs(opts DaemonOptions) []string {
	args := []string{
		"_daemon",
		"--bundle", opts.Bundle,
		"--remote", opts.Remote,
		"--gateway-url", opts.GatewayURL,
		"--mount", opts.MountPoint,
		"--cache-dir", opts.CacheDir,
		"--ttl", opts.TTL.String(),
		"--refresh", opts.RefreshInterval.String(),
		"--log-path", opts.LogPath,
		"--ready-fd", "3",
	}
	if opts.NoHydrate {
		args = append(args, "--no-hydrate")
	}
	return args
}

func spawnBackgroundDaemon(opts DaemonOptions) error {
	if err := os.MkdirAll(filepath.Dir(opts.LogPath), 0o700); err != nil {
		return err
	}
	logFile, err := os.OpenFile(opts.LogPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer closeLogged(logFile, "daemon log")

	readyR, readyW, err := os.Pipe()
	if err != nil {
		return err
	}
	defer closeLogged(readyR, "ready pipe reader")

	exePath, err := os.Executable()
	if err != nil {
		closeLogged(readyW, "ready pipe writer")
		return err
	}

	child := exec.Command(exePath, buildDaemonArgs(opts)...)
	child.Env = append(os.Environ(),
		"ARTIFACTS_TOKEN="+opts.CloneToken,
		"MCPFS_TOKEN="+opts.GatewayToken,
	)
	child.Stdout = logFile
	child.Stderr = logFile
	child.ExtraFiles = []*os.File{readyW}
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

	if err := child.Start(); err != nil {
		closeLogged(readyW, "ready pipe writer")
		return fmt.Errorf("failed to start mount daemon: %w", err)
	}
	closeLogged(readyW, "ready pipe writer")
	return waitForDaemonReady(opts, readyR, child)
}

func waitForDaemonReady(opts DaemonOptions, readyR *os.File, child *exec.Cmd) error {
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
			return fmt.Errorf("mount daemon exited before becoming ready:\n%s", readLastLines(opts.LogPath, 20))
		}
		absMount, _ := filepath.Abs(opts.MountPoint)
		rec, _ := loadMountRecord(opts.Bundle)
		head := ""
		if rec != nil {
			head = shortSha(rec.Head)
		}
		fmt.Printf("Mounted %q at %s\n", opts.Bundle, absMount)
		fmt.Printf("  commit:  %s\n", head)
		fmt.Printf("  hydrate: %t (ttl %s)\n", !opts.NoHydrate, opts.TTL.String())
		fmt.Printf("  try:     ls %s\n", absMount)
		fmt.Printf("           %s/search\n", absMount)
		return nil
	case <-time.After(30 * time.Second):
		if killErr := child.Process.Kill(); killErr != nil {
			fmt.Fprintf(os.Stderr, "warning: kill timed-out daemon: %v\n", killErr)
		}
		_ = child.Wait()
		return fmt.Errorf("timed out waiting for mount daemon (see %s)", opts.LogPath)
	}
}

func cmdUnmount(args []string) error {
	fs := flag.NewFlagSet("unmount", flag.ContinueOnError)
	all := fs.Bool("all", false, "Unmount all mounted mcpfs volumes")
	if err := fs.Parse(reorderFlags(args, nil)); err != nil {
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
	if err := validateBundleName(bundle); err != nil {
		return err
	}
	rec, err := loadMountRecord(bundle)
	if err != nil {
		return fmt.Errorf("bundle %q is not mounted", bundle)
	}
	return unmountOne(*rec)
}

func unmountOne(rec MountRecord) error {
	if isDaemonAlive(rec) {
		_ = syscall.Kill(rec.PID, syscall.SIGTERM)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) && isDaemonAlive(rec) {
			time.Sleep(50 * time.Millisecond)
		}
		if isDaemonAlive(rec) {
			_ = syscall.Kill(rec.PID, syscall.SIGKILL)
		}
	}
	unmountVolume(rec.MountPoint)
	removeMountRecord(rec.Bundle)
	fmt.Printf("Unmounted %q (%s)\n", rec.Bundle, rec.MountPoint)
	return nil
}

func cmdRefresh(args []string) error {
	fs := flag.NewFlagSet("refresh", flag.ContinueOnError)
	doSync := fs.Bool("sync", false, "Sync upstream MCP servers first before refreshing volume")
	if err := fs.Parse(reorderFlags(args, nil)); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: mcpfs refresh <bundle> [--sync]")
	}
	bundle := fs.Arg(0)
	if err := validateBundleName(bundle); err != nil {
		return err
	}

	if *doSync {
		cfg, err := loadConfig()
		if err != nil {
			return err
		}
		return doSyncBundle(NewApiClient(*cfg), bundle)
	}

	rec, err := loadMountRecord(bundle)
	if err != nil || !isDaemonAlive(*rec) {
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
		if !isDaemonAlive(rec) {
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
	fs := flag.NewFlagSet("_daemon", flag.ContinueOnError)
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
	if err := validateBundleName(bundle); err != nil {
		return "", err
	}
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
		if unmarshalErr := json.Unmarshal(raw, &all); unmarshalErr != nil {
			all = make(map[string]map[string]string)
		}
	}
	all[server] = headers
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	if data, err := json.MarshalIndent(all, "", "  "); err == nil {
		if writeErr := os.WriteFile(p, append(data, '\n'), 0o600); writeErr != nil {
			fmt.Fprintf(os.Stderr, "warning: save server headers %s: %v\n", p, writeErr)
		}
	}
}

func deleteLocalServerHeaders(bundle, server string) {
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
	if _, exists := all[server]; !exists {
		return
	}
	delete(all, server)
	if data, err := json.MarshalIndent(all, "", "  "); err == nil {
		if writeErr := os.WriteFile(p, append(data, '\n'), 0o600); writeErr != nil {
			fmt.Fprintf(os.Stderr, "warning: update server headers %s: %v\n", p, writeErr)
		}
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
