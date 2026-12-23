//go:build !windows

package cli

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/antgroup/ai-vision/aivision-cli/internal/deploy/components"
	"github.com/antgroup/ai-vision/aivision-cli/internal/deploy/runtime"
	"gopkg.in/yaml.v3"
)

type releaseTransport map[string]string

func (assets releaseTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	body, ok := assets[path.Base(req.URL.Path)]
	status := http.StatusOK
	if !ok {
		status = http.StatusNotFound
	}
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestReleasePrepareVersionTags(t *testing.T) {
	for _, test := range []struct {
		tag      string
		accepted bool
	}{
		{tag: "v0.6.2", accepted: true},
		{tag: "v0.6.2-rc.1", accepted: true},
		{tag: "v0.6.2-rc.0", accepted: true},
		{tag: "0.6.2-beta.2", accepted: true},
		{tag: "v0.6.2-preview-03.A", accepted: true},
		{tag: "v0.6.2-daily.20280229", accepted: true},
		{tag: "v0.6.2-daily.20280229.2", accepted: true},
		{tag: "v0.6.2-daily.20260229"},
		{tag: "v0.6.2-daily.20280229.1"},
		{tag: "v0.6.2-daily.nodate"},
		{tag: "v0.6.2-dev.20261202.2"},
		{tag: "v0.6.2-preview..2"},
		{tag: "daily"},
		{tag: "dev"},
		{tag: "latest"},
	} {
		t.Run(test.tag, func(t *testing.T) {
			// An existing output stops valid tags before any network requests.
			err := cmdRelease([]string{"prepare", "--version", test.tag, "--output", t.TempDir()})
			if err == nil || strings.Contains(err.Error(), "already exists") != test.accepted {
				t.Fatalf("expected tag acceptance %v, got %v", test.accepted, err)
			}
		})
	}
}

func fixtureCLIArchive(t *testing.T, exe string) string {
	t.Helper()
	var archive bytes.Buffer
	gz := gzip.NewWriter(&archive)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: "aiv", Mode: 0755, Size: int64(len(exe))}); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(tw, exe); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return archive.String()
}

func TestStagedVersionPreparationDeadline(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 0)
	defer cancel()
	err := verifyStagedCLIVersion(ctx, filepath.Join(t.TempDir(), "aiv"), "0.8.0", 30*time.Second)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "release preparation timed out") || strings.Contains(err.Error(), "Check host load") {
		t.Fatalf("expected preparation deadline diagnostic, got %v", err)
	}
}

func TestStagedVersionLocalTimeout(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "aiv")
	const script = `#!/bin/sh
printf '%s' "$1" > "$0.started"
exec sleep 60
`
	if err := os.WriteFile(binary, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	err := verifyStagedCLIVersion(context.Background(), binary, "0.8.0", time.Second)
	if arg, readErr := os.ReadFile(binary + ".started"); readErr != nil || string(arg) != "--version" {
		t.Fatalf("staged CLI did not start with --version: %q, %v (check returned %v)", arg, readErr, err)
	}
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "--version timed out after 1s") || strings.Contains(err.Error(), "signal") {
		t.Fatalf("expected local version timeout diagnostic, got %v", err)
	}
}

