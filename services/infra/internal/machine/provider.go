package machine

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"
)

var safeID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

type State struct {
	AgentID       string    `json:"agentId"`
	Provider      string    `json:"provider"`
	Status        string    `json:"status"`
	Workspace     string    `json:"workspace,omitempty"`
	Browser       string    `json:"browser,omitempty"`
	Network       string    `json:"network"`
	Memory        string    `json:"memory,omitempty"`
	Disk          string    `json:"disk,omitempty"`
	PID           int       `json:"pid,omitempty"`
	SnapshotCount int       `json:"snapshotCount"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

type Snapshot struct {
	ID           string    `json:"id"`
	AgentID      string    `json:"agentId"`
	Provider     string    `json:"provider"`
	CreatedAt    time.Time `json:"createdAt"`
	Memory       string    `json:"memory"`
	Disk         string    `json:"disk"`
	ProcessState string    `json:"processState"`
	MemoryMode   string    `json:"memoryMode"`
	SHA256       string    `json:"sha256"`
}

type ExecResult struct {
	Output    string `json:"output"`
	ExitCode  int    `json:"exitCode"`
	TimedOut  bool   `json:"timedOut"`
	Truncated bool   `json:"truncated"`
}

type Provider interface {
	Name() string
	State(ctx context.Context, agentID string) (State, error)
	Start(ctx context.Context, agentID string) (State, error)
	Stop(ctx context.Context, agentID string) (State, error)
	Snapshot(ctx context.Context, agentID string) (Snapshot, error)
	Restore(ctx context.Context, agentID, snapshotID string) (State, error)
	Exec(ctx context.Context, agentID, command string, timeout time.Duration) (ExecResult, error)
}

func CheckAgentID(id string) error {
	if !safeID.MatchString(id) {
		return errors.New("agent id must contain only letters, numbers, dot, underscore and dash")
	}
	return nil
}

func providerError(provider string, err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("%s provider: %w", provider, err)
}

type limitedBuffer struct {
	data []byte
	max  int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	original := len(p)
	remaining := b.max - len(b.data)
	if remaining > 0 {
		if len(p) > remaining {
			p = p[:remaining]
		}
		b.data = append(b.data, p...)
	}
	return original, nil
}

func (b *limitedBuffer) String() string {
	return string(b.data)
}
