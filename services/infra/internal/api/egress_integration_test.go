package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/mymuse/personal-agent/services/infra/internal/credentials"
)

func TestReviewedEgressWithPostgres(t *testing.T) {
	database := os.Getenv("MYMUSE_TEST_DATABASE_URL")
	if database == "" {
		t.Skip("requires an isolated PostgreSQL database with the API schema")
	}
	ctx := context.Background()
	db, err := pgxpool.New(ctx, database)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store, err := credentials.New(ctx, database, base64.StdEncoding.EncodeToString(make([]byte, 32)))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	owner := "fixture-" + uuid.NewString()
	defer func() {
		_, _ = db.Exec(ctx, "DELETE FROM records WHERE owner=$1", owner)
		_, _ = db.Exec(ctx, "DELETE FROM credentials WHERE owner=$1", owner)
	}()
	credential, err := store.Save(ctx, credentials.SaveInput{
		Owner: owner, AgentID: "alpha", Target: "https://example.com", Kind: "api_key",
		Secret: "fixture", Scopes: []string{"write"},
	})
	if err != nil {
		t.Fatal(err)
	}
	handler := New(nil, store, false)
	const target = "https://example.com/reviewed"
	createRequest := func() tokenRequest {
		return tokenRequest{
			Owner: owner, AgentID: "alpha", Target: target, Method: "POST",
			Credential: credential.ID.String(), Scopes: []string{"write"},
			ActionHash: strings.Repeat("a", 64), BodySHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("{}"))),
			ApprovalID: uuid.NewString(), AutonomyVersion: "1970-01-01T00:00:00.000Z",
			HumanRequestID: "fixture", PolicyVersion: "fixture", TraceID: strings.Repeat("b", 32),
		}
	}
	approve := func(input tokenRequest) {
		t.Helper()
		data := map[string]any{
			"status": "consumed", "actionHash": input.ActionHash,
			"expiresAt": time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
			"request": map[string]any{
				"agentId": input.AgentID, "credentialId": input.Credential,
				"target": input.Target, "method": input.Method, "scopes": input.Scopes,
				"bodySha256": input.BodySHA256,
			},
		}
		_, err := db.Exec(ctx, "INSERT INTO records(owner,kind,id,data) VALUES($1,'egress-approvals',$2,$3::jsonb)", owner, input.ApprovalID, data)
		if err != nil {
			t.Fatal(err)
		}
	}
	issue := func(input tokenRequest, expected int) string {
		t.Helper()
		payload, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest("POST", "/v1/egress/token", bytes.NewReader(payload)))
		if response.Code != expected {
			t.Fatalf("issue status = %d, want %d (%s)", response.Code, expected, response.Body)
		}
		var body struct{ Token string }
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Token
	}
	proxy := func(token, body string, expected int, match string) {
		t.Helper()
		req := httptest.NewRequest("POST", "/v1/egress/proxy", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-MyMuse-Target", target)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		if response.Code != expected || !strings.Contains(response.Body.String(), match) {
			t.Fatalf("proxy status = %d, want %d containing %q (%s)", response.Code, expected, match, response.Body)
		}
	}

	first := createRequest()
	issue(first, http.StatusForbidden)
	approve(first)
	unscoped := first
	unscoped.Scopes = []string{"other"}
	issue(unscoped, http.StatusForbidden)
	tampered := first
	tampered.Target = target + "-other"
	issue(tampered, http.StatusForbidden)
	token := issue(first, http.StatusCreated)
	issue(first, http.StatusForbidden)
	proxy(token, "changed body", http.StatusForbidden, "reviewed digest")
	proxy(token, "{}", http.StatusUnauthorized, "already used")

	second := createRequest()
	approve(second)
	token = issue(second, http.StatusCreated)
	revoke := func(agent string) {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{
			"owner": owner, "agentId": agent, "credentialId": credential.ID.String(),
		})
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest("POST", "/v1/credentials/revoke", bytes.NewReader(payload)))
		if response.Code != http.StatusOK {
			t.Fatalf("revocation returned %d", response.Code)
		}
	}
	revoke("beta")
	if _, err := store.Metadata(ctx, owner, "alpha", credential.ID.String()); err != nil {
		t.Fatal("revocation crossed the agent boundary")
	}
	third := createRequest()
	approve(third)
	credentialToken := issue(third, http.StatusCreated)
	revoke("alpha")
	proxy(credentialToken, "{}", http.StatusUnauthorized, "no longer available")
	_, err = db.Exec(ctx, `INSERT INTO records(owner,kind,id,data)
		VALUES($1,'security-state','autonomy','{"egressRevoked":true,"updatedAt":"2026-11-25T00:00:00.000Z"}')`, owner)
	if err != nil {
		t.Fatal(err)
	}
	proxy(token, "{}", http.StatusForbidden, "revoked")
}
