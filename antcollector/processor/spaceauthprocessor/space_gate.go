/*
 * Alipay.com Inc.
 * Copyright (c) 2004 All Rights Reserved.
 */

package spaceauthprocessor

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"aivision/collector/pkg/ingestidentity"
)

// spaceGate asks the AI Vision backend whether the authenticated Space and
// Agent may still ingest. The gateway verifies the ingest token offline; this
// optional service check is what makes an archived Space stop accepting writes
// even while an already-issued token is unexpired.
//
// The endpoint comes from AIVISION_BACKEND_ENDPOINT and the shared service key
// from AIVISION_INGEST_SECRET. When either variable is absent the check is
// disabled, so older deployments keep working after a gateway image upgrade.
type spaceGate struct {
	endpoint     string
	key          string
	client       *http.Client
	unconfigured bool
}

func spaceArchiveEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("AIVISION_SPACE_ARCHIVE_ENABLED"))) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

func newSpaceGate() *spaceGate {
	endpoint := strings.TrimSpace(os.Getenv("AIVISION_BACKEND_ENDPOINT"))
	key := strings.TrimSpace(os.Getenv("AIVISION_INGEST_SECRET"))
	if endpoint == "" || key == "" {
		if spaceArchiveEnabled() {
			// The deployment enables Archive without configuring the admission
			// check; admission cannot be established for any batch.
			return &spaceGate{unconfigured: true}
		}
		// Deployments without Archive keep their previous ingestion path; the
		// backend hides the action there because no gate is enforced.
		return nil
	}
	// A configured gate stays active even when new Archive actions are
	// disabled, so a feature rollback does not un-cutoff Spaces that are
	// already archived. AIVISION_SPACE_ARCHIVE_ENABLED only governs whether a
	// deployment may expose new Archive actions (enforced by the backend).
	return &spaceGate{
		endpoint: strings.TrimRight(endpoint, "/") + "/api/internal/ingest/space-state",
		key:      key,
		client: &http.Client{
			Timeout: time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

func (gate *spaceGate) check(ctx context.Context, claims *ingestidentity.Claims) error {
	if gate == nil || claims == nil || claims.SpaceID == "" || claims.AgentID == "" {
		return nil
	}
	if claims.GatewayForwarded {
		// The AI Vision backend minted this token while forwarding telemetry
		// (Langfuse compatibility or the onboarding demo). It already checked
		// the active Space and Agent, and calling back would deadlock its
		// request pool.
		return nil
	}
	if gate.unconfigured {
		// The deployment enabled Archive but did not configure the admission
		// check, so admission cannot be established. Reject with a retryable
		// error instead of silently accepting writes for a possibly archived
		// Space.
		return status.Error(codes.Unavailable, "aivision Space archive admission check is not configured")
	}
	payload, err := json.Marshal(struct {
		SpaceUUID string `json:"space_uuid"`
		AgentUUID string `json:"agent_uuid"`
	}{claims.SpaceID, claims.AgentID})
	if err != nil {
		return status.Error(codes.Unavailable, "aivision Space archive admission check failed")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, gate.endpoint, bytes.NewReader(payload))
	if err != nil {
		return status.Error(codes.Unavailable, "aivision Space archive admission check failed")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Aivision-Ingest-Key", gate.key)
	response, err := gate.client.Do(req)
	if err != nil {
		// Admission cannot be established. Retryable so the batch is not
		// terminal-rejected while the control plane recovers.
		return status.Error(codes.Unavailable, "aivision Space archive admission check unavailable")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return status.Error(codes.Unavailable, "aivision Space archive admission check unavailable")
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 4097))
	if err != nil || len(body) > 4096 {
		return status.Error(codes.Unavailable, "aivision Space archive admission check unavailable")
	}
	var result struct {
		Code *int `json:"code"`
		Data *struct {
			Allowed *bool `json:"allowed"`
		} `json:"data"`
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	if decoder.Decode(&result) != nil {
		return status.Error(codes.Unavailable, "aivision Space archive admission check unavailable")
	}
	if decoder.Decode(&struct{}{}) != io.EOF {
		return status.Error(codes.Unavailable, "aivision Space archive admission check unavailable")
	}
	if result.Code == nil || *result.Code != 0 || result.Data == nil || result.Data.Allowed == nil {
		return status.Error(codes.Unavailable, "aivision Space archive admission check unavailable")
	}
	if !*result.Data.Allowed {
		return status.Error(codes.PermissionDenied, "aivision Space is archived or the Agent is no longer active")
	}
	return nil
}
