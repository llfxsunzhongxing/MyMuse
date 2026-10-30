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
	db   *pgxpool.Pool
	aead cipher.AEAD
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
	if input.Kind != "api_key" && input.Kind != "oauth" && input.Kind != "bearer" {
		return Credential{}, errors.New("credential kind must be api_key, oauth or bearer")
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

func (s *Store) Secret(ctx context.Context, owner, agentID, id string) (string, string, error) {
	var ciphertext []byte
	var target string
	err := s.db.QueryRow(ctx, `
		SELECT ciphertext,target FROM credentials
		WHERE owner=$1 AND agent_id=$2 AND id=$3
		  AND (expires_at IS NULL OR expires_at > now())`, owner, agentID, id).Scan(&ciphertext, &target)
	if err != nil {
		return "", "", err
	}
	nonceSize := s.aead.NonceSize()
	if len(ciphertext) <= nonceSize {
		return "", "", errors.New("stored credential is invalid")
	}
	plaintext, err := s.aead.Open(nil, ciphertext[:nonceSize], ciphertext[nonceSize:], []byte(id))
	if err != nil {
		return "", "", errors.New("stored credential could not be decrypted")
	}
	return string(plaintext), target, nil
}