func TestPrepareReleaseVerifiesBeforePublishing(t *testing.T) {
	const exe = "#!/bin/sh\n[ \"$1\" = --version ] && echo 'aiv 0.6.2-rc.2'\n"
	archive := fixtureCLIArchive(t, exe)
	const tag = "v0.6.2-rc.2"
	const version = "0.6.2-rc.2"
	const cli = "aiv-linux-x64.tar.gz"
	const vars = "release-seekdb.vars.yaml"
	const manifest = "release-manifest.json"
	for _, test := range []struct {
		name              string
		change            func(releaseTransport)
		wantErr           string
		wantSignal        syscall.Signal
		trailingSeparator bool
	}{
		{name: "valid kit"},
		{name: "valid kit with trailing slash", trailingSeparator: true},
		{name: "wrong hash", change: func(a releaseTransport) {
			a[vars] = "corrupted"
		}, wantErr: "SHA-256 mismatch"},
		{name: "wrong release", change: func(a releaseTransport) {
			a[manifest] = strings.Replace(a[manifest], "rc.2", "rc.3", 1)
			a["SHA256SUMS"] = makeReleaseChecksums(a)
		}, wantErr: "manifest does not identify"},
		{name: "verified archive reports the wrong version", change: func(a releaseTransport) {
			a[cli] = fixtureCLIArchive(t, "#!/bin/sh\necho 'aiv 0.6.1'\n")
			a["SHA256SUMS"] = makeReleaseChecksums(a)
		}, wantErr: "staged CLI does not report aiv 0.6.2-rc.2"},
		{name: "verified archive cannot execute", change: func(a releaseTransport) {
			a[cli] = fixtureCLIArchive(t, "not a host executable")
			a["SHA256SUMS"] = makeReleaseChecksums(a)
		}, wantErr: "verify staged CLI version"},
		{name: "version check terminated by signal", change: func(a releaseTransport) {
			a[cli] = fixtureCLIArchive(t, "#!/bin/sh\necho 'aiv 0.6.2-rc.2'\nkill -KILL $$\n")
			a["SHA256SUMS"] = makeReleaseChecksums(a)
		}, wantErr: "No upgrade kit was published", wantSignal: syscall.SIGKILL},
		{name: "version check nonzero exit", change: func(a releaseTransport) {
			a[cli] = fixtureCLIArchive(t, "#!/bin/sh\nexit 7\n")
			a["SHA256SUMS"] = makeReleaseChecksums(a)
		}, wantErr: "verify staged CLI version: exit status 7"},
		{name: "missing archive", change: func(a releaseTransport) {
			delete(a, cli)
		}, wantErr: "HTTP 404"},
		{name: "ambiguous image", change: func(a releaseTransport) {
			a[vars] += "FRONTEND_IMAGE: other\n"
			a["SHA256SUMS"] = makeReleaseChecksums(a)
		}, wantErr: "conflicting"},
		{name: "missing image", change: func(a releaseTransport) {
			a[vars] = strings.Replace(a[vars], "FE_IMAGE:", "MISSING_IMAGE:", 1)
			a["SHA256SUMS"] = makeReleaseChecksums(a)
		}, wantErr: "digest for FE_IMAGE"},
		{name: "different embedded manifest", change: func(a releaseTransport) {
			a[vars] = strings.Replace(a[vars], releaseManifestVar+": ", releaseManifestVar+": QQ", 1)
			a["SHA256SUMS"] = makeReleaseChecksums(a)
		}, wantErr: "does not match release-manifest.json"},
	} {
		t.Run(test.name, func(t *testing.T) {
			metadata, pins := testReleaseVars(t, tag, version)
			assets := releaseTransport{manifest: metadata, vars: pins, cli: archive}
			assets["SHA256SUMS"] = makeReleaseChecksums(assets)
			if test.change != nil {
				test.change(assets)
			}
			work := t.TempDir()
			dest := filepath.Join(work, "new directory")
			if test.trailingSeparator {
				dest += string(os.PathSeparator)
			}
			client := &http.Client{Transport: assets}
			prepare := func() error {
				return prepareRelease(client, "https://fixture.invalid/"+tag, tag, version, cli, vars, "", dest)
			}
			err := prepare()
			if test.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), test.wantErr) {
					t.Fatalf("expected %q, got %v", test.wantErr, err)
				}
				if test.wantSignal != 0 {
					var exitErr *exec.ExitError
					if !errors.As(err, &exitErr) || exitErr.Pid() <= 0 {
						t.Fatalf("missing child exit status: %v", err)
					}
					want := fmt.Sprintf("pid=%d, signal=%d", exitErr.Pid(), test.wantSignal)
					for _, part := range []string{want, "version=" + version, "failed_at=", "elapsed="} {
						if !strings.Contains(err.Error(), part) {
							t.Fatalf("expected %q, got %v", part, err)
						}
					}
				}
				entries, err := os.ReadDir(work)
				if err != nil || len(entries) != 0 {
					t.Fatalf("partial download left behind: %v (%v)", entries, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			binary := filepath.Join(dest, "aiv")
			got, err := os.ReadFile(binary)
			if err != nil || string(got) != exe {
				t.Fatalf("unexpected binary %q (%v)", got, err)
			}
			for _, name := range []string{manifest, vars} {
				got, err := os.ReadFile(filepath.Join(dest, name))
				if err != nil || string(got) != assets[name] {
					t.Fatalf("unexpected contents for %s (%v)", name, err)
				}
			}
			upgrade := filepath.Join(dest, "upgrade.vars.yaml")
			values, err := loadVarsFile(upgrade)
			if err != nil || len(values) != 6 || values["OB_BACKEND"] != "" || values["OB_IMAGE"] != "" {
				t.Fatalf("overlay must contain just the five pins and manifest (%v)", err)
			}
			info, err := os.Stat(upgrade)
			if err != nil || info.Mode().Perm() != 0600 {
				t.Fatalf("unexpected upgrade vars permissions: %v (%v)", info, err)
			}
			if err := prepare(); err == nil || !strings.Contains(err.Error(), "already exists") {
				t.Fatalf("existing kit should be preserved: %v", err)
			}
		})
	}
}

