//go:build !windows

package cli

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"

	"github.com/antgroup/ai-vision/aivision-cli/internal/deploy/components"
	"gopkg.in/yaml.v3"
)

const releaseManifestVar = "AIVISION_RELEASE_MANIFEST_BASE64"

// Use the deployment parser's scalar conversion and reject trailing documents
// when writing a new private file; silently dropping one could discard settings.
func readUpgradeVars(path string, data []byte) (map[string]string, error) {
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	var values map[string]any
	if err := decoder.Decode(&values); err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("%s must contain a flat YAML mapping with unique keys", path)
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("%s must contain only one YAML document", path)
	}
	return scalarVars(path, values)
}

func writeUpgradeVars(stage, officialVars, baseVars string) ([]string, error) {
	asset, err := os.ReadFile(filepath.Join(stage, officialVars))
	if err != nil {
		return nil, err
	}
	release, err := readUpgradeVars(officialVars, asset)
	if err != nil {
		return nil, err
	}
	// A vars file overrides the last cast's saved settings. A previously used
	// private file may predate later overrides or credential rotations.
	if baseVars != "" {
		data, err := os.ReadFile(baseVars)
		if err != nil {
			return nil, fmt.Errorf("read --base-vars: %w", err)
		}
		if _, err := readUpgradeVars(baseVars, data); err != nil {
			return nil, fmt.Errorf("read --base-vars: %w", err)
		}
		if err := os.WriteFile(filepath.Join(stage, "original.vars.yaml"), data, 0600); err != nil {
			return nil, err
		}
	}
	overlay := map[string]string{}
	manifest, err := os.ReadFile(filepath.Join(stage, "release-manifest.json"))
	if err != nil {
		return nil, err
	}
	embedded, err := base64.StdEncoding.DecodeString(release[releaseManifestVar])
	var trusted, supplied map[string]any
	if err != nil || json.Unmarshal(manifest, &trusted) != nil || json.Unmarshal(embedded, &supplied) != nil || !reflect.DeepEqual(trusted, supplied) {
		return nil, fmt.Errorf("%s does not match release-manifest.json", releaseManifestVar)
	}
	images, ok := trusted["images"].(map[string]any)
	if !ok {
		return nil, errors.New("release manifest is missing image pins")
	}
	var pins []string
	for key, component := range components.ServiceImageComponents() {
		roleKey := components.DisplayVar(key)
		pin, legacy := release[key]
		if rolePin, present := release[roleKey]; present {
			if legacy && rolePin != pin {
				return nil, fmt.Errorf("%s has conflicting %s and %s", officialVars, key, roleKey)
			}
			pin = rolePin
		}
		prefix := components.ProductImageRegistry + "/" + component.ID + "@sha256:"
		digest, prefixed := strings.CutPrefix(pin, prefix)
		if !prefixed || len(digest) != 64 || strings.ToLower(digest) != digest || images[component.DockerName] != pin {
			return nil, fmt.Errorf("%s requires the manifest's official digest for %s", officialVars, key)
		}
		if _, err := hex.DecodeString(digest); err != nil {
			return nil, fmt.Errorf("invalid image digest for %s", key)
		}
		// Emit keys understood by older CLIs too.
		overlay[key] = pin
		pins = append(pins, key+"="+pin)
	}
	overlay[releaseManifestVar] = release[releaseManifestVar]
	data, err := yaml.Marshal(overlay)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(stage, "upgrade.vars.yaml"), data, 0600); err != nil {
		return nil, err
	}
	sort.Strings(pins)
	return pins, nil
}
