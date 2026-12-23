//go:build !windows

package cli

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/antgroup/ai-vision/aivision-cli/internal/distribution"
)

const officialReleaseRepository = "antgroup/ai-vision"

//go:embed install-prepared-cli.sh
var preparedInstaller string

var (
	// Match the publisher's formal version syntax. Daily and Dev use reserved suffixes.
	versionedReleaseTag = regexp.MustCompile(`^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-([0-9A-Za-z]+)([.-][0-9A-Za-z]+)*)?$`)
	dailyReleaseSuffix  = regexp.MustCompile(`^-daily\.([0-9]{8})(\.([2-9]|[1-9][0-9]+))?$`)
)

func cmdRelease(args []string) error {
	if distribution.NativeOnly {
		return errors.New("use the approved private release kit for this distribution")
	}
	if len(args) == 0 || args[0] == "--help" || args[0] == "-h" {
		fmt.Println("Usage: aiv release prepare --version vX.Y.Z [--database ce|seekdb] [--base-vars FILE] [--output DIR]")
		return nil
	}
	if args[0] != "prepare" {
		return fmt.Errorf("unknown release command %q; see aiv release --help", args[0])
	}
	fs := flag.NewFlagSet("release prepare", flag.ContinueOnError)
	tag := fs.String("version", "", "published Stable, RC or Daily release tag")
	database := fs.String("database", "ce", "datastore of the existing deployment: ce or seekdb")
	baseVars := fs.String("base-vars", "", "archive the original private vars for reference in original.vars.yaml")
	output := fs.String("output", "", "new directory (default: aiv-release-<tag>)")
	if err := fs.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	match := versionedReleaseTag.FindStringSubmatch(*tag)
	if len(*tag) > 64 || match == nil || match[5] == "dev" || fs.NArg() != 0 {
		return errors.New("pass a fixed release with --version, such as v0.6.1 or v0.6.2-rc.1")
	}
	if match[5] == "daily" {
		daily := dailyReleaseSuffix.FindStringSubmatch(match[4])
		if daily == nil {
			return errors.New("invalid Daily tag; use vX.Y.Z-daily.YYYYMMDD[.REVISION]")
		}
		date, err := time.Parse("20060102", daily[1])
		if err != nil || date.Year() < 1 {
			return errors.New("invalid Daily date")
		}
	}
	// The official publisher prefixes all public versioned tags with v.
	version := strings.TrimPrefix(*tag, "v")
	canonicalTag := "v" + version
	vars := "release-images.vars.yaml"
	switch *database {
	case "ce":
	case "seekdb":
		vars = "release-seekdb.vars.yaml"
	default:
		return errors.New("--database must be ce or seekdb")
	}
	archive, err := releaseArchive(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return err
	}
	if *output == "" {
		*output = "aiv-release-" + canonicalTag
	}
	// Bound time to first response while allowing slower asset bodies to use
	// the remaining time budget for the complete release kit.
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 30 * time.Second
	client := &http.Client{
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			switch req.URL.Host {
			case "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com":
			default:
				return errors.New("unexpected download host")
			}
			if req.URL.Scheme != "https" || len(via) >= 5 {
				return errors.New("unexpected download redirect")
			}
			return nil
		},
	}
	base := "https://github.com/" + officialReleaseRepository + "/releases/download/" + canonicalTag
	if err := prepareRelease(client, base, canonicalTag, version, archive, vars, *baseVars, *output); err != nil {
		return err
	}
	fmt.Printf("Verified %s in %s (%s, release-manifest.json and aiv).\n", canonicalTag, *output, vars)
	if *baseVars != "" {
		fmt.Println("Archived the supplied private file as original.vars.yaml for reference.")
	}
	fmt.Println("Use the six release overrides in upgrade.vars.yaml with the original deployment selectors and saved state. After verifying the upgrade, inspect 'command -v aiv'.")
	fmt.Println("For a manually installed CLI, run from the kit directory: sh ./install-prepared-cli.sh /absolute/path/to/aiv")
	return nil
}

func releaseArchive(system, arch string) (string, error) {
	if arch == "amd64" {
		arch = "x64"
	}
	if (system != "linux" && system != "darwin") || (arch != "x64" && arch != "arm64") {
		return "", fmt.Errorf("no release CLI archive for %s/%s", system, arch)
	}
	return "aiv-" + system + "-" + arch + ".tar.gz", nil
}

func prepareRelease(client *http.Client, base, tag, version, archive, vars, baseVars, output string) error {
	output = filepath.Clean(output)
	if _, err := os.Lstat(output); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return err
		}
		return fmt.Errorf("choose a new output directory: %s already exists", output)
	}
	stage, err := os.MkdirTemp(filepath.Dir(output), ".aiv-release-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	const manifest = "release-manifest.json"
	const checksums = "SHA256SUMS"
	if _, err := downloadReleaseFile(ctx, client, base, checksums, stage, 256<<10); err != nil {
		return err
	}
	list, err := os.ReadFile(filepath.Join(stage, checksums))
	if err != nil {
		return err
	}
	for _, asset := range []struct {
		name  string
		limit int64
	}{{manifest, 2 << 20}, {vars, 2 << 20}, {archive, 128 << 20}} {
		expected, err := releaseChecksum(list, asset.name)
		if err != nil {
			return err
		}
		got, err := downloadReleaseFile(ctx, client, base, asset.name, stage, asset.limit)
		if err != nil {
			return err
		}
		if got != expected {
			return fmt.Errorf("SHA-256 mismatch for %s", asset.name)
		}
		if asset.name == manifest {
			if err := verifyReleaseManifest(filepath.Join(stage, manifest), tag, version); err != nil {
				return err
			}
		}
	}
	pins, err := writeUpgradeVars(stage, vars, baseVars)
	if err != nil {
		return err
	}
	binaryHash := sha256.New()
	binary := filepath.Join(stage, "aiv")
	if err := extractReleaseBinary(filepath.Join(stage, archive), binary, binaryHash); err != nil {
		return fmt.Errorf("extract release CLI: %w", err)
	}
	if err := verifyStagedCLIVersion(ctx, binary, version, 30*time.Second); err != nil {
		return err
	}
	installer := strings.NewReplacer("@VERSION@", version, "@SHA256@", hex.EncodeToString(binaryHash.Sum(nil))).Replace(preparedInstaller)
	if err := os.WriteFile(filepath.Join(stage, "install-prepared-cli.sh"), []byte(installer), 0600); err != nil {
		return err
	}
	for _, name := range []string{archive, checksums} {
		if err := os.Remove(filepath.Join(stage, name)); err != nil {
			return err
		}
	}
	if err := os.Rename(stage, output); err != nil {
		return err
	}
	fmt.Println("Target image pins in upgrade.vars.yaml:")
	for _, pin := range pins {
		fmt.Println(" ", pin)
	}
	return nil
}

