package runtime

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestStatusReportsUnreachableDockerDaemon(t *testing.T) {
	dir := t.TempDir()
	docker := filepath.Join(dir, "docker")
	script := `#!/bin/sh
echo "Cannot connect to the Docker daemon at unix:///tmp/docker.sock. Is the docker daemon running?" >&2
exit 1
`
	if err := os.WriteFile(docker, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DOCKER_BIN", docker)

	var bp Blueprint
	if err := yaml.Unmarshal([]byte(`metadata:
  namespace: status-docker-down
config:
  sourceRoot: /tmp/source
components:
  - name: gateway
    kind: container
    containerName: gateway
    image: fixture
`), &bp); err != nil {
		t.Fatal(err)
	}
	bp.Config.Workdir = filepath.Join(dir, "work")
	app, err := NewApp(&bp, NewLogger(false), false, false)
	if err != nil {
		t.Fatal(err)
	}
	err = app.Status()
	if err == nil || !strings.Contains(err.Error(), "docker daemon is not reachable; start Docker and retry") {
		t.Fatalf("status reported success while Docker was unreachable: %v", err)
	}
}
