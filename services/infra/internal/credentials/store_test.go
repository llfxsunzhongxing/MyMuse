package credentials

import "testing"

func TestEnvironmentInput(t *testing.T) {
	values := map[string]string{
		"MYMUSE_CREDENTIAL_SECRET":   "secret-value",
		"MYMUSE_CREDENTIAL_TARGET":   "https://api.example.com",
		"MYMUSE_CREDENTIAL_KIND":     "api_key",
		"MYMUSE_CREDENTIAL_AGENT_ID": "alpha",
	}
	input, configured, err := EnvironmentInput(func(key string) string { return values[key] })
	if err != nil || !configured {
		t.Fatalf("configured=%v err=%v", configured, err)
	}
	if input.Secret != "secret-value" || input.AgentID != "alpha" || input.Kind != "api_key" {
		t.Fatalf("unexpected input: %#v", input)
	}
}

func TestEnvironmentInputRequiresTarget(t *testing.T) {
	_, configured, err := EnvironmentInput(func(key string) string {
		if key == "MYMUSE_CREDENTIAL_SECRET" {
			return "secret-value"
		}
		return ""
	})
	if !configured || err == nil {
		t.Fatal("expected a missing target error")
	}
}
