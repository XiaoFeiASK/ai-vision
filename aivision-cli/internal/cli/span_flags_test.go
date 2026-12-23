package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/antgroup/ai-vision/aivision-cli/internal/config"
)

func TestSpanGetParsesFlagsAroundBothIDs(t *testing.T) {
	t.Setenv(config.EnvConfigDir, t.TempDir())
	t.Setenv(config.EnvProfile, "")
	response := `{"trace_id":"trace-one","span_id":"span-one","status":{"code":"ERROR"},"attributes":{"input":"raw input","output":null}}`
	for _, order := range []string{"ids-first", "flags-first", "interspersed", "double-dash"} {
		t.Run(order, func(t *testing.T) {
			var requests int
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				if r.Method != http.MethodGet || r.URL.Path != "/openapi/v1/spaces/space/agents/product/trace/trace-one/span/span-one" {
					t.Errorf("wrong span request: %s %s", r.Method, r.URL.Path)
				}
				if r.URL.Query().Get("agent_uuid") != "agent-one" || r.Header.Get("Authorization") != "Bearer sk-aiv-test" {
					t.Errorf("requested span lost selected Agent or SpaceKey scope")
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"code":0,"data":` + response + `}`))
			}))
			defer server.Close()
			out := filepath.Join(t.TempDir(), "span.json")
			args := []string{"--endpoint", server.URL, "--space-key", "sk-aiv-test", "--space", "space", "--agent-product", "product"}
			flags := []string{"--param", "agent_uuid=agent-one", "--format=json", "--out", out}
			switch order {
			case "ids-first":
				args = append(args, "trace-one", "span-one")
				args = append(args, flags...)
			case "flags-first":
				args = append(args, flags...)
				args = append(args, "trace-one", "span-one")
			case "interspersed":
				args = append(args, "trace-one")
				args = append(args, flags...)
				args = append(args, "span-one")
			case "double-dash":
				args = append(args, flags...)
				args = append(args, "--", "trace-one", "span-one")
			}
			if err := querySpanGet(args); err != nil {
				t.Fatal(err)
			}
			if requests != 1 {
				t.Fatalf("requests = %d, want 1", requests)
			}
			raw, err := os.ReadFile(out)
			if err != nil {
				t.Fatalf("span --out was not honored: %v", err)
			}
			var got, want any
			if err := json.Unmarshal(raw, &got); err != nil {
				t.Fatalf("span --format json lost raw fields: %v", err)
			}
			_ = json.Unmarshal([]byte(response), &want)
			if !reflect.DeepEqual(got, want) {
				t.Errorf("span output = %s, want %s", raw, response)
			}
		})
	}
}

func TestSpanGetRejectsInvalidArgumentsBeforeRequest(t *testing.T) {
	t.Setenv(config.EnvConfigDir, t.TempDir())
	t.Setenv(config.EnvProfile, "")
	for _, trailing := range []string{"--unknown", "--out", "extra-span-id"} {
		t.Run(trailing, func(t *testing.T) {
			var requests int
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				_, _ = w.Write([]byte(`{"code":0,"data":{}}`))
			}))
			defer server.Close()
			args := []string{"--endpoint", server.URL, "--space-key", "sk-aiv-test", "--space", "space", "--agent-product", "product", "trace-one", "span-one", trailing}
			if err := querySpanGet(args); err == nil {
				t.Error("invalid trailing argument accepted")
			}
			if requests != 0 {
				t.Errorf("invalid arguments reached backend: %d requests", requests)
			}
		})
	}
}

func TestSpanListParsesFlagsAroundIDs(t *testing.T) {
	t.Setenv(config.EnvConfigDir, t.TempDir())
	t.Setenv(config.EnvProfile, "")
	t.Setenv(config.EnvEndpoint, "")
	t.Setenv(config.EnvAgentProduct, "")

	var requests int
	var body struct {
		IDs   []string `json:"spanIds"`
		Agent string   `json:"agent_uuid"`
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.Method != http.MethodPost || r.URL.Path != "/openapi/v1/spaces/space/agents/Codex/trace/trace/spans" {
			t.Errorf("unexpected span request: %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		_, _ = w.Write([]byte(`{"code":0,"data":[]}`))
	}))
	defer server.Close()

	for _, tc := range []struct {
		name      string
		args      []string
		wantIDs   []string
		wantAgent string
	}{
		{"flags-first", []string{"--endpoint", server.URL, "--agent-product", "Codex", "--param", "agent_uuid=sample", "trace", "first", "second"}, []string{"first", "second"}, "sample"},
		{"flags-last", []string{"trace", "first", "second", "--endpoint", server.URL, "--param", "agent_uuid=sample", "--agent-product", "Codex", "--format", "json"}, []string{"first", "second"}, "sample"},
		{"single-span", []string{"trace", "first", "--endpoint", server.URL, "--format", "json", "--agent-product", "Codex"}, []string{"first"}, ""},
		{"interspersed", []string{"trace", "--agent-product=Codex", "first", "--endpoint", server.URL, "--param=agent_uuid=sample", "second"}, []string{"first", "second"}, "sample"},
		{"double-dash", []string{"--endpoint", server.URL, "--agent-product=Codex", "trace", "first", "--", "-second"}, []string{"first", "-second"}, ""},
		{"option-ids", []string{"--endpoint", server.URL, "--agent-product=Codex", "trace", "first", "--", "--format=json", "-n"}, []string{"first", "--format=json", "-n"}, ""},
		{"dash-values", []string{
			"--endpoint", server.URL, "--agent-product=Codex", "trace", "first",
			"--limit", "-1", "--order-by", "-duration", "--fields=--format", "--param", "format=json",
		}, []string{"first"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requests, body.IDs, body.Agent = 0, nil, ""
			args := []string{"--space-key", "sk-aiv-test", "--space", "space"}
			if err := querySpanList(append(args, tc.args...)); err != nil {
				t.Fatal(err)
			}
			if requests != 1 || !reflect.DeepEqual(body.IDs, tc.wantIDs) || body.Agent != tc.wantAgent {
				t.Errorf("got %d requests with %+v, want one with IDs %v and Agent %q", requests, body, tc.wantIDs, tc.wantAgent)
			}
		})
	}
}

func TestSpanListRejectsInvalidArgumentsBeforeRequest(t *testing.T) {
	t.Setenv(config.EnvConfigDir, t.TempDir())
	t.Setenv(config.EnvProfile, "")
	for _, tc := range []struct {
		name string
		args []string
	}{
		{"missing-trace", nil},
		{"missing-span", []string{"trace", "--param=agent_uuid=sample"}},
		{"missing-value", []string{"trace", "first", "--param"}},
		{"missing-since", []string{"trace", "first", "--since", "--agent-product", "Other"}},
		{"missing-product", []string{"trace", "first", "--agent-product", "--format", "json"}},
		{"missing-param", []string{"trace", "first", "--param", "--agent-product=Other"}},
		{"missing-before-short-option", []string{"trace", "first", "--since", "-n=2"}},
		{"missing-before-help", []string{"trace", "first", "--since", "--help"}},
		{"missing-before-delimiter", []string{"trace", "first", "--since", "--", "second"}},
		{"unknown-flag", []string{"trace", "first", "--unknown"}},
		{"missing-format", []string{"trace", "first", "--format", "--agent-product", "Other"}},
		{"invalid-output", []string{"trace", "first", "--output=csv"}},
		{"overridden-format", []string{"trace", "first", "--format", "--agent-product", "Other", "--format=json"}},
		{"overridden-invalid-value", []string{"trace", "first", "--format", "csv", "--format=json"}},
		{"span-ids-override", []string{"trace", "first", "second", "--param", "spanIds=other"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requests := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				t.Errorf("unexpected %s %s with body %v", r.Method, r.URL.Path, body)
				_, _ = w.Write([]byte(`{"code":0,"data":[]}`))
			}))
			defer server.Close()
			args := []string{"--endpoint", server.URL, "--space-key", "sk-aiv-test", "--space", "space", "--agent-product", "Codex"}
			if err := querySpanList(append(args, tc.args...)); err == nil || requests != 0 {
				t.Errorf("expected an error and no requests, got requests=%d, err=%v", requests, err)
			}
		})
	}
}
