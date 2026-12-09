package runner

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestContainerStateDistinguishesAbsenceFromInspectFailure(t *testing.T) {
	cases := []struct {
		name       string
		script     string
		timeout    time.Duration
		wantErr    string
		wantDaemon bool
	}{
		{
			name:   "confirmed missing container",
			script: "#!/bin/sh\necho \"Error: No such object: gateway\" >&2\nexit 1\n",
		},
		{
			name:       "daemon unavailable",
			script:     "#!/bin/sh\necho \"Cannot connect to the Docker daemon at unix:///tmp/docker.sock. Is the docker daemon running?\" >&2\nexit 1\n",
			wantDaemon: true,
		},
		{
			name:    "permission denied",
			script:  "#!/bin/sh\necho \"permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock\" >&2\nexit 1\n",
			wantErr: "permission denied connecting to the Docker daemon socket",
		},
		{
			name:    "api version mismatch",
			script:  "#!/bin/sh\necho \"Error response from daemon: client version 1.52 is too new. Maximum supported API version is 1.47\" >&2\nexit 1\n",
			wantErr: "client version 1.52 is too new",
		},
		{
			name:    "unrelated not-found phrase",
			script:  "#!/bin/sh\necho \"open /certs/no such container/ca.pem: no such file or directory\" >&2\nexit 1\n",
			wantErr: "ca.pem",
		},
		{
			name:    "different container missing",
			script:  "#!/bin/sh\necho \"Error: No such object: other\" >&2\nexit 1\n",
			wantErr: "No such object: other",
		},
		{
			name:    "inspection deadline",
			script:  "#!/bin/sh\nsleep 5\nexit 0\n",
			timeout: 50 * time.Millisecond,
			wantErr: "context deadline exceeded",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			bin := filepath.Join(t.TempDir(), "docker")
			if err := os.WriteFile(bin, []byte(tc.script), 0o755); err != nil {
				t.Fatal(err)
			}
			docker := NewDocker(NewLogger(false))
			docker.Bin = bin
			ctx := context.Background()
			if tc.timeout > 0 {
				var cancel context.CancelFunc
				ctx, cancel = context.WithTimeout(ctx, tc.timeout)
				defer cancel()
			}
			state, err := docker.ContainerState(ctx, "gateway")
			if tc.wantDaemon {
				if !errors.Is(err, ErrDockerDaemonUnavailable) {
					t.Fatalf("daemon failure must return the sentinel: %v", err)
				}
				return
			}
			if tc.wantErr == "" {
				if err != nil || state != "" {
					t.Fatalf("confirmed missing container must be absent: state=%q err=%v", state, err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("inspection failure = %v, want error containing %q", err, tc.wantErr)
			}
		})
	}
}

func TestContainerStateUsesContainerOnlyInspection(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "docker")
	script := `#!/bin/sh
if [ "$1" != container ] || [ "$2" != inspect ]; then
  echo "generic inspect used: $*" >&2
  exit 42
fi
echo "Error: No such object: gateway" >&2
exit 1
`
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	docker := NewDocker(NewLogger(false))
	docker.Bin = bin
	state, err := docker.ContainerState(context.Background(), "gateway")
	if err != nil || state != "" {
		t.Fatalf("container-only inspection failed: state=%q err=%v", state, err)
	}
}

func TestContainerStateTreatsSlashPrefixedMissingContainerAsAbsent(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "docker")
	script := `#!/bin/sh
echo "Error: No such container: gateway" >&2
exit 1
`
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	docker := NewDocker(NewLogger(false))
	docker.Bin = bin
	state, err := docker.ContainerState(context.Background(), "/gateway")
	if err != nil || state != "" {
		t.Fatalf("slash-prefixed missing container must be absent: state=%q err=%v", state, err)
	}
}

func TestContainerStateReportsMissingDockerBinary(t *testing.T) {
	docker := NewDocker(NewLogger(false))
	docker.Bin = filepath.Join(t.TempDir(), "missing-docker")
	_, err := docker.ContainerState(context.Background(), "gateway")
	if err == nil || !strings.Contains(err.Error(), "docker binary") {
		t.Fatalf("missing Docker binary = %v, want an actionable error", err)
	}
}
