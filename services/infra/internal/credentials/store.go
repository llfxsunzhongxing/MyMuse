package credentials

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Credential struct {
	ID        uuid.UUID  `json:"id"`
	Owner     string     `json:"owner"`
	AgentID   string     `json:"agentId"`
	Kind      string     `json:"kind"`
	Target    string     `json:"target"`
	Scopes    []string   `json:"scopes"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
	CreatedAt time.Time  `json:"createdAt"`
}

type SaveInput struct {
	Owner     string     `json:"owner"`
	AgentID   string     `json:"agentId"`
	Kind      string     `json:"kind"`
	Target    string     `json:"target"`
	Secret    string     `json:"secret"`
	Scopes    []string   `json:"scopes"`
	ExpiresAt *time.Time `json:"expiresAt"`
}

type Store struct {
	db     *pgxpool.Pool
	aead   cipher.AEAD
	google *GoogleCalendar
}

func New(ctx context.Context, databaseURL, keyValue string) (*Store, error) {
	key, err := base64.StdEncoding.DecodeString(keyValue)
	if err != nil || len(key) != 32 {
		return nil, errors.New("MYMUSE_ENCRYPTION_KEY must be 32 bytes encoded as base64")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	db, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		return nil, err
	}
	if err := db.Ping(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("credentials database: %w", err)
	}
	_, err = db.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS credentials(
			owner text NOT NULL, agent_id text NOT NULL, id uuid NOT NULL,
			kind text NOT NULL, target text NOT NULL, ciphertext bytea NOT NULL,
			scopes jsonb NOT NULL DEFAULT '[]'::jsonb, expires_at timestamptz,
			created_at timestamptz NOT NULL DEFAULT now(),
			updated_at timestamptz NOT NULL DEFAULT now(),
			PRIMARY KEY(owner, agent_id, id)
		)`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db: db, aead: aead}, nil
}

func (s *Store) Close() {
	s.db.Close()
}

func (s *Store) SetGoogleCalendar(google *GoogleCalendar) {
	s.google = google
}

func (s *Store) Save(ctx context.Context, input SaveInput) (Credential, error) {
	return s.saveWithID(ctx, uuid.New(), input)
}

// UpsertEnvironment imports one credential from process configuration. Its ID
// is deterministic so restarting the service updates rather than duplicates the
// same owner/agent/target/kind tuple.
func (s *Store) UpsertEnvironment(ctx context.Context, input SaveInput) (Credential, error) {
	name := strings.Join([]string{input.Owner, input.AgentID, input.Kind, input.Target}, "\x00")
	id := uuid.NewSHA1(uuid.NameSpaceURL, []byte(name))
	return s.saveWithID(ctx, id, input)
}

func (s *Store) saveWithID(ctx context.Context, id uuid.UUID, input SaveInput) (Credential, error) {
	if input.Owner == "" || input.AgentID == "" || input.Secret == "" {
		return Credential{}, errors.New("owner, agentId and secret are required")
	}
	if input.Kind != "api_key" && input.Kind != "oauth" && input.Kind != "bearer" && input.Kind != GoogleCalendarKind {
		return Credential{}, errors.New("unsupported credential kind")
	}
	if input.Kind == GoogleCalendarKind {
		if s.google == nil {
			return Credential{}, errors.New("Google Calendar OAuth is not configured")
		}
		if input.Target != GoogleCalendarBase || len(input.Scopes) != 1 || input.Scopes[0] != GoogleCalendarScope {
			return Credential{}, errors.New("Google Calendar credentials require the fixed Calendar target and read-only scope")
		}
	}
	target, err := url.Parse(input.Target)
	if err != nil || (target.Scheme != "https" && target.Scheme != "http") || target.Host == "" {
		return Credential{}, errors.New("credential target must be an absolute HTTP(S) URL")
	}
	created := time.Now().UTC()
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return Credential{}, err
	}
	ciphertext := s.aead.Seal(nonce, nonce, []byte(input.Secret), []byte(id.String()))
	_, err = s.db.Exec(ctx, `
		INSERT INTO credentials(owner,agent_id,id,kind,target,ciphertext,scopes,expires_at,created_at,updated_at)
		VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,now())
		ON CONFLICT(owner,agent_id,id) DO UPDATE SET
		  kind=excluded.kind,target=excluded.target,ciphertext=excluded.ciphertext,
		  scopes=excluded.scopes,expires_at=excluded.expires_at,updated_at=now()`,
		input.Owner, input.AgentID, id, input.Kind, input.Target, ciphertext, input.Scopes, input.ExpiresAt, created)
	if err != nil {
		return Credential{}, err
	}
	return Credential{
		ID: id, Owner: input.Owner, AgentID: input.AgentID, Kind: input.Kind,
		Target: input.Target, Scopes: input.Scopes, ExpiresAt: input.ExpiresAt, CreatedAt: created,
	}, nil
}

