package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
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
	Owner           string
	AgentID         string
	Credential      string
	Target          string
	Method          string
	Scopes          []string
	ActionHash      string
	BodySHA256      string
	AutonomyVersion string
	HumanRequestID  string
	PolicyVersion   string
	TraceID         string
	ExpiresAt       time.Time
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
	for key, existing := range s.claims {
		if time.Now().After(existing.ExpiresAt) {
			delete(s.claims, key)
		}
	}
	s.claims[token] = claim
	s.mu.Unlock()
	return token, nil
}

func (s *tokenStore) consume(token string, requiredIdentity string) (tokenClaim, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	claim, ok := s.claims[token]
	if !ok {
		return tokenClaim{}, false
	}
	if time.Now().After(claim.ExpiresAt) {
		delete(s.claims, token)
		return tokenClaim{}, false
	}
	if requiredIdentity != "" && requiredIdentity != "spiffe://mymuse.local/agent/"+claim.AgentID {
		return tokenClaim{}, false
	}
	delete(s.claims, token)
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
	mux.HandleFunc("/v1/credentials/revoke", s.revokeCredential)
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
		if r.TLS != nil && len(r.TLS.VerifiedChains) > 0 {
			for _, uri := range r.TLS.VerifiedChains[0][0].URIs {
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
		if s.requireSPIFFE && r.URL.Path != "/health" && r.URL.Path != "/v1/egress/proxy" &&
			identity != "spiffe://mymuse.local/runtime/api" {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "The MyMuse control-plane workload identity is required"})
			return
		}
		r = r.WithContext(context.WithValue(r.Context(), identityKey{}, identity))
		next.ServeHTTP(w, r)
	})
}

type identityKey struct{}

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
		Path           string `json:"path"`
		Text           string `json:"text"`
		URL            string `json:"url"`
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
	case "files-list", "file-read", "file-write", "browser-read":
		s.guestWorkspace(ctx, w, agentID, action, body.Path, body.Text, body.URL)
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

func (s *Server) revokeCredential(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Owner      string `json:"owner"`
		AgentID    string `json:"agentId"`
		Credential string `json:"credentialId"`
	}
	if !decode(w, r, &input) {
		return
	}
	id, parseErr := uuid.Parse(input.Credential)
	if input.Owner == "" || machine.CheckAgentID(input.AgentID) != nil || parseErr != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "owner, agentId and credentialId are required"})
		return
	}
	if err := s.credentials.Revoke(r.Context(), input.Owner, input.AgentID, id.String()); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Credential revocation storage is unavailable"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"revoked": true})
}

type tokenRequest struct {
	Owner           string   `json:"owner"`
	AgentID         string   `json:"agentId"`
	Credential      string   `json:"credentialId"`
	Target          string   `json:"target"`
	Method          string   `json:"method"`
	Scopes          []string `json:"scopes"`
	ActionHash      string   `json:"actionHash"`
	BodySHA256      string   `json:"bodySha256"`
	AutonomyVersion string   `json:"autonomyVersion"`
	TraceID         string   `json:"traceId"`
	ApprovalID      string   `json:"approvalId"`
	HumanRequestID  string   `json:"humanRequestId"`
	PolicyVersion   string   `json:"policyVersion"`
}

