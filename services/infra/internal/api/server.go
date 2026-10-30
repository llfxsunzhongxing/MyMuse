package api

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/credentials"
	"github.com/mymuse/personal-agent/services/infra/internal/machine"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/propagation"
)

type Server struct {
	provider      machine.Provider
	credentials   *credentials.Store
	requireSPIFFE bool
	tokens        *tokenStore
}

type tokenClaim struct {
	Owner      string
	AgentID    string
	Credential string
	Target     string
	Method     string
	Scopes     []string
	ActionHash string
	TraceID    string
	ExpiresAt  time.Time
}

type tokenStore struct {
	mu     sync.Mutex
	claims map[string]tokenClaim
}

func newTokenStore() *tokenStore {
	return &tokenStore{claims: make(map[string]tokenClaim)}
}

func (s *tokenStore) issue(claim tokenClaim) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	s.mu.Lock()
	s.claims[token] = claim
	s.mu.Unlock()
	return token, nil
}

func (s *tokenStore) consume(token string) (tokenClaim, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	claim, ok := s.claims[token]
	if !ok {
		return tokenClaim{}, false
	}
	delete(s.claims, token)
	if time.Now().After(claim.ExpiresAt) {
		return tokenClaim{}, false
	}
	return claim, true
}

func New(provider machine.Provider, credentialStore *credentials.Store, requireSPIFFE bool) http.Handler {
	s := &Server{
		provider: provider, credentials: credentialStore,
		requireSPIFFE: requireSPIFFE, tokens: newTokenStore(),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.health)
	mux.HandleFunc("/v1/machines/", s.machines)
	mux.HandleFunc("/v1/credentials", s.saveCredential)
	mux.HandleFunc("/v1/egress/token", s.issueEgressToken)
	mux.HandleFunc("/v1/egress/proxy", s.egressProxy)
	return s.identity(s.limitBody(mux))
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (s *Server) identity(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		identity := strings.TrimSpace(r.Header.Get("X-MyMuse-Spiffe-ID"))
		verifiedTLS := false
		if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
			for _, uri := range r.TLS.PeerCertificates[0].URIs {
				if uri.Scheme == "spiffe" {
					identity = uri.String()
					verifiedTLS = true
					break
				}
			}
		}
		if s.requireSPIFFE && (!verifiedTLS || !strings.HasPrefix(identity, "spiffe://mymuse.local/")) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "A MyMuse SPIFFE workload identity is required"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) limitBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
		next.ServeHTTP(w, r)
	})
}

func (s *Server) health(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "provider": s.provider.Name(), "spiffeRequired": s.requireSPIFFE,
		"time": time.Now().UTC(),
	})
}

func decode(w http.ResponseWriter, r *http.Request, value any) bool {
	if r.Method != http.MethodPost && r.Method != http.MethodPut {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "Method not allowed"})
		return false
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON: " + err.Error()})
		return false
	}
	return true
}

func (s *Server) machines(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/v1/machines/"), "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Unknown machine action"})
		return
	}
	agentID, action := parts[0], parts[1]
	if err := machine.CheckAgentID(agentID); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	ctx, span := otel.Tracer("mymuse-infra").Start(ctx, "machine."+action)
	defer span.End()
	span.SetAttributes(attribute.String("mymuse.agent_id", agentID))
	var body struct {
		Owner          string `json:"owner"`
		TraceID        string `json:"traceId"`
		HumanRequestID string `json:"humanRequestId"`
		SnapshotID     string `json:"snapshotId"`
		Command        string `json:"command"`
		TimeoutMS      int    `json:"timeoutMs"`
	}
	if r.ContentLength != 0 && !decode(w, r, &body) {
		return
	}
	if body.TraceID == "" {
		body.TraceID = traceID(r)
	}
	otel.GetTextMapPropagator().Inject(ctx, propagation.HeaderCarrier(r.Header))
	switch action {
	case "status":
		state, err := s.provider.State(ctx, agentID)
		respond(w, http.StatusOK, state, err)
	case "start":
		state, err := s.provider.Start(ctx, agentID)
		respond(w, http.StatusOK, state, err)
	case "stop":
		state, err := s.provider.Stop(ctx, agentID)
		respond(w, http.StatusOK, state, err)
	case "snapshot":
		snapshot, err := s.provider.Snapshot(ctx, agentID)
		respond(w, http.StatusCreated, snapshot, err)
	case "restore":
		if body.SnapshotID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "snapshotId is required"})
			return
		}
		state, err := s.provider.Restore(ctx, agentID, body.SnapshotID)
		respond(w, http.StatusOK, state, err)
	case "exec":
		timeout := time.Duration(body.TimeoutMS) * time.Millisecond
		if timeout <= 0 || timeout > 30*time.Second {
			timeout = 30 * time.Second
		}
		result, err := s.provider.Exec(ctx, agentID, body.Command, timeout)
		respond(w, http.StatusOK, result, err)
	default:
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Unknown machine action"})
	}
}

