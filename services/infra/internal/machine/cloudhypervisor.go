package machine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type CloudHypervisor struct {
	root     string
	binary   string
	kernel   string
	baseDisk string
	tap      string
	memory   string
	vcpus    int
}

type cloudState struct {
	State
	Socket string `json:"socket"`
}

func NewCloudHypervisor(root, binary, kernel, baseDisk, tap, memory string, vcpus int) *CloudHypervisor {
	return &CloudHypervisor{
		root: root, binary: binary, kernel: kernel, baseDisk: baseDisk,
		tap: tap, memory: memory, vcpus: vcpus,
	}
}

func (c *CloudHypervisor) Name() string { return "cloud-hypervisor" }

func (c *CloudHypervisor) agentDir(agentID string) string {
	return filepath.Join(c.root, "cloud-hypervisor", agentID)
}

func (c *CloudHypervisor) statePath(agentID string) string {
	return filepath.Join(c.agentDir(agentID), "state.json")
}

func (c *CloudHypervisor) load(agentID string) (cloudState, error) {
	if err := CheckAgentID(agentID); err != nil {
		return cloudState{}, err
	}
	raw, err := os.ReadFile(c.statePath(agentID))
	if errors.Is(err, os.ErrNotExist) {
		return cloudState{
			State:  State{AgentID: agentID, Provider: "cloud-hypervisor", Status: "missing", Network: "gateway-only"},
			Socket: filepath.Join(c.agentDir(agentID), "api.sock"),
		}, nil
	}
	if err != nil {
		return cloudState{}, providerError("cloud-hypervisor", err)
	}
	var state cloudState
	if err := json.Unmarshal(raw, &state); err != nil {
		return cloudState{}, providerError("cloud-hypervisor", err)
	}
	return state, nil
}

func (c *CloudHypervisor) save(state cloudState) error {
	state.UpdatedAt = time.Now().UTC()
	if err := os.MkdirAll(c.agentDir(state.AgentID), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	tmp := c.statePath(state.AgentID) + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, c.statePath(state.AgentID))
}

func (c *CloudHypervisor) preflight() error {
	if runtime.GOOS != "linux" {
		return providerError("cloud-hypervisor", errors.New("Cloud Hypervisor requires Linux/KVM and cannot run on this host"))
	}
	if _, err := os.Stat("/dev/kvm"); err != nil {
		return providerError("cloud-hypervisor", errors.New("/dev/kvm is unavailable"))
	}
	if _, err := exec.LookPath(c.binary); err != nil {
		return providerError("cloud-hypervisor", fmt.Errorf("binary %s was not found", c.binary))
	}
	if c.kernel == "" || c.baseDisk == "" {
		return providerError("cloud-hypervisor", errors.New("MYMUSE_GUEST_KERNEL and MYMUSE_GUEST_DISK are required"))
	}
	return nil
}

func (c *CloudHypervisor) run(ctx context.Context, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, c.binary, args...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return output, providerError("cloud-hypervisor", fmt.Errorf("%w: %s", err, strings.TrimSpace(string(output))))
	}
	return output, nil
}

func (c *CloudHypervisor) api(ctx context.Context, socket, action string, body any) ([]byte, error) {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", socket)
		},
	}
	client := &http.Client{Transport: transport, Timeout: 20 * time.Second}
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = strings.NewReader(string(raw))
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPut, "http://localhost/api/v1/"+action, reader)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return nil, providerError("cloud-hypervisor", err)
	}
	defer response.Body.Close()
	output, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return output, providerError("cloud-hypervisor", fmt.Errorf("%s returned %d: %s", action, response.StatusCode, strings.TrimSpace(string(output))))
	}
	return output, nil
}

func (c *CloudHypervisor) launch(agentID string, extra []string) (cloudState, error) {
	state, err := c.load(agentID)
	if err != nil {
		return cloudState{}, err
	}
	if err := os.MkdirAll(c.agentDir(agentID), 0o700); err != nil {
		return cloudState{}, providerError("cloud-hypervisor", err)
	}
	_ = os.Remove(state.Socket)
	logFile, err := os.OpenFile(filepath.Join(c.agentDir(agentID), "cloud-hypervisor.log"),
		os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return cloudState{}, err
	}
	args := append([]string{"--api-socket", "path=" + state.Socket}, extra...)
	cmd := exec.Command(c.binary, args...)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		return cloudState{}, providerError("cloud-hypervisor", err)
	}
	state.PID = cmd.Process.Pid
	_ = cmd.Process.Release()
	_ = logFile.Close()
	return state, nil
}

