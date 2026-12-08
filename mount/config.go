package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
)

var validBundleNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)

type AuthMode string

const (
	AuthLocal  AuthMode = "local"
	AuthAccess AuthMode = "access"
	AuthBearer AuthMode = "bearer"
)

type CliConfig struct {
	GatewayURL string   `json:"gatewayUrl"`
	AuthMode   AuthMode `json:"authMode"`
	Token      string   `json:"token,omitempty"`
	User       string   `json:"user,omitempty"`
}

type MountRecord struct {
	Bundle     string `json:"bundle"`
	MountPoint string `json:"mountPoint"`
	PID        int    `json:"pid"`
	Port       int    `json:"port"`
	Head       string `json:"head"`
	Remote     string `json:"remote"`
	GatewayURL string `json:"gatewayUrl"`
	Hydrate    bool   `json:"hydrate"`
	StartedAt  string `json:"startedAt"`
	LogPath    string `json:"logPath"`
}

func validateBundleName(bundle string) error {
	if !validBundleNameRe.MatchString(bundle) {
		return fmt.Errorf("invalid bundle name %q: must start with a letter or digit and use only [A-Za-z0-9._-] (max 63 chars)", bundle)
	}
	return nil
}

func configRoot() (string, error) {
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "mcpfs"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "mcpfs"), nil
}

func defaultMountDir(bundle string) (string, error) {
	if err := validateBundleName(bundle); err != nil {
		return "", err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "mcpfs", bundle), nil
}

func configFilePath() (string, error) {
	root, err := configRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "config.json"), nil
}

func bundleTokenPath(bundle string) (string, error) {
	if err := validateBundleName(bundle); err != nil {
		return "", err
	}
	root, err := configRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "tokens", bundle), nil
}

func mountRecordPath(bundle string) (string, error) {
	if err := validateBundleName(bundle); err != nil {
		return "", err
	}
	root, err := configRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "mounts", bundle+".json"), nil
}

func mountLogPath(bundle string) (string, error) {
	if err := validateBundleName(bundle); err != nil {
		return "", err
	}
	root, err := configRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "logs", bundle+".log"), nil
}

func bundleCacheDir(bundle string) (string, error) {
	if err := validateBundleName(bundle); err != nil {
		return "", err
	}
	root, err := configRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "cache", bundle+".git"), nil
}

func saveConfig(cfg CliConfig) error {
	p, err := configFilePath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, append(data, '\n'), 0o600)
}

func loadConfig() (*CliConfig, error) {
	p, err := configFilePath()
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("not logged in — run: mcpfs login <gateway-url>")
		}
		return nil, err
	}
	var cfg CliConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("corrupt config %s: %w", p, err)
	}
	cfg.GatewayURL = strings.TrimRight(cfg.GatewayURL, "/")
	return &cfg, nil
}

func saveBundleToken(bundle, token string) error {
	p, err := bundleTokenPath(bundle)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	return os.WriteFile(p, []byte(strings.TrimSpace(token)+"\n"), 0o600)
}

func saveMountRecord(rec MountRecord) error {
	p, err := mountRecordPath(rec.Bundle)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, append(data, '\n'), 0o600)
}

func loadMountRecord(bundle string) (*MountRecord, error) {
	p, err := mountRecordPath(bundle)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	var rec MountRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func removeMountRecord(bundle string) {
	p, err := mountRecordPath(bundle)
	if err != nil {
		return
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintf(os.Stderr, "warning: remove mount record %s: %v\n", p, err)
	}
}

func listMountRecords() ([]MountRecord, error) {
	root, err := configRoot()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(root, "mounts")
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []MountRecord
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			continue
		}
		var rec MountRecord
		if json.Unmarshal(data, &rec) == nil {
			out = append(out, rec)
		}
	}
	return out, nil
}

// isDaemonAlive verifies both that PID exists under the current user AND that
// its command line still matches our `_daemon` process for this mount record,
// preventing stale PID reuse from signaling or killing unrelated processes.
func isDaemonAlive(rec MountRecord) bool {
	if rec.PID <= 0 {
		return false
	}
	if err := syscall.Kill(rec.PID, 0); err != nil {
		return false
	}
	out, err := exec.Command("ps", "-p", strconv.Itoa(rec.PID), "-o", "command=").Output()
	if err != nil {
		return false
	}
	cmdline := strings.TrimSpace(string(out))
	return matchesDaemonCommand(cmdline, rec)
}

func matchesDaemonCommand(cmdline string, rec MountRecord) bool {
	if !strings.Contains(cmdline, "_daemon") {
		return false
	}
	if rec.Bundle != "" && !strings.Contains(cmdline, rec.Bundle) {
		return false
	}
	if rec.MountPoint != "" && !strings.Contains(cmdline, rec.MountPoint) {
		return false
	}
	return true
}