func respond(w http.ResponseWriter, status int, value any, err error) {
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, status, value)
}

func traceID(r *http.Request) string {
	parts := strings.Split(r.Header.Get("traceparent"), "-")
	if len(parts) >= 3 && len(parts[1]) == 32 {
		return parts[1]
	}
	return strings.ReplaceAll(time.Now().UTC().Format("20060102150405.000000000"), ".", "")
}

func (s *Server) saveCredential(w http.ResponseWriter, r *http.Request) {
	var input credentials.SaveInput
	if !decode(w, r, &input) {
		return
	}
	saved, err := s.credentials.Save(r.Context(), input)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusCreated, saved)
}

type tokenRequest struct {
	Owner      string   `json:"owner"`
	AgentID    string   `json:"agentId"`
	Credential string   `json:"credentialId"`
	Target     string   `json:"target"`
	Method     string   `json:"method"`
	Scopes     []string `json:"scopes"`
	ActionHash string   `json:"actionHash"`
	TraceID    string   `json:"traceId"`
}

func (s *Server) issueEgressToken(w http.ResponseWriter, r *http.Request) {
	var input tokenRequest
	if !decode(w, r, &input) {
		return
	}
	if input.Target == "" || input.Credential == "" || input.Owner == "" || input.AgentID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "owner, agentId, credentialId and target are required"})
		return
	}
	_, allowedTarget, err := s.credentials.Secret(r.Context(), input.Owner, input.AgentID, input.Credential)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Credential is unavailable or expired"})
		return
	}
	if !sameOrigin(allowedTarget, input.Target) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Credential is not authorized for this target"})
		return
	}
	token, err := s.tokens.issue(tokenClaim{
		Owner: input.Owner, AgentID: input.AgentID, Credential: input.Credential,
		Target: input.Target, Method: strings.ToUpper(input.Method), Scopes: input.Scopes,
		ActionHash: input.ActionHash, TraceID: input.TraceID, ExpiresAt: time.Now().Add(60 * time.Second),
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Could not issue capability token"})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"token": token, "expiresIn": 60, "target": input.Target, "oneTime": true,
	})
}

func sameOrigin(allowed, requested string) bool {
	a, errA := url.Parse(allowed)
	b, errB := url.Parse(requested)
	return errA == nil && errB == nil && a.Scheme == b.Scheme && strings.EqualFold(a.Host, b.Host)
}

func publicDestination(ctx context.Context, target *url.URL) error {
	if target.Scheme != "https" && target.Scheme != "http" {
		return errors.New("target must use http or https")
	}
	host := target.Hostname()
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil || len(addresses) == 0 {
		return errors.New("target host could not be resolved")
	}
	for _, address := range addresses {
		ip := address.IP
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
			return errors.New("private and loopback destinations are blocked")
		}
	}
	return nil
}

func (s *Server) egressProxy(w http.ResponseWriter, r *http.Request) {
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	claim, ok := s.tokens.consume(token)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Capability token is invalid, expired or already used"})
		return
	}
	if claim.Method != "" && claim.Method != r.Method {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Capability is bound to a different method"})
		return
	}
	target, err := url.Parse(claim.Target)
	if err != nil || !sameOrigin(claim.Target, r.Header.Get("X-MyMuse-Target")) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Target does not match the capability"})
		return
	}
	// The capability target itself is the outbound URL; the header above is a
	// second defense against intermediary URL rewriting.
	if err := publicDestination(r.Context(), target); err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
		return
	}
	secret, _, err := s.credentials.Secret(r.Context(), claim.Owner, claim.AgentID, claim.Credential)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Credential is no longer available"})
		return
	}
	request, err := http.NewRequestWithContext(r.Context(), claim.Method, claim.Target, r.Body)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Could not build egress request"})
		return
	}
	request.Header.Set("Authorization", "Bearer "+secret)
	request.Header.Set("X-MyMuse-Agent", claim.AgentID)
	request.Header.Set("X-MyMuse-Action-Hash", claim.ActionHash)
	request.Header.Set("traceparent", r.Header.Get("traceparent"))
	client := &http.Client{
		Timeout: 20 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	response, err := client.Do(request)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Upstream request failed; it must not be retried automatically"})
		return
	}
	defer response.Body.Close()
	w.Header().Set("Content-Type", response.Header.Get("Content-Type"))
	w.Header().Set("X-MyMuse-Outcome", "observed")
	w.WriteHeader(response.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(response.Body, 4<<20))
}

func TLSConfig(certFile, keyFile, caFile string) (*tls.Config, error) {
	if certFile == "" || keyFile == "" || caFile == "" {
		return nil, nil
	}
	certificate, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return nil, fmt.Errorf("load service certificate: %w", err)
	}
	caRaw, err := os.ReadFile(caFile)
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caRaw) {
		return nil, errors.New("SERVICE_CA_CERT_PATH has no PEM certificates")
	}
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{certificate},
		ClientAuth:   tls.RequireAndVerifyClientCert,
		ClientCAs:    pool,
	}, nil
}