func (c *CloudHypervisor) waitSocket(ctx context.Context, socket string) error {
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(socket); err == nil {
			if _, err := c.api(ctx, socket, "vm.info", nil); err == nil {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
	return providerError("cloud-hypervisor", errors.New("API socket did not become ready"))
}

func (c *CloudHypervisor) State(ctx context.Context, agentID string) (State, error) {
	state, err := c.load(agentID)
	if err != nil {
		return State{}, err
	}
	if state.Status == "running" {
		response, err := c.api(ctx, state.Socket, "vm.info", nil)
		if err != nil || len(response) == 0 {
			state.Status = "error"
		}
	}
	return state.State, nil
}

func (c *CloudHypervisor) Start(ctx context.Context, agentID string) (State, error) {
	if err := c.preflight(); err != nil {
		return State{}, err
	}
	state, err := c.load(agentID)
	if err != nil {
		return State{}, err
	}
	if state.Status == "running" {
		return state.State, nil
	}
	if state.PID > 0 {
		return c.State(ctx, agentID)
	}
	workspace := filepath.Join(c.agentDir(agentID), "workspace")
	browser := filepath.Join(c.agentDir(agentID), "browser")
	if err := os.MkdirAll(workspace, 0o700); err != nil {
		return State{}, err
	}
	if err := os.MkdirAll(browser, 0o700); err != nil {
		return State{}, err
	}
	disk := filepath.Join(c.agentDir(agentID), "state.qcow2")
	if _, err := os.Stat(disk); errors.Is(err, os.ErrNotExist) {
		cmd := exec.CommandContext(ctx, "qemu-img", "create", "-f", "qcow2", "-F", "raw", "-b", c.baseDisk, disk)
		if output, err := cmd.CombinedOutput(); err != nil {
			return State{}, providerError("cloud-hypervisor", fmt.Errorf("create state disk: %w: %s", err, output))
		}
	}
	state, err = c.launch(agentID, nil)
	if err != nil {
		return State{}, err
	}
	if err := c.waitSocket(ctx, state.Socket); err != nil {
		return State{}, err
	}
	config := map[string]any{
		"cpus":    map[string]any{"boot_vcpus": c.vcpus, "max_vcpus": c.vcpus},
		"memory":  map[string]any{"size": c.memory},
		"payload": map[string]any{"kernel": c.kernel, "cmdline": "root=/dev/vda1 rw console=ttyS0 console=hvc0"},
		"disks":   []map[string]any{{"path": disk, "image_type": "Qcow2"}},
		"rng":     map[string]any{"src": "/dev/urandom"},
		"serial":  map[string]any{"file": filepath.Join(c.agentDir(agentID), "serial.log")},
	}
	if c.tap != "" {
		config["net"] = []map[string]any{{"tap": c.tap, "mac": "52:54:00:12:34:56"}}
	}
	if _, err := c.api(ctx, state.Socket, "vm.create", config); err != nil {
		return State{}, err
	}
	if _, err := c.api(ctx, state.Socket, "vm.boot", nil); err != nil {
		return State{}, err
	}
	state.Status = "running"
	state.Workspace = workspace
	state.Browser = browser
	state.Disk = disk
	state.Memory = c.memory
	state.Network = "gateway-only"
	if err := c.save(state); err != nil {
		return State{}, err
	}
	return state.State, nil
}

func (c *CloudHypervisor) Stop(ctx context.Context, agentID string) (State, error) {
	state, err := c.load(agentID)
	if err != nil {
		return State{}, err
	}
	if state.Status == "missing" {
		return state.State, nil
	}
	if state.PID > 0 {
		_, _ = c.api(ctx, state.Socket, "vm.shutdown", nil)
		_, _ = c.api(ctx, state.Socket, "vmm.shutdown", nil)
	}
	state.Status = "stopped"
	state.PID = 0
	return state.State, c.save(state)
}

func copyFile(source, destination string) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(destination, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}

func hashFiles(paths ...string) (string, error) {
	hash := sha256.New()
	for _, path := range paths {
		file, err := os.Open(path)
		if err != nil {
			return "", err
		}
		if _, err := io.Copy(hash, file); err != nil {
			_ = file.Close()
			return "", err
		}
		_ = file.Close()
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func (c *CloudHypervisor) Snapshot(ctx context.Context, agentID string) (Snapshot, error) {
	state, err := c.load(agentID)
	if err != nil {
		return Snapshot{}, err
	}
	if state.Status != "running" {
		return Snapshot{}, providerError("cloud-hypervisor", errors.New("start the machine before snapshotting"))
	}
	id := time.Now().UTC().Format("20060102T150405Z")
	dir := filepath.Join(c.agentDir(agentID), "snapshots", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Snapshot{}, err
	}
	if _, err := c.api(ctx, state.Socket, "vm.pause", nil); err != nil {
		return Snapshot{}, err
	}
	resumed := false
	defer func() {
		if !resumed {
			_, _ = c.api(context.Background(), state.Socket, "vm.resume", nil)
		}
	}()
	if err := copyFile(state.Disk, filepath.Join(dir, "disk.qcow2")); err != nil {
		return Snapshot{}, providerError("cloud-hypervisor", fmt.Errorf("snapshot disk: %w", err))
	}
	if _, err := c.api(ctx, state.Socket, "vm.snapshot", map[string]any{
		"destination_url": "file://" + dir,
	}); err != nil {
		return Snapshot{}, err
	}
	if _, err := c.api(ctx, state.Socket, "vm.resume", nil); err != nil {
		return Snapshot{}, err
	}
	resumed = true
	hash, err := hashFiles(
		filepath.Join(dir, "memory-ranges"),
		filepath.Join(dir, "state.json"),
		filepath.Join(dir, "disk.qcow2"),
	)
	if err != nil {
		return Snapshot{}, err
	}
	manifest := Snapshot{
		ID: id, AgentID: agentID, Provider: "cloud-hypervisor", CreatedAt: time.Now().UTC(),
		Memory: "memory-ranges", Disk: "disk.qcow2", ProcessState: "state.json",
		MemoryMode: "copyonwrite", SHA256: hash,
	}
	raw, _ := json.MarshalIndent(manifest, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), raw, 0o600); err != nil {
		return Snapshot{}, err
	}
	state.SnapshotCount++
	if err := c.save(state); err != nil {
		return Snapshot{}, err
	}
	return manifest, nil
}

func (c *CloudHypervisor) Restore(ctx context.Context, agentID, snapshotID string) (State, error) {
	if err := c.preflight(); err != nil {
		return State{}, err
	}
	if err := CheckAgentID(snapshotID); err != nil {
		return State{}, err
	}
	dir := filepath.Join(c.agentDir(agentID), "snapshots", snapshotID)
	if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err != nil {
		return State{}, providerError("cloud-hypervisor", errors.New("snapshot manifest not found"))
	}
	prior, err := c.load(agentID)
	if err != nil {
		return State{}, err
	}
	_, _ = c.Stop(ctx, agentID)
	if prior.Disk != "" {
		if err := copyFile(filepath.Join(dir, "disk.qcow2"), prior.Disk); err != nil {
			return State{}, providerError("cloud-hypervisor", fmt.Errorf("restore disk: %w", err))
		}
	}
	state, err := c.launch(agentID, []string{
		"--restore", "source_url=file://" + dir + ",resume=true,memory_restore_mode=copyonwrite",
	})
	if err != nil {
		return State{}, err
	}
	if err := c.waitSocket(ctx, state.Socket); err != nil {
		return State{}, err
	}
	state.Status = "running"
	if err := c.save(state); err != nil {
		return State{}, err
	}
	return state.State, nil
}

func (c *CloudHypervisor) Exec(context.Context, string, string, time.Duration) (ExecResult, error) {
	return ExecResult{}, providerError(
		"cloud-hypervisor",
		errors.New("terminal requires the guest vsock agent; use MACHINE_PROVIDER=docker on development hosts"),
	)
}
