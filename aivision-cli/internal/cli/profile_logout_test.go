package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/antgroup/ai-vision/aivision-cli/internal/config"
)

func setupLogoutProfiles(t *testing.T) {
	t.Helper()
	root := t.TempDir()
	t.Setenv(config.EnvConfigDir, filepath.Join(root, "client"))
	t.Setenv("HOME", filepath.Join(root, "home"))
	t.Setenv(config.EnvProfile, "")
	t.Setenv(config.EnvEndpoint, "")
	t.Setenv(config.EnvSpaceID, "")
	t.Setenv(config.EnvSpaceKey, "")
	t.Setenv(config.EnvAgentProduct, "")
	if err := config.Update(context.Background(), func(f *config.File) error {
		f.Set("work", config.Profile{
			Endpoint:     "https://work.test",
			SpaceID:      "space-work",
			SpaceKey:     "sk-aiv-work-secret",
			AgentProduct: "codex",
		})
		f.Set("lab", config.Profile{
			Endpoint:     "https://lab.test",
			SpaceID:      "space-lab",
			SpaceKey:     "sk-aiv-lab-secret",
			AgentProduct: "claude-code",
		})
		f.ActiveProfile = "work"
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func runAuthWithStdout(t *testing.T, args []string) (error, string) {
	t.Helper()
	output, err := os.CreateTemp(t.TempDir(), "stdout")
	if err != nil {
		t.Fatal(err)
	}
	previous := os.Stdout
	os.Stdout = output
	defer func() { os.Stdout = previous }()
	commandErr := cmdAuth(args)
	if err := output.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(output.Name())
	if err != nil {
		t.Fatal(err)
	}
	return commandErr, string(raw)
}

func TestLogoutActiveProfilePreservesAbsentEnvFile(t *testing.T) {
	setupLogoutProfiles(t)
	if _, err := os.Stat(config.EnvFilePath()); !os.IsNotExist(err) {
		t.Fatalf("env.sh exists before logout: %v", err)
	}

	commandErr, output := runAuthWithStdout(t, []string{"logout", "--profile", "work"})
	if commandErr != nil {
		t.Fatalf("logout active profile: %v", commandErr)
	}
	if strings.Contains(output, config.EnvFilePath()) {
		t.Fatalf("logout reported shell export activity when no env.sh existed:\n%s", output)
	}

	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Active(); got != "lab" {
		t.Fatalf("active profile after logout = %q, want %q", got, "lab")
	}
	if _, ok := cfg.Profiles["work"]; ok {
		t.Fatal("logged-out profile remains configured")
	}
	if _, ok := cfg.Profiles["lab"]; !ok {
		t.Fatal("remaining profile was removed")
	}
	if _, err := (&commonFlags{}).client(); err != nil {
		t.Fatalf("implicit profile query setup: %v", err)
	}
	if _, err := os.Stat(config.EnvFilePath()); !os.IsNotExist(err) {
		t.Fatalf("logout created env.sh in a config without shell exports: %v", err)
	}
}

func TestLogoutActiveProfileRefreshesExistingEnvFile(t *testing.T) {
	setupLogoutProfiles(t)
	if err := config.WriteEnvFile("work", config.Profile{
		Endpoint:     "https://work.test",
		SpaceID:      "space-work",
		SpaceKey:     "sk-aiv-work-secret",
		AgentProduct: "codex",
	}); err != nil {
		t.Fatal(err)
	}

	commandErr, output := runAuthWithStdout(t, []string{"logout", "--profile", "work"})
	if commandErr != nil {
		t.Fatalf("logout active profile: %v", commandErr)
	}

	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Active(); got != "lab" {
		t.Fatalf("active profile after logout = %q, want %q", got, "lab")
	}
	client, err := (&commonFlags{}).client()
	if err != nil {
		t.Fatalf("implicit profile query setup: %v", err)
	}
	if client.Endpoint != "https://lab.test" || client.SpaceID != "space-lab" || client.AgentProduct != "claude-code" {
		t.Fatalf("implicit profile resolved to %#v, want lab profile", client)
	}
	if runtime.GOOS == "windows" {
		return
	}
	if !strings.Contains(output, "refreshed "+config.EnvFilePath()) {
		t.Fatalf("logout did not report refreshing env.sh:\n%s", output)
	}
	envFile, err := os.ReadFile(config.EnvFilePath())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(envFile), "AIVISION_PROFILE='lab'") {
		t.Fatalf("env.sh was not refreshed for the remaining profile:\n%s", envFile)
	}
}

func TestLogoutLastProfileClearsActiveSelection(t *testing.T) {
	root := t.TempDir()
	t.Setenv(config.EnvConfigDir, filepath.Join(root, "client"))
	t.Setenv("HOME", filepath.Join(root, "home"))
	t.Setenv(config.EnvProfile, "")
	t.Setenv(config.EnvEndpoint, "")
	t.Setenv(config.EnvSpaceID, "")
	t.Setenv(config.EnvSpaceKey, "")
	t.Setenv(config.EnvAgentProduct, "")
	if err := config.Update(context.Background(), func(f *config.File) error {
		f.Set("work", config.Profile{
			Endpoint: "https://work.test",
			SpaceID:  "space-work",
			SpaceKey: "sk-aiv-work-secret",
		})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := config.WriteEnvFile("work", config.Profile{
		Endpoint: "https://work.test",
		SpaceID:  "space-work",
		SpaceKey: "sk-aiv-work-secret",
	}); err != nil {
		t.Fatal(err)
	}

	commandErr, output := runAuthWithStdout(t, []string{"logout", "--profile", "work"})
	if commandErr != nil {
		t.Fatalf("logout last profile: %v", commandErr)
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Active(); got != "" {
		t.Fatalf("active profile after last logout = %q, want empty", got)
	}
	if len(cfg.Profiles) != 0 {
		t.Fatalf("remaining profiles = %d, want 0", len(cfg.Profiles))
	}
	raw, err := os.ReadFile(config.Path())
	if err != nil {
		t.Fatal(err)
	}
	var onDisk struct {
		ActiveProfile string                     `json:"activeProfile"`
		Profiles      map[string]json.RawMessage `json:"profiles"`
	}
	if err := json.Unmarshal(raw, &onDisk); err != nil {
		t.Fatal(err)
	}
	if onDisk.ActiveProfile != "" {
		t.Fatalf("persisted activeProfile = %q, want empty:\n%s", onDisk.ActiveProfile, raw)
	}
	if _, err := (&commonFlags{}).client(); err == nil || !strings.Contains(err.Error(), "aiv auth login") {
		t.Fatalf("implicit query after last logout = %v, want login guidance", err)
	}
	if runtime.GOOS == "windows" {
		return
	}
	if !strings.Contains(output, "and "+config.EnvFilePath()) {
		t.Fatalf("logout did not report removing env.sh:\n%s", output)
	}
	if _, err := os.Stat(config.EnvFilePath()); !os.IsNotExist(err) {
		t.Fatalf("env.sh remains after last profile logout: %v", err)
	}
}

func TestLogoutLastProfileRemovesShellBlockWithoutEnvFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell integration is disabled on Windows")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	t.Setenv(config.EnvConfigDir, filepath.Join(root, "client"))
	t.Setenv("HOME", home)
	t.Setenv("SHELL", "/bin/zsh")
	t.Setenv(config.EnvProfile, "")
	t.Setenv(config.EnvEndpoint, "")
	t.Setenv(config.EnvSpaceID, "")
	t.Setenv(config.EnvSpaceKey, "")
	t.Setenv(config.EnvAgentProduct, "")

	if err := cmdAuth([]string{
		"login",
		"--endpoint", "https://work.test",
		"--space-key", "sk-aiv-work-secret",
		"--space", "space-work",
		"--agent-product", "codex",
		"--profile", "work",
		"--no-verify",
		"--no-env-file",
	}); err != nil {
		t.Fatalf("login with shell integration: %v", err)
	}
	if _, err := os.Stat(config.EnvFilePath()); !os.IsNotExist(err) {
		t.Fatalf("env.sh exists despite --no-env-file: %v", err)
	}
	rc := filepath.Join(home, ".zshrc")
	before, err := os.ReadFile(rc)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(before), "# >>> aivision env >>>") {
		t.Fatalf("managed shell block was not installed:\n%s", before)
	}

	if err := cmdAuth([]string{"logout", "--profile", "work"}); err != nil {
		t.Fatalf("logout last profile: %v", err)
	}
	after, err := os.ReadFile(rc)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(after), "# >>> aivision env >>>") {
		t.Fatalf("managed shell block remains after last-profile logout:\n%s", after)
	}
	if _, err := os.Stat(config.EnvFilePath()); !os.IsNotExist(err) {
		t.Fatalf("logout created env.sh during cleanup: %v", err)
	}
}

func TestLogoutHintsWhenShellStillSelectsRemovedProfile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell integration is unavailable on Windows")
	}
	setupLogoutProfiles(t)
	t.Setenv(config.EnvProfile, "work")
	if err := config.WriteEnvFile("work", config.Profile{
		Endpoint:     "https://work.test",
		SpaceID:      "space-work",
		SpaceKey:     "sk-aiv-work-secret",
		AgentProduct: "codex",
	}); err != nil {
		t.Fatal(err)
	}

	commandErr, output := runAuthWithStdout(t, []string{"logout", "--profile", "work"})
	if commandErr != nil {
		t.Fatalf("logout active profile: %v", commandErr)
	}
	if !strings.Contains(output, `This shell still selects "work" via `+config.EnvProfile) ||
		!strings.Contains(output, "unset "+config.EnvProfile) {
		t.Fatalf("logout did not hint about the stale %s selection:\n%s", config.EnvProfile, output)
	}
}
