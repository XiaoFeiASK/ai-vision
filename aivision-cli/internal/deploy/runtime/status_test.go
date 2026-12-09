package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

func newStatusApp(t *testing.T, dockerScript string) *App {
	t.Helper()
	dir := t.TempDir()
	docker := filepath.Join(dir, "docker")
	if err := os.WriteFile(docker, []byte(dockerScript), 0o755); err != nil {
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
	return app
}

func statusDockerFailure(output string) string {
	return "#!/bin/sh\nprintf '%s\\n' \"" + output + "\" >&2\nexit 1\n"
}

func TestStatusReportsContainerInspectionFailures(t *testing.T) {
	cases := []struct {
		name    string
		output  string
		wantErr string
	}{
		{
			name:    "daemon unavailable",
			output:  "Cannot connect to the Docker daemon at unix:///tmp/docker.sock. Is the docker daemon running?",
			wantErr: "docker daemon is not reachable; start Docker and retry",
		},
		{
			name:    "permission denied",
			output:  "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
			wantErr: "permission denied connecting to the Docker daemon socket",
		},
		{
			name:    "api version mismatch",
			output:  "Error response from daemon: client version 1.52 is too new. Maximum supported API version is 1.47",
			wantErr: "client version 1.52 is too new",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			app := newStatusApp(t, statusDockerFailure(tc.output))
			err := app.Status()
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("status = %v, want error containing %q", err, tc.wantErr)
			}
		})
	}
}

func TestStatusReportsInspectionDeadline(t *testing.T) {
	app := newStatusApp(t, "#!/bin/sh\nsleep 5\nexit 0\n")
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	app.Ctx = ctx
	err := app.Status()
	if err == nil || !strings.Contains(err.Error(), "context deadline exceeded") {
		t.Fatalf("status = %v, want a deadline error", err)
	}
}

func TestStatusTreatsOnlyConfirmedMissingContainerAsAbsent(t *testing.T) {
	app := newStatusApp(t, statusDockerFailure("Error: No such object: gateway"))
	if err := app.Status(); err != nil {
		t.Fatalf("confirmed missing container must be absent, not an error: %v", err)
	}
}

func TestStatusTreatsSlashPrefixedMissingContainerAsAbsent(t *testing.T) {
	app := newStatusApp(t, statusDockerFailure("Error: No such container: gateway"))
	app.BP.Component("gateway").ContainerName = "/gateway"
	if err := app.Status(); err != nil {
		t.Fatalf("slash-prefixed missing container must be absent, not an error: %v", err)
	}
}