func (s *Server) issueEgressToken(w http.ResponseWriter, r *http.Request) {
	var input tokenRequest
	if !decode(w, r, &input) {
		return
	}
	if input.Target == "" || input.Credential == "" || input.Owner == "" || input.AgentID == "" ||
		input.HumanRequestID == "" || input.TraceID == "" || input.PolicyVersion == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Target, credential, actor and audit fields are required"})
		return
	}
	target, targetError := url.Parse(input.Target)
	digest, digestError := hex.DecodeString(input.BodySHA256)
	if targetError != nil || target.Scheme != "https" || target.Host == "" || target.User != nil ||
		target.Fragment != "" || digestError != nil || len(digest) != sha256.Size ||
		!slices.Contains([]string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"}, input.Method) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "A valid HTTPS target, method and request body digest are required"})
		return
	}
	allowed, err := s.credentials.EgressAllowed(r.Context(), input.Owner, input.AutonomyVersion)
	if err != nil || !allowed {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Autonomous external egress is revoked or its state changed"})
		return
	}
	credential, err := s.credentials.Metadata(r.Context(), input.Owner, input.AgentID, input.Credential)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Credential is unavailable or expired"})
		return
	}
	if !credentialAllows(credential, input.Method, target, input.Scopes) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Credential is not authorized for this target"})
		return
	}
	claimed, err := s.credentials.ClaimEgressIssuance(r.Context(), input.Owner, input.ApprovalID, input.ActionHash, map[string]any{
		"agentId": input.AgentID, "credentialId": input.Credential, "target": input.Target,
		"method": input.Method, "scopes": input.Scopes, "bodySha256": input.BodySHA256,
	})
	if err != nil || !claimed {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "A matching unused egress approval is required"})
		return
	}
	token, err := s.tokens.issue(tokenClaim{
		Owner: input.Owner, AgentID: input.AgentID, Credential: input.Credential,
		Target: input.Target, Method: strings.ToUpper(input.Method), Scopes: input.Scopes,
		ActionHash: input.ActionHash, TraceID: input.TraceID, ExpiresAt: time.Now().Add(60 * time.Second),
		BodySHA256: input.BodySHA256, AutonomyVersion: input.AutonomyVersion,
		HumanRequestID: input.HumanRequestID, PolicyVersion: input.PolicyVersion,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Could not issue capability token"})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"token": token, "expiresIn": 60, "target": input.Target, "oneTime": true,
	})
}

func credentialAllows(credential credentials.Credential, method string, target *url.URL, scopes []string) bool {
	if credential.Kind == credentials.GoogleCalendarKind {
		return credentials.GoogleCalendarAllows(method, target, scopes)
	}
	if target == nil || !sameOrigin(credential.Target, target.String()) {
		return false
	}
	for _, scope := range scopes {
		if !slices.Contains(credential.Scopes, scope) {
			return false
		}
	}
	return true
}

func sameOrigin(allowed, requested string) bool {
	a, errA := url.Parse(allowed)
	b, errB := url.Parse(requested)
	return errA == nil && errB == nil && a.Scheme == b.Scheme && strings.EqualFold(a.Host, b.Host)
}

func publicAddresses(ctx context.Context, host string) ([]net.IPAddr, error) {
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil || len(addresses) == 0 {
		return nil, errors.New("target host could not be resolved")
	}
	for _, address := range addresses {
		ip := address.IP
		if !ip.IsGlobalUnicast() || ip.IsPrivate() {
			return nil, errors.New("non-public destinations are blocked")
		}
		if ipv4 := ip.To4(); ipv4 != nil && ipv4[0] == 100 && ipv4[1]&0xc0 == 64 {
			return nil, errors.New("shared address space is blocked")
		}
	}
	return addresses, nil
}

