package credentials

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

type oauthTransport func(*http.Request) (*http.Response, error)

func (do oauthTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return do(request)
}

func TestGoogleCalendarRefreshRequiresExplicitReadOnlyScope(t *testing.T) {
	for _, fixture := range []struct {
		name     string
		status   int
		scope    string
		lifetime int
		pass     bool
	}{
		{"read-only", 200, GoogleCalendarScope, 3599, true},
		{"omitted scope", 200, "", 3599, false},
		{"broader scope", 200, GoogleCalendarScope + " https://www.googleapis.com/auth/calendar", 3599, false},
		{"unbounded token", 200, GoogleCalendarScope, 3601, false},
		{"revoked by provider", 400, GoogleCalendarScope, 3599, false},
		{"redirect", 307, GoogleCalendarScope, 3599, false},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			google, err := NewGoogleCalendar("client-fixture", "secret-fixture")
			if err != nil {
				t.Fatal(err)
			}
			calls := 0
			google.client.Transport = oauthTransport(func(request *http.Request) (*http.Response, error) {
				calls++
				if request.URL.String() != googleTokenEndpoint || request.Method != http.MethodPost {
					t.Fatal("refresh left the fixed Google token endpoint")
				}
				if err := request.ParseForm(); err != nil {
					t.Fatal(err)
				}
				for key, want := range map[string]string{
					"client_id": "client-fixture", "client_secret": "secret-fixture",
					"refresh_token": "refresh-fixture", "scope": GoogleCalendarScope,
					"grant_type": "refresh_token",
				} {
					if request.Form.Get(key) != want {
						t.Fatalf("unexpected refresh field %s", key)
					}
				}
				return &http.Response{
					StatusCode: fixture.status,
					Header:     http.Header{"Location": {"https://example.invalid/"}},
					Body: io.NopCloser(strings.NewReader(fmt.Sprintf(
						`{"access_token":"access-fixture","token_type":"Bearer","scope":%q,"expires_in":%d}`, fixture.scope, fixture.lifetime))),
				}, nil
			})
			token, err := google.accessToken(context.Background(), "refresh-fixture")
			if fixture.pass {
				if err != nil || token != "access-fixture" {
					t.Fatalf("valid refresh failed: %v", err)
				}
			} else if err == nil || token != "" {
				t.Fatal("invalid refresh yielded an access token")
			}
			if calls != 1 {
				t.Fatalf("refresh sent %d HTTP requests", calls)
			}
		})
	}
}

func TestGoogleCalendarAllowsOnlyPrimaryEventReads(t *testing.T) {
	for _, fixture := range []struct {
		method, target string
		scopes         []string
		want           bool
	}{
		{"GET", GoogleCalendarBase + "/calendars/primary/events?maxResults=5", []string{GoogleCalendarScope}, true},
		{"GET", GoogleCalendarBase + "/calendars/primary/events?access_token=other", []string{GoogleCalendarScope}, false},
		{"GET", GoogleCalendarBase + "/calendars/primary/events?maxResults=5&maxResults=6", []string{GoogleCalendarScope}, false},
		{"GET", GoogleCalendarBase + "/calendars/secondary/events", []string{GoogleCalendarScope}, false},
		{"GET", "https://www.googleapis.com/drive/v3/files", []string{GoogleCalendarScope}, false},
		{"POST", GoogleCalendarBase + "/calendars/primary/events", []string{GoogleCalendarScope}, false},
		{"GET", GoogleCalendarBase + "/calendars/primary/events", nil, false},
	} {
		target, err := url.Parse(fixture.target)
		if err != nil {
			t.Fatal(err)
		}
		if got := GoogleCalendarAllows(fixture.method, target, fixture.scopes); got != fixture.want {
			t.Errorf("%s %s: got %v, want %v", fixture.method, fixture.target, got, fixture.want)
		}
	}
}