func testReleaseVars(t *testing.T, tag, version string) (string, string) {
	t.Helper()
	values := map[string]string{"OB_BACKEND": "seekdb", "OB_IMAGE": "publisher-db"}
	images := map[string]string{}
	for key, component := range components.ServiceImageComponents() {
		pin := components.ProductImageRegistry + "/" + component.ID + "@sha256:" + strings.Repeat("a", 64)
		values[key] = pin
		images[component.DockerName] = pin
	}
	manifest, err := json.Marshal(map[string]any{"source_repository": officialReleaseRepository, "release_tag": tag, "product_version": version, "images": images})
	if err != nil {
		t.Fatal(err)
	}
	values[releaseManifestVar] = base64.StdEncoding.EncodeToString(manifest)
	data, err := yaml.Marshal(values)
	if err != nil {
		t.Fatal(err)
	}
	return string(manifest), string(data)
}

func TestUpgradeVarsPreserveEffectiveSavedSettings(t *testing.T) {
	stage := t.TempDir()
	manifest, pins := testReleaseVars(t, "v1.2.0", "1.2.0")
	write := func(name, value string) string {
		t.Helper()
		file := filepath.Join(stage, name)
		if err := os.WriteFile(file, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		return file
	}
	write("release-manifest.json", manifest)
	write("official.yaml", strings.Replace(pins, "FE_IMAGE:", "FRONTEND_IMAGE:", 1))
	const private = "# original configuration\nFE_PORT: 5174\nFRONTEND_IMAGE: private/old\nFE_IMAGE: old\nOB_IMAGE: private/db\nDATABASE_BACKEND: seekdb\nOB_TENANT_PASSWORD: 'secret: 42'\nEXTERNAL: true\n"
	base := write("private.yaml", private)
	preview, err := writeUpgradeVars(stage, "official.yaml", base)
	if err != nil {
		t.Fatal(err)
	}
	overlay := filepath.Join(stage, "upgrade.vars.yaml")
	overrides, err := loadVarsFile(overlay)
	if err != nil || len(overrides) != 6 || overrides[releaseManifestVar] == "" || !strings.HasPrefix(overrides["FE_IMAGE"], "ghcr.io/") {
		t.Fatalf("expected five release pins and the manifest: %v", err)
	}
	g := &globalOpts{file: "../../blueprints/aivision.yaml", namespace: "existing", workdir: t.TempDir(), varsFile: overlay}
	saved := map[string]string{
		"NATIVE_PYTHON_RUNTIME": "true", "FE_PORT": "5175", "OB_TENANT_PASSWORD": "rotated",
		"OB_BACKEND": "seekdb", "FRONTEND_IMAGE": "old/image",
	}
	if err := runtime.NewState(g.workdir, g.namespace).SaveVars(saved); err != nil {
		t.Fatal(err)
	}
	app, err := buildApp(g)
	if err != nil {
		t.Fatal(err)
	}
	if app.Overrides["FE_PORT"] != "5175" || app.Overrides["OB_TENANT_PASSWORD"] != "rotated" ||
		app.Overrides["OB_BACKEND"] != "seekdb" || app.Overrides["FE_IMAGE"] != overrides["FE_IMAGE"] {
		t.Fatal("the upgrade must retain effective settings and only replace the release pins")
	}
	if _, found := app.Overrides["EXTERNAL"]; found {
		t.Fatal("an obsolete private-file override was restored")
	}
	snapshot := filepath.Join(stage, "original.vars.yaml")
	if got, err := os.ReadFile(snapshot); err != nil || string(got) != private {
		t.Fatalf("private reference did not preserve the input: %v", err)
	}
	if info, err := os.Stat(snapshot); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("expected a 0600 private reference: %v", err)
	}
	if saved, err := os.ReadFile(base); err != nil || string(saved) != private {
		t.Fatalf("original private vars changed: %v", err)
	}
	if len(preview) != 5 || strings.Contains(strings.Join(preview, "\n"), "secret") {
		t.Fatal("preview should only contain the five public image pins")
	}
	for _, content := range []string{"A: value\nA: secret\n", "A: 1\n---\nA: 2\n", "A: [secret]\n"} {
		write("private.yaml", content)
		if _, err := writeUpgradeVars(stage, "official.yaml", base); err == nil || strings.Contains(err.Error(), "secret") {
			t.Fatalf("malformed private file must be rejected without exposing values: %v", err)
		}
	}
}