func (s *Server) egressProxy(w http.ResponseWriter, r *http.Request) {
	token, hasBearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !hasBearer {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "A capability Bearer token is required"})
		return
	}
	var requiredIdentity string
	if s.requireSPIFFE {
		requiredIdentity, _ = r.Context().Value(identityKey{}).(string)
		if requiredIdentity == "" {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "An Agent identity is required"})
			return
		}
	}
	claim, ok := s.tokens.consume(token, requiredIdentity)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Capability token is invalid, expired or already used"})
		return
	}
	if claim.Method != r.Method {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Capability is bound to a different method"})
		return
	}
	target, err := url.Parse(claim.Target)
	if err != nil || claim.Target != r.Header.Get("X-MyMuse-Target") {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Target does not match the capability"})
		return
	}
	// The capability target itself is the outbound URL; the header above is a
	// second defense against intermediary URL rewriting.
	body, err := io.ReadAll(r.Body)
	if err != nil || fmt.Sprintf("%x", sha256.Sum256(body)) != claim.BodySHA256 {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Request body does not match the reviewed digest"})
		return
	}
	allowed, err := s.credentials.EgressAllowed(r.Context(), claim.Owner, claim.AutonomyVersion)
	if err != nil || !allowed {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Autonomous external egress is revoked or its state changed"})
		return
	}
	secret, credential, err := s.credentials.Secret(r.Context(), claim.Owner, claim.AgentID, claim.Credential)
	if err != nil || !credentialAllows(credential, claim.Method, target, claim.Scopes) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Credential is no longer available"})
		return
	}
	addresses, err := publicAddresses(r.Context(), target.Hostname())
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
		return
	}
	request, err := http.NewRequestWithContext(r.Context(), claim.Method, claim.Target, io.NopCloser(bytes.NewReader(body)))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Could not build egress request"})
		return
	}
	secret, err = s.credentials.AccessToken(r.Context(), secret, credential)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Upstream credential refresh failed"})
		return
	}
	if credential.Kind == "api_key" {
		request.Header.Set("X-API-Key", secret)
	} else {
		request.Header.Set("Authorization", "Bearer "+secret)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-MyMuse-Agent", claim.AgentID)
	request.Header.Set("X-MyMuse-Action-Hash", claim.ActionHash)
	if trace, err := hex.DecodeString(claim.TraceID); err == nil && len(trace) == 16 {
		span := make([]byte, 8)
		if _, err := rand.Read(span); err == nil {
			request.Header.Set("traceparent", fmt.Sprintf("00-%s-%x-01", claim.TraceID, span))
		}
	}
	port := target.Port()
	if port == "" {
		port = "443"
	}
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	transport := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			// Keep the approved hostname for TLS verification and dial only the
			// address already validated above.
			return dialer.DialContext(ctx, network, net.JoinHostPort(addresses[0].IP.String(), port))
		},
	}
	client := &http.Client{
		Timeout:   20 * time.Second,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	auditID, err := s.credentials.BeginEgressAudit(r.Context(), claim.Owner, claim.AgentID, claim.HumanRequestID,
		"egress."+strings.ToLower(claim.Method), claim.Target, claim.PolicyVersion, claim.TraceID)
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Egress audit storage is unavailable"})
		return
	}
	finishAudit := func(result string, status int) {
		auditContext, cancelAudit := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
		defer cancelAudit()
		_ = s.credentials.FinishEgressAudit(auditContext, claim.Owner, auditID, result, status)
	}
	allowed, err = s.credentials.EgressAllowed(r.Context(), claim.Owner, claim.AutonomyVersion)
	if err != nil || !allowed {
		finishAudit("revoked", 0)
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Autonomous external egress is revoked or its state changed"})
		return
	}
	if _, err := s.credentials.Metadata(r.Context(), claim.Owner, claim.AgentID, claim.Credential); err != nil {
		finishAudit("revoked", 0)
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Credential is no longer available"})
		return
	}
	response, err := client.Do(request)
	if err != nil {
		finishAudit("outcome_unknown", 0)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Upstream request failed; it must not be retried automatically"})
		return
	}
	finishAudit("observed", response.StatusCode)
	defer response.Body.Close()
	w.Header().Set("Content-Type", response.Header.Get("Content-Type"))
	w.Header().Set("X-MyMuse-Outcome", "observed")
	w.WriteHeader(response.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(response.Body, 4<<20))
}

func TLSConfig(certFile, keyFile, caFile string) (*tls.Config, error) {
	if certFile == "" && keyFile == "" && caFile == "" {
		return nil, nil
	}
	if certFile == "" || keyFile == "" || caFile == "" {
		return nil, errors.New("service TLS requires certificate, key and CA files")
	}
	initial, err := loadTLSConfig(certFile, keyFile, caFile)
	if err != nil {
		return nil, err
	}
	initial.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) {
		return loadTLSConfig(certFile, keyFile, caFile)
	}
	return initial, nil
}

func loadTLSConfig(certFile, keyFile, caFile string) (*tls.Config, error) {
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
		MinVersion:             tls.VersionTLS13,
		Certificates:           []tls.Certificate{certificate},
		ClientAuth:             tls.RequireAndVerifyClientCert,
		ClientCAs:              pool,
		SessionTicketsDisabled: true,
	}, nil
}
