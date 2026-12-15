package machine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/google/uuid"
)

const (
	cloudSnapshotMemory = "memory-ranges"
	cloudSnapshotDisk   = "disk.qcow2"
	cloudSnapshotState  = "state.json"
	cloudSnapshotConfig = "config.json"
	cloudMemoryMode     = "copyonwrite"
)

var cloudSnapshotFiles = []string{cloudSnapshotMemory, cloudSnapshotDisk, cloudSnapshotState, cloudSnapshotConfig}

func copySparseDisk(ctx context.Context, source, destination string) error {
	cmd := exec.CommandContext(ctx, "cp", "--reflink=auto", "--sparse=always", "--", source, destination)
	if output, err := cmd.CombinedOutput(); err != nil {
		return providerError(cloudName, fmt.Errorf("copy qcow2: %w: %s", err, output))
	}
	return os.Chmod(destination, 0o600)
}

type snapshotReader struct {
	ctx context.Context
	in  io.Reader
}

func (r snapshotReader) Read(buffer []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.in.Read(buffer)
}

// Hash fixed names with separate per-file digests so file boundaries are covered.
func cloudSnapshotHash(ctx context.Context, dir string) (string, error) {
	aggregate := sha256.New()
	buffer := make([]byte, 1<<20)
	for _, name := range cloudSnapshotFiles {
		path := filepath.Join(dir, name)
		info, err := os.Lstat(path)
		if err != nil {
			return "", err
		}
		if !info.Mode().IsRegular() {
			return "", fmt.Errorf("snapshot %s is not a regular file", name)
		}
		file, err := os.Open(path)
		if err != nil {
			return "", err
		}
		digest := sha256.New()
		_, copyErr := io.CopyBuffer(digest, snapshotReader{ctx: ctx, in: file}, buffer)
		if err := errors.Join(copyErr, file.Close()); err != nil {
			return "", err
		}
		_, _ = fmt.Fprintf(aggregate, "%s:%x\n", name, digest.Sum(nil))
	}
	return hex.EncodeToString(aggregate.Sum(nil)), nil
}

func (c *CloudHypervisor) Snapshot(ctx context.Context, agentID string) (Snapshot, error) {
	defer c.lock(agentID)()
	state, err := c.load(agentID)
	if err != nil {
		return Snapshot{}, err
	}
	if state.Status != "running" || state.Disk != c.diskPath(agentID) {
		return Snapshot{}, providerError(cloudName, errors.New("start the machine before snapshotting"))
	}
	id := time.Now().UTC().Format("20060102T150405Z") + "-" + uuid.NewString()
	root := filepath.Join(c.agentDir(agentID), "snapshots")
	if err := os.MkdirAll(root, 0o700); err != nil {
		return Snapshot{}, err
	}
	dir, err := os.MkdirTemp(root, ".staging-*")
	if err != nil {
		return Snapshot{}, err
	}
	defer os.RemoveAll(dir)
	if err := c.capture(ctx, state, dir); err != nil {
		return Snapshot{}, err
	}

	hash, err := cloudSnapshotHash(ctx, dir)
	if err != nil {
		return Snapshot{}, err
	}
	manifest := Snapshot{
		ID: id, AgentID: agentID, Provider: cloudName, CreatedAt: time.Now().UTC(),
		Memory: cloudSnapshotMemory, Disk: cloudSnapshotDisk, ProcessState: cloudSnapshotState,
		MemoryMode: cloudMemoryMode, SHA256: hash,
	}
	if err := writeJSON(filepath.Join(dir, "manifest.json"), manifest); err != nil {
		return Snapshot{}, err
	}
	if err := os.Rename(dir, filepath.Join(root, id)); err != nil {
		return Snapshot{}, err
	}
	state.SnapshotCount++
	if err := c.save(&state); err != nil {
		return Snapshot{}, err
	}
	return manifest, nil
}

func (c *CloudHypervisor) capture(ctx context.Context, state cloudState, dir string) (err error) {
	status, err := vmStatus(ctx, state)
	if err != nil {
		return err
	}
	if status != "running" {
		return providerError(cloudName, fmt.Errorf("snapshot requires a running guest, got %s", status))
	}
	defer func() {
		resumeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		status, statusErr := vmStatus(resumeCtx, state)
		if statusErr != nil || status == "paused" {
			err = errors.Join(err, cloudAction(resumeCtx, state, "vm.resume", nil))
		}
	}()
	if err := cloudAction(ctx, state, "vm.pause", nil); err != nil {
		return err
	}
	if err := cloudAction(ctx, state, "vm.snapshot", map[string]any{"destination_url": "file://" + dir}); err != nil {
		return err
	}
	return copySparseDisk(ctx, state.Disk, filepath.Join(dir, cloudSnapshotDisk))
}

