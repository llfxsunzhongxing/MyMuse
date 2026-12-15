package api

import (
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

func TestSPIFFEControlPlaneRequiresVerifiedRuntimeIdentity(t *testing.T) {
	protected := (&Server{requireSPIFFE: true}).identity(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	for _, fixture := range []struct {
		name, identity string
		verified       bool
		want           int
	}{
		{"header only", "spiffe://mymuse.local/runtime/api", false, 403},
		{"verified agent", "spiffe://mymuse.local/agent/alpha", true, 403},
		{"verified runtime", "spiffe://mymuse.local/runtime/api", true, 204},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			request := httptest.NewRequest("POST", "/v1/egress/token", http.NoBody)
			request.Header.Set("X-MyMuse-Spiffe-ID", "spiffe://mymuse.local/runtime/api")
			if fixture.verified {
				identity, err := url.Parse(fixture.identity)
				if err != nil {
					t.Fatal(err)
				}
				request.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{URIs: []*url.URL{identity}}}}}
			}
			response := httptest.NewRecorder()
			protected.ServeHTTP(response, request)
			if response.Code != fixture.want {
				t.Fatalf("got %d, want %d", response.Code, fixture.want)
			}
		})
	}
}

func TestCapabilityTokenIsSingleUseAndExpires(t *testing.T) {
	store := newTokenStore()
	token, err := store.issue(tokenClaim{AgentID: "alpha", ExpiresAt: time.Now().Add(time.Minute)})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := store.consume(token, "spiffe://mymuse.local/agent/beta"); ok {
		t.Fatal("another agent must not consume the token")
	}
	if _, ok := store.consume(token, "spiffe://mymuse.local/agent/alpha"); !ok {
		t.Fatal("first use should succeed")
	}
	if _, ok := store.consume(token, "spiffe://mymuse.local/agent/alpha"); ok {
		t.Fatal("second use must be rejected")
	}
	expired, err := store.issue(tokenClaim{ExpiresAt: time.Now().Add(-time.Second)})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := store.consume(expired, ""); ok {
		t.Fatal("expired token must be rejected")
	}
}

func TestOriginBindingRejectsDifferentHost(t *testing.T) {
	if !sameOrigin("https://api.example.com/v1/a", "https://api.example.com/v1/b") {
		t.Fatal("same origin should match")
	}
	if sameOrigin("https://api.example.com/v1/a", "https://evil.example/v1/a") {
		t.Fatal("different host must be rejected")
	}
}