func TestPreparedCLIInstaller(t *testing.T) {
	kit, bin, shadow := t.TempDir(), t.TempDir(), t.TempDir()
	const old = "#!/bin/sh\necho 'aiv 0.5.0'\n"
	const target = "#!/bin/sh\necho 'aiv 0.6.1'\n"
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(name, []byte(content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	executable := filepath.Join(bin, "aiv")
	script := filepath.Join(kit, "install-prepared-cli.sh")
	installer := strings.NewReplacer("@VERSION@", "0.6.1", "@SHA256@", fmt.Sprintf("%x", sha256.Sum256([]byte(target)))).Replace(preparedInstaller)
	write(script, installer)
	write(filepath.Join(kit, "aiv"), target)
	write(executable, old)
	write(filepath.Join(shadow, "aiv"), old)
	run := func(path string, args ...string) (string, error) {
		cmd := exec.Command("sh", append([]string{script}, args...)...)
		cmd.Env = append(os.Environ(), "PATH="+path+":"+os.Getenv("PATH"))
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	if out, err := run(shadow+":"+bin, executable); err == nil || !strings.Contains(out, filepath.Join(shadow, "aiv")) {
		t.Fatalf("shadowed destination was not diagnosed: %s (%v)", out, err)
	}
	outside := filepath.Join(t.TempDir(), "aiv")
	write(outside, old)
	hardLinkDir := t.TempDir()
	if err := os.Link(executable, filepath.Join(hardLinkDir, "aiv")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ search, destination string }{
		{t.TempDir(), outside}, {hardLinkDir + ":" + bin, executable},
	} {
		if out, err := run(tc.search, tc.destination); err == nil {
			t.Fatalf("unexpected install success: %s", out)
		}
		if before, err := os.ReadFile(tc.destination); err != nil || string(before) != old {
			t.Fatal("a failed installation replaced the original executable")
		}
		backups, _ := filepath.Glob(filepath.Join(filepath.Dir(tc.destination), ".aiv-install.*"))
		if len(backups) != 0 {
			t.Fatal("a path mismatch must be rejected before staging")
		}
	}
	if out, err := run(bin, "--check", executable); err == nil || !strings.Contains(out, "0.5.0") {
		t.Fatalf("old version passed verification: %s (%v)", out, err)
	}
	if out, err := run(bin, executable); err != nil {
		t.Fatalf("install failed: %s (%v)", out, err)
	}
	backup, _ := filepath.Glob(filepath.Join(bin, ".aiv-install.*", "previous-aiv"))
	if len(backup) != 1 {
		t.Fatalf("expected old executable backup, got %v", backup)
	}
	if saved, err := os.ReadFile(backup[0]); err != nil || string(saved) != old {
		t.Fatalf("backup did not retain original executable: %v", err)
	}
	if out, err := run(bin, "--check", executable); err != nil || !strings.Contains(out, "aiv 0.6.1") {
		t.Fatalf("target verification failed: %s (%v)", out, err)
	}
	write(filepath.Join(kit, "aiv"), target+"# changed after preparation\n")
	if out, err := run(bin, executable); err == nil || !strings.Contains(out, "SHA-256") {
		t.Fatalf("tampered staged CLI accepted: %s (%v)", out, err)
	}
	// An executable can run successfully under its staging name but fail
	// at the permanent destination. Restore the original in that case.
	const failsAfterRename = "#!/bin/sh\ncase \"$0\" in */.aiv-install.*/aiv) echo 'aiv 0.6.1';; *) exit 1;; esac\n"
	write(script, strings.NewReplacer("@VERSION@", "0.6.1", "@SHA256@", fmt.Sprintf("%x", sha256.Sum256([]byte(failsAfterRename)))).Replace(preparedInstaller))
	write(filepath.Join(kit, "aiv"), failsAfterRename)
	if out, err := run(bin, executable); err == nil || !strings.Contains(out, "reverted") {
		t.Fatalf("expected rollback on verification failure: %s (%v)", out, err)
	}
	if got, err := os.ReadFile(executable); err != nil || string(got) != target {
		t.Fatal("failed verification left the replacement in place")
	}

}

func makeReleaseChecksums(assets releaseTransport) string {
	var sums strings.Builder
	for name, data := range assets {
		if name != "SHA256SUMS" {
			fmt.Fprintf(&sums, "%x  %s\n", sha256.Sum256([]byte(data)), name)
		}
	}
	return sums.String()
}
