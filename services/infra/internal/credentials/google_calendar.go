package credentials

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	GoogleCalendarKind  = "google_calendar_readonly"
	GoogleCalendarScope = "https://www.googleapis.com/auth/calendar.readonly"
	GoogleCalendarBase  = "https://www.googleapis.com/calendar/v3"
	googleTokenEndpoint = "https://oauth2.googleapis.com/token"
)

// GoogleCalendar limits a managed refresh credential to one known API and scope.
// The provider may grant a refresh token a broader scope than the request, so
// only an explicitly reported single-scope access token is accepted.
type GoogleCalendar struct {
	clientID     string
	clientSecret string
	client       *http.Client
}

func NewGoogleCalendar(clientID, clientSecret string) (*GoogleCalendar, error) {
	if clientID == "" && clientSecret == "" {
		return nil, nil
	}
	if strings.TrimSpace(clientID) == "" || strings.TrimSpace(clientSecret) == "" {
		return nil, errors.New("Google Calendar OAuth needs both client ID and client secret")
	}
	return &GoogleCalendar{
		clientID: clientID, clientSecret: clientSecret,
		client: &http.Client{
			Timeout: 8 * time.Second,
			// No environment proxy or redirect may receive the refresh credential.
			Transport: &http.Transport{},
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (google *GoogleCalendar) accessToken(ctx context.Context, refreshToken string) (string, error) {
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {refreshToken},
		"client_id":     {google.clientID},
		"client_secret": {google.clientSecret},
		"scope":         {GoogleCalendarScope},
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, googleTokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", errors.New("Google Calendar credential refresh is unavailable")
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response, err := google.client.Do(request)
	if err != nil {
		return "", errors.New("Google Calendar credential refresh is unavailable")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", errors.New("Google Calendar credential refresh was rejected")
	}
	var result struct {
		AccessToken string `json:"access_token"`
		TokenType   string `json:"token_type"`
		ExpiresIn   int    `json:"expires_in"`
		Scope       string `json:"scope"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&result); err != nil {
		return "", errors.New("Google Calendar credential response was invalid")
	}
	scopes := strings.Fields(result.Scope)
	if len(scopes) != 1 || scopes[0] != GoogleCalendarScope ||
		!strings.EqualFold(result.TokenType, "Bearer") ||
		result.ExpiresIn <= 0 || result.ExpiresIn > 3600 ||
		result.AccessToken == "" || len(result.AccessToken) > 8192 ||
		strings.ContainsAny(result.AccessToken, " \t\r\n") {
		return "", errors.New("Google Calendar credential response lacked a suitable short-lived read-only token")
	}
	return result.AccessToken, nil
}

func GoogleCalendarAllows(method string, target *url.URL, scopes []string) bool {
	if method != http.MethodGet || target == nil || target.Scheme != "https" ||
		target.Host != "www.googleapis.com" || target.User != nil || target.Fragment != "" ||
		len(scopes) != 1 || scopes[0] != GoogleCalendarScope {
		return false
	}
	// This integration only needs the primary calendar event listing. Restrict
	// the route as well as the upstream OAuth scope.
	query, err := url.ParseQuery(target.RawQuery)
	if err != nil {
		return false
	}
	for key, values := range query {
		switch key {
		case "timeMin", "timeMax", "maxResults", "pageToken", "singleEvents", "orderBy":
			if len(values) != 1 {
				return false
			}
		default:
			return false
		}
	}
	return target.EscapedPath() == "/calendar/v3/calendars/primary/events"
}
