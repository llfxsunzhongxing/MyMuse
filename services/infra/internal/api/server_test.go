package api

import (
	"testing"
	"time"
)

func TestCapabilityTokenIsSingleUseAndExpires(t *testing.T) {
	store := newTokenStore()
	token, err := store.issue(tokenClaim{AgentID: "alpha", ExpiresAt: time.Now().Add(time.Minute)})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := store.consume(token); !ok {
		t.Fatal("first use should succeed")
	}
	if _, ok := store.consume(token); ok {
		t.Fatal("second use must be rejected")
	}
	expired, err := store.issue(tokenClaim{ExpiresAt: time.Now().Add(-time.Second)})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := store.consume(expired); ok {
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