func EnvironmentInput(getenv func(string) string) (SaveInput, bool, error) {
	secret := getenv("MYMUSE_CREDENTIAL_SECRET")
	if secret == "" {
		return SaveInput{}, false, nil
	}
	target := getenv("MYMUSE_CREDENTIAL_TARGET")
	if target == "" {
		return SaveInput{}, true, errors.New("MYMUSE_CREDENTIAL_TARGET is required when MYMUSE_CREDENTIAL_SECRET is set")
	}
	kind := getenv("MYMUSE_CREDENTIAL_KIND")
	if kind == "" {
		kind = "bearer"
	}
	if kind == GoogleCalendarKind {
		return SaveInput{}, true, errors.New("Google Calendar refresh credentials must be registered via the credential API")
	}
	agentID := getenv("MYMUSE_CREDENTIAL_AGENT_ID")
	if agentID == "" {
		agentID = "default"
	}
	owner := getenv("MYMUSE_CREDENTIAL_OWNER")
	if owner == "" {
		owner = "local-user"
	}
	input := SaveInput{
		Owner: owner, AgentID: agentID, Kind: kind, Target: target, Secret: secret,
	}
	if value := getenv("MYMUSE_CREDENTIAL_EXPIRES_AT"); value != "" {
		expires, err := time.Parse(time.RFC3339, value)
		if err != nil {
			return SaveInput{}, true, errors.New("MYMUSE_CREDENTIAL_EXPIRES_AT must be RFC3339")
		}
		input.ExpiresAt = &expires
	}
	return input, true, nil
}

func (s *Store) Secret(ctx context.Context, owner, agentID, id string) (string, Credential, error) {
	var ciphertext []byte
	var credential Credential
	err := s.db.QueryRow(ctx, `
		SELECT ciphertext,target,scopes,kind FROM credentials
		WHERE owner=$1 AND agent_id=$2 AND id=$3
		  AND (expires_at IS NULL OR expires_at > now())`, owner, agentID, id).
		Scan(&ciphertext, &credential.Target, &credential.Scopes, &credential.Kind)
	if err != nil {
		return "", Credential{}, err
	}
	nonceSize := s.aead.NonceSize()
	if len(ciphertext) <= nonceSize {
		return "", Credential{}, errors.New("stored credential is invalid")
	}
	plaintext, err := s.aead.Open(nil, ciphertext[:nonceSize], ciphertext[nonceSize:], []byte(id))
	if err != nil {
		return "", Credential{}, errors.New("stored credential could not be decrypted")
	}
	return string(plaintext), credential, nil
}

func (s *Store) Metadata(ctx context.Context, owner, agentID, id string) (Credential, error) {
	var credential Credential
	err := s.db.QueryRow(ctx, `
		SELECT target,scopes,kind FROM credentials
		WHERE owner=$1 AND agent_id=$2 AND id=$3
		  AND (expires_at IS NULL OR expires_at > now())`, owner, agentID, id).
		Scan(&credential.Target, &credential.Scopes, &credential.Kind)
	return credential, err
}

func (s *Store) AccessToken(ctx context.Context, secret string, credential Credential) (string, error) {
	if credential.Kind != GoogleCalendarKind {
		return secret, nil
	}
	if s.google == nil {
		return "", errors.New("Google Calendar OAuth is not configured")
	}
	return s.google.accessToken(ctx, secret)
}

func (s *Store) Revoke(ctx context.Context, owner, agentID, id string) error {
	_, err := s.db.Exec(ctx, "DELETE FROM credentials WHERE owner=$1 AND agent_id=$2 AND id=$3", owner, agentID, id)
	return err
}

// The API and broker share the same PostgreSQL trust boundary. A permit issued
// under a previous autonomy state cannot be used after revocation or restoration.
func (s *Store) EgressAllowed(ctx context.Context, owner, version string) (bool, error) {
	var allowed bool
	err := s.db.QueryRow(ctx, `
		SELECT COALESCE((
			SELECT COALESCE(data->>'egressRevoked' = 'false' AND data->>'updatedAt' = $2, false)
			FROM records WHERE owner=$1 AND kind='security-state' AND id='autonomy'
		), $2 = '1970-01-01T00:00:00.000Z')`, owner, version).Scan(&allowed)
	return allowed, err
}

func (s *Store) ClaimEgressIssuance(ctx context.Context, owner, id, hash string, request any) (bool, error) {
	result, err := s.db.Exec(ctx, `
		UPDATE records SET data=jsonb_set(data,'{status}','"issued"'::jsonb),updated_at=now()
		WHERE owner=$1 AND kind='egress-approvals' AND id=$2
		  AND data->>'status'='consumed' AND data->>'actionHash'=$3
		  AND data->'request'=$4::jsonb AND (data->>'expiresAt')::timestamptz>now()`,
		owner, id, hash, request)
	return result.RowsAffected() == 1, err
}

func (s *Store) BeginEgressAudit(ctx context.Context, owner, agentID, humanRequestID, action, target, policyVersion, traceID string) (string, error) {
	id := uuid.NewString()
	_, err := s.db.Exec(ctx, `
		INSERT INTO audit_events(id,owner,agent_id,actor_spiffe_id,origin,human_request_id,action,resource,policy_version,trace_id,result,detail)
		VALUES($1,$2,$3,$4,'agent',$5,$6,$7,$8,$9,'executing','{}'::jsonb)`,
		id, owner, agentID, "spiffe://mymuse.local/agent/"+agentID, humanRequestID, action, target, policyVersion, traceID)
	return id, err
}

func (s *Store) FinishEgressAudit(ctx context.Context, owner, id, result string, status int) error {
	_, err := s.db.Exec(ctx, `
		UPDATE audit_events SET result=$3,detail=jsonb_build_object('providerStatus',$4::int)
		WHERE owner=$1 AND id=$2 AND result='executing'`, owner, id, result, status)
	return err
}
