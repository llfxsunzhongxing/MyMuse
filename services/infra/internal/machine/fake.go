package machine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

type Fake struct {
	root string
}

func NewFake(root string) *Fake {
	return &Fake{root: filepath.Join(root, "fake-machines")}
}

func (f *Fake) Name() string { return "fake" }

func (f *Fake) agentDir(agentID string) string {
	return filepath.Join(f.root, agentID)
}

func (f *Fake) statePath(agentID string) string {
	return filepath.Join(f.agentDir(agentID), "state.json")
}

func (f *Fake) load(agentID string) (State, error) {
	if err := CheckAgentID(agentID); err != nil {
		return State{}, err
	}
	raw, err := os.ReadFile(f.statePath(agentID))
	if errors.Is(err, os.ErrNotExist) {
		return State{AgentID: agentID, Provider: "fake", Status: "missing", Network: "gateway-only"}, nil
	}
	if err != nil {
		return State{}, providerError("fake", err)
	}
	var state State
	if err := json.Unmarshal(raw, &state); err != nil {
		return State{}, providerError("fake", err)
	}
	return state, nil
}

func (f *Fake) save(state State) error {
	state.UpdatedAt = time.Now().UTC()
	if err := os.MkdirAll(f.agentDir(state.AgentID), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	tmp := f.statePath(state.AgentID) + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, f.statePath(state.AgentID))
}

func (f *Fake) State(_ context.Context, agentID string) (State, error) {
	return f.load(agentID)
}

func (f *Fake) Start(_ context.Context, agentID string) (State, error) {
	state, err := f.load(agentID)
	if err != nil {
		return State{}, err
	}
	state.Status = "running"
	state.Network = "gateway-only"
	state.Workspace = filepath.Join(f.agentDir(agentID), "workspace")
	state.Browser = filepath.Join(f.agentDir(agentID), "browser-profile")
	state.Memory = "simulated-runtime-memory"
	state.Disk = filepath.Join(f.agentDir(agentID), "state.qcow2")
	for _, directory := range []string{state.Workspace, state.Browser} {
		if err := os.MkdirAll(directory, 0o700); err != nil {
			return State{}, providerError("fake", err)
		}
	}
	return state, f.save(state)
}

func (f *Fake) Stop(_ context.Context, agentID string) (State, error) {
	state, err := f.load(agentID)
	if err != nil {
		return State{}, err
	}
	state.Status = "stopped"
	return state, f.save(state)
}

func (f *Fake) Snapshot(_ context.Context, agentID string) (Snapshot, error) {
	state, err := f.load(agentID)
	if err != nil {
		return Snapshot{}, err
	}
	if state.Status != "running" && state.Status != "stopped" {
		return Snapshot{}, providerError("fake", errors.New("start the machine before snapshotting"))
	}
	id := time.Now().UTC().Format("20060102T150405.000000000Z")
	dir := filepath.Join(f.agentDir(agentID), "snapshots", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Snapshot{}, providerError("fake", err)
	}
	manifest := Snapshot{
		ID: id, AgentID: agentID, Provider: "fake", CreatedAt: time.Now().UTC(),
		Memory: "memory-ranges", Disk: "disk-state", ProcessState: "state.json", MemoryMode: "fake",
	}
	raw, _ := json.Marshal(manifest)
	hash := sha256.Sum256(raw)
	manifest.SHA256 = hex.EncodeToString(hash[:])
	for name, content := range map[string][]byte{
		"memory-ranges": []byte("simulated RAM snapshot"),
		"disk-state":    []byte("simulated disk snapshot"),
		"state.json":    raw,
		"processes":     []byte("simulated paused processes"),
	} {
		if err := os.WriteFile(filepath.Join(dir, name), content, 0o600); err != nil {
			return Snapshot{}, providerError("fake", err)
		}
	}
	state.SnapshotCount++
	_ = f.save(state)
	return manifest, nil
}

func (f *Fake) Restore(_ context.Context, agentID, snapshotID string) (State, error) {
	if err := CheckAgentID(snapshotID); err != nil {
		return State{}, providerError("fake", err)
	}
	manifestPath := filepath.Join(f.agentDir(agentID), "snapshots", snapshotID, "state.json")
	if _, err := os.Stat(manifestPath); err != nil {
		return State{}, providerError("fake", fmt.Errorf("snapshot %s not found", snapshotID))
	}
	state, err := f.load(agentID)
	if err != nil {
		return State{}, err
	}
	state.Status = "running"
	if state.Network == "" {
		state.Network = "gateway-only"
	}
	return state, f.save(state)
}

func (f *Fake) Exec(_ context.Context, agentID, _ string, _ time.Duration) (ExecResult, error) {
	state, err := f.load(agentID)
	if err != nil {
		return ExecResult{}, err
	}
	if state.Status != "running" {
		return ExecResult{}, providerError("fake", errors.New("start the machine before using the terminal"))
	}
	return ExecResult{
		Output:   "Command accepted by the fake machine. No host command was executed.",
		ExitCode: 0,
	}, nil
}
