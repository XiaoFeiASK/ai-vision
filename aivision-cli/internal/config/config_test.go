package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSyncEnvFilePreservesOtherConfigShellBlock(t *testing.T) {
	for _, shell := range []string{"bash", "zsh", "fish"} {
		t.Run(shell, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv("SHELL", shell)
			t.Setenv(EnvConfigDir, "")
			rc, err := InstallShellBlock()
			if err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(rc)
			if err != nil {
				t.Fatal(err)
			}

			t.Setenv(EnvConfigDir, t.TempDir())
			_, _, removedRC, err := SyncEnvFile(&File{})
			if err != nil {
				t.Fatal(err)
			}
			after, err := os.ReadFile(rc)
			if err != nil {
				t.Fatal(err)
			}
			if string(after) != string(before) || removedRC != "" {
				t.Fatalf("logout changed another configuration's shell block or reported removal: %q", removedRC)
			}
		})
	}
}

func TestSyncEnvFileRemovesShellBlockThroughConfigDirAlias(t *testing.T) {
	for _, shell := range []string{"bash", "zsh", "fish"} {
		t.Run(shell, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv("SHELL", shell)
			root := t.TempDir()
			realDir := filepath.Join(root, "settings")
			if err := os.MkdirAll(realDir, 0o700); err != nil {
				t.Fatal(err)
			}
			aliasRoot := filepath.Join(t.TempDir(), "alias")
			if err := os.Symlink(root, aliasRoot); err != nil {
				t.Skipf("symlink unavailable: %v", err)
			}
			aliasDir := filepath.Join(aliasRoot, "settings")

			t.Setenv(EnvConfigDir, realDir)
			rc, err := InstallShellBlock()
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(realDir, "env.sh"), []byte("export AIVISION_PROFILE='work'\n"), 0o600); err != nil {
				t.Fatal(err)
			}

			t.Setenv(EnvConfigDir, aliasDir)
			_, removedEnv, removedRC, err := SyncEnvFile(&File{})
			if err != nil {
				t.Fatal(err)
			}
			after, err := os.ReadFile(rc)
			if err != nil {
				t.Fatal(err)
			}
			if !removedEnv || removedRC != rc || strings.Contains(string(after), shellBlockBegin) {
				t.Fatalf("logout through directory alias left config artifacts behind: envRemoved=%v removedRC=%q rc=%q", removedEnv, removedRC, after)
			}
		})
	}
}

func TestDeleteActiveProfileSelectsValidRemainingProfile(t *testing.T) {
	f := &File{
		Profiles: map[string]Profile{
			"work": {},
			"lab":  {},
		},
		ActiveProfile: "work",
	}

	if !f.Delete("work") {
		t.Fatal("active profile was not deleted")
	}
	if got := f.Active(); got != "lab" {
		t.Fatalf("active profile = %q, want %q", got, "lab")
	}
	if _, ok := f.Profiles["work"]; ok {
		t.Fatal("deleted profile remains configured")
	}
	if _, ok := f.Profiles["lab"]; !ok {
		t.Fatal("remaining profile was removed")
	}
}

func TestDeleteLastProfileClearsActiveProfile(t *testing.T) {
	f := &File{
		Profiles:      map[string]Profile{"work": {}},
		ActiveProfile: "work",
	}

	if !f.Delete("work") {
		t.Fatal("active profile was not deleted")
	}
	if got := f.Active(); got != "" {
		t.Fatalf("active profile = %q, want empty", got)
	}
	if len(f.Profiles) != 0 {
		t.Fatalf("remaining profiles = %d, want 0", len(f.Profiles))
	}
}

func TestLoadRepairsDanglingActiveProfile(t *testing.T) {
	t.Setenv(EnvConfigDir, t.TempDir())
	raw := `{"activeProfile":"default","profiles":{"lab":{"endpoint":"https://lab.test"}}}`
	if err := os.WriteFile(Path(), []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}

	f, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if got := f.Active(); got != "lab" {
		t.Fatalf("active profile = %q, want %q", got, "lab")
	}
}