func verifyStagedCLIVersion(ctx context.Context, binary, version string, timeout time.Duration) error {
	// The staged CLI runs gauge and cast before permanent installation.
	// Check its own report against the already verified release manifest.
	localTimeout := errors.New("staged CLI version check timed out")
	versionCtx, stop := context.WithTimeoutCause(ctx, timeout, localTimeout)
	defer stop()
	cmd := exec.CommandContext(versionCtx, binary, "--version")
	cmd.WaitDelay = time.Second
	started := time.Now()
	report, err := cmd.Output()
	// Check the deadline first. CommandContext may itself have killed the child.
	if ctxErr := versionCtx.Err(); ctxErr != nil {
		if context.Cause(versionCtx) == localTimeout {
			return fmt.Errorf("verify staged CLI version: --version timed out after %s (%w). No upgrade kit was published. Check host load before retrying", timeout, ctxErr)
		}
		if errors.Is(ctxErr, context.DeadlineExceeded) {
			return fmt.Errorf("verify staged CLI version: release preparation timed out (%w). No upgrade kit was published. Check release download times before retrying", ctxErr)
		}
		return fmt.Errorf("verify staged CLI version: %w", ctxErr)
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				failed := time.Now()
				return fmt.Errorf("verify staged CLI version: %w (pid=%d, signal=%d, version=%s, failed_at=%s, elapsed=%s). No upgrade kit was published. Check the %s/%s host logs and execution policy before retrying",
					err, exitErr.Pid(), status.Signal(), version, failed.UTC().Format(time.RFC3339), failed.Sub(started).Round(time.Millisecond), runtime.GOOS, runtime.GOARCH)
			}
		}
		return fmt.Errorf("verify staged CLI version: %w", err)
	}
	if strings.TrimSuffix(string(report), "\n") != "aiv "+version {
		return fmt.Errorf("staged CLI does not report aiv %s", version)
	}
	return nil
}

func downloadReleaseFile(ctx context.Context, client *http.Client, base, name, dest string, limit int64) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/"+name, nil)
	if err != nil {
		return "", err
	}
	res, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("download %s: %w", name, err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download %s: HTTP %d", name, res.StatusCode)
	}
	f, err := os.OpenFile(filepath.Join(dest, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", err
	}
	hash := sha256.New()
	length, err := io.Copy(io.MultiWriter(f, hash), io.LimitReader(res.Body, limit+1))
	closeErr := f.Close()
	if err := errors.Join(err, closeErr); err != nil {
		return "", fmt.Errorf("download %s: %w", name, err)
	}
	if length == 0 || length > limit {
		return "", fmt.Errorf("download %s: unexpected file size", name)
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func releaseChecksum(list []byte, name string) (string, error) {
	var result string
	for _, line := range strings.Split(string(list), "\n") {
		row := strings.Fields(line)
		if len(row) != 2 || row[1] != name {
			continue
		}
		decoded, err := hex.DecodeString(row[0])
		if result != "" || err != nil || len(decoded) != sha256.Size {
			return "", fmt.Errorf("invalid or duplicate SHA-256 for %s", name)
		}
		result = strings.ToLower(row[0])
	}
	if result == "" {
		return "", fmt.Errorf("missing SHA-256 for %s", name)
	}
	return result, nil
}

func verifyReleaseManifest(path, tag, version string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var manifest struct {
		Repository string `json:"source_repository"`
		Tag        string `json:"release_tag"`
		Version    string `json:"product_version"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		return fmt.Errorf("read release manifest: %w", err)
	}
	if manifest.Repository != officialReleaseRepository || manifest.Tag != tag || manifest.Version != version {
		return fmt.Errorf("release manifest does not identify %s at %s", officialReleaseRepository, tag)
	}
	return nil
}

func extractReleaseBinary(archive, destination string, digest io.Writer) error {
	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer file.Close()
	gz, err := gzip.NewReader(file)
	if err != nil {
		return err
	}
	defer gz.Close()
	files := tar.NewReader(io.LimitReader(gz, 128<<20))
	found := false
	for {
		header, err := files.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		if header.Name != "aiv" {
			continue
		}
		if found || header.Typeflag != tar.TypeReg || header.Size < 1 || header.Size > 128<<20 {
			return errors.New("archive must contain one regular aiv executable")
		}
		f, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0700)
		if err != nil {
			return err
		}
		_, err = io.Copy(io.MultiWriter(f, digest), files)
		if err := errors.Join(err, f.Close()); err != nil {
			return err
		}
		found = true
	}
	if !found {
		return errors.New("archive has no aiv executable")
	}
	return nil
}