func (c *CloudHypervisor) verifySnapshot(ctx context.Context, dir, snapshotID string, state cloudState) error {
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return providerError(cloudName, fmt.Errorf("read snapshot manifest: %w", err))
	}
	var manifest Snapshot
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return providerError(cloudName, fmt.Errorf("decode snapshot manifest: %w", err))
	}
	if manifest.ID != snapshotID || manifest.AgentID != state.AgentID || manifest.Provider != cloudName ||
		manifest.Memory != cloudSnapshotMemory || manifest.Disk != cloudSnapshotDisk ||
		manifest.ProcessState != cloudSnapshotState || manifest.MemoryMode != cloudMemoryMode {
		return providerError(cloudName, errors.New("snapshot manifest does not match this VM or snapshot format"))
	}
	actual, err := cloudSnapshotHash(ctx, dir)
	if err != nil {
		return providerError(cloudName, fmt.Errorf("verify snapshot: %w", err))
	}
	if actual != manifest.SHA256 {
		return providerError(cloudName, errors.New("snapshot checksum mismatch"))
	}
	raw, err = os.ReadFile(filepath.Join(dir, cloudSnapshotConfig))
	if err != nil {
		return err
	}
	var config struct {
		Disks []struct {
			Path string `json:"path"`
		} `json:"disks"`
		Vsock struct {
			Socket string `json:"socket"`
		} `json:"vsock"`
		Net []struct {
			TAP string `json:"tap"`
		} `json:"net"`
	}
	if err := json.Unmarshal(raw, &config); err != nil {
		return err
	}
	if len(config.Disks) != 1 || config.Disks[0].Path != c.diskPath(state.AgentID) ||
		config.Vsock.Socket != state.Socket+".vsock" {
		return providerError(cloudName, errors.New("snapshot device paths do not match this VM"))
	}
	tap, _, err := c.tapFor(state.AgentID)
	if err != nil {
		return err
	}
	if (tap == "" && len(config.Net) != 0) || (tap != "" && (len(config.Net) != 1 || config.Net[0].TAP != tap)) {
		return providerError(cloudName, errors.New("snapshot TAP does not match current configuration"))
	}
	return nil
}

func (c *CloudHypervisor) recoverInterruptedRestore(ctx context.Context, state *cloudState) error {
	disk := c.diskPath(state.AgentID)
	backup := disk + ".pre-restore"
	if _, err := os.Stat(backup); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if state.Status == "running" {
		// The restored VM was committed before cleanup was interrupted.
		return os.Remove(backup)
	}
	if err := c.stop(ctx, state); err != nil {
		return err
	}
	return os.Rename(backup, disk)
}

func (c *CloudHypervisor) Restore(ctx context.Context, agentID, snapshotID string) (_ State, err error) {
	defer c.lock(agentID)()
	state, err := c.load(agentID)
	if err != nil {
		return State{}, err
	}
	if err := CheckAgentID(snapshotID); err != nil {
		return State{}, err
	}
	if err := c.preflight(ctx); err != nil {
		return State{}, err
	}
	if err := c.recoverInterruptedRestore(ctx, &state); err != nil {
		return State{}, err
	}

	dir := filepath.Join(c.agentDir(agentID), "snapshots", snapshotID)
	if err := c.verifySnapshot(ctx, dir, snapshotID, state); err != nil {
		return State{}, err
	}
	disk := c.diskPath(agentID)
	stage := disk + ".restore"
	defer os.Remove(stage)
	if err := copySparseDisk(ctx, filepath.Join(dir, cloudSnapshotDisk), stage); err != nil {
		return State{}, err
	}
	if err := c.validateBacking(ctx, stage); err != nil {
		return State{}, err
	}
	if err := c.stop(ctx, &state); err != nil {
		return State{}, err
	}
	if err := ctx.Err(); err != nil {
		return State{}, err
	}
	backup := disk + ".pre-restore"
	if err := os.Rename(disk, backup); err != nil {
		return State{}, err
	}
	committed := false
	defer func() {
		if !committed {
			err = errors.Join(err, os.Rename(backup, disk))
		}
	}()
	if err := os.Rename(stage, disk); err != nil {
		return State{}, err
	}
	if err := c.launch(ctx, &state, "restoring", func() error {
		return cloudAction(ctx, state, "vm.restore", map[string]any{
			"source_url": "file://" + dir, "memory_restore_mode": "CopyOnWrite", "resume": true,
		})
	}); err != nil {
		return State{}, err
	}
	committed = true
	// Cleanup can be retried by the next lifecycle call after a successful commit.
	_ = os.Remove(backup)
	return state.State, nil
}
