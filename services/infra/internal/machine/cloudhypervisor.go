package machine

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const cloudName = "cloud-hypervisor"

type CloudHypervisor struct {
	root     string
	binary   string
	kernel   string
	baseDisk string
	tap      string
	memory   string
	vcpus    int
	locks    [256]sync.Mutex
}

type cloudState struct {
	State
	Socket       string `json:"socket"`
	ProcessStart string `json:"processStart,omitempty"`
}

func NewCloudHypervisor(root, binary, kernel, baseDisk, tap, memory string, vcpus int) *CloudHypervisor {
	return &CloudHypervisor{
		root: root, binary: binary, kernel: kernel, baseDisk: baseDisk,
		tap: tap, memory: memory, vcpus: vcpus,
	}
}

func (c *CloudHypervisor) Name() string { return cloudName }

func (c *CloudHypervisor) agentDir(agentID string) string {
	return filepath.Join(c.root, cloudName, agentID)
}

func (c *CloudHypervisor) diskPath(agentID string) string {
	return filepath.Join(c.agentDir(agentID), "state.qcow2")
}

func (c *CloudHypervisor) statePath(agentID string) string {
	return filepath.Join(c.agentDir(agentID), "state.json")
}

// Unix sockets have a fixed path limit. Using the agent ID digest also
// permits long IDs while keeping each VMM and guest socket distinct.
func (c *CloudHypervisor) socketPath(agentID string) string {
	sum := sha256.Sum256([]byte(agentID))
	return filepath.Join(c.root, "ch-sockets", fmt.Sprintf("%x.sock", sum[:16]))
}

func (c *CloudHypervisor) lock(agentID string) func() {
	hash := fnv.New32a()
	_, _ = hash.Write([]byte(agentID))
	mu := &c.locks[hash.Sum32()%uint32(len(c.locks))]
	mu.Lock()
	return mu.Unlock
}

func (c *CloudHypervisor) load(agentID string) (cloudState, error) {
	if err := CheckAgentID(agentID); err != nil {
		return cloudState{}, err
	}
	raw, err := os.ReadFile(c.statePath(agentID))
	if errors.Is(err, os.ErrNotExist) {
		return cloudState{
			State:  State{AgentID: agentID, Provider: cloudName, Status: "missing", Network: "isolated"},
			Socket: c.socketPath(agentID),
		}, nil
	}
	if err != nil {
		return cloudState{}, providerError(cloudName, err)
	}
	var state cloudState
	if err := json.Unmarshal(raw, &state); err != nil {
		return cloudState{}, providerError(cloudName, err)
	}
	if state.AgentID != agentID || state.Provider != cloudName ||
		(state.Socket != c.socketPath(agentID) && state.Socket != filepath.Join(c.agentDir(agentID), "api.sock")) {
		return cloudState{}, providerError(cloudName, errors.New("invalid VM state identity"))
	}
	return state, nil
}

func writeJSON(path string, value any) error {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".metadata-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, writeErr := tmp.Write(raw)
	syncErr := tmp.Sync()
	closeErr := tmp.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func (c *CloudHypervisor) save(state *cloudState) error {
	state.UpdatedAt = time.Now().UTC()
	if err := os.MkdirAll(c.agentDir(state.AgentID), 0o700); err != nil {
		return err
	}
	return writeJSON(c.statePath(state.AgentID), state)
}

var memoryPattern = regexp.MustCompile("^([0-9]+)([KMGTP]?)B?$")
var tapPattern = regexp.MustCompile("^[A-Za-z0-9_.-]+$")
var version55 = regexp.MustCompile("(^|[^0-9])v?55([.]|$)")

func memoryBytes(spec string) (uint64, error) {
	match := memoryPattern.FindStringSubmatch(strings.ToUpper(strings.TrimSpace(spec)))
	if len(match) == 0 {
		return 0, fmt.Errorf("invalid MYMUSE_CH_MEMORY %q", spec)
	}
	size, err := strconv.ParseUint(match[1], 10, 64)
	shift := 0
	if match[2] != "" {
		shift = 10 * (1 + strings.Index("KMGTP", match[2]))
	}
	if err != nil || size == 0 || size > ^uint64(0)>>shift {
		return 0, fmt.Errorf("invalid MYMUSE_CH_MEMORY %q", spec)
	}
	return size << shift, nil
}

func (c *CloudHypervisor) preflight(ctx context.Context) error {
	if runtime.GOOS != "linux" {
		return providerError(cloudName, errors.New("Cloud Hypervisor requires Linux/KVM"))
	}
	device, err := os.OpenFile("/dev/kvm", os.O_RDWR, 0)
	if err != nil {
		return providerError(cloudName, fmt.Errorf("requires access to /dev/kvm: %w", err))
	}
	_ = device.Close()
	version, err := exec.CommandContext(ctx, c.binary, "--version").Output()
	if err != nil {
		return providerError(cloudName, fmt.Errorf("query Cloud Hypervisor version: %w", err))
	}
	if !version55.MatchString(strings.TrimSpace(string(version))) {
		return providerError(cloudName, fmt.Errorf("expected Cloud Hypervisor v55.0 series, got %q", strings.TrimSpace(string(version))))
	}
	for _, path := range []string{c.kernel, c.baseDisk} {
		if !filepath.IsAbs(path) {
			return providerError(cloudName, errors.New("MYMUSE_GUEST_KERNEL and MYMUSE_GUEST_DISK must be absolute paths"))
		}
		info, err := os.Stat(path)
		if err != nil {
			return providerError(cloudName, err)
		}
		if !info.Mode().IsRegular() {
			return providerError(cloudName, fmt.Errorf("expected a regular file: %s", path))
		}
	}
	if c.vcpus <= 0 || c.vcpus > 255 {
		return providerError(cloudName, errors.New("MYMUSE_CH_VCPUS must be between 1 and 255"))
	}
	if _, err := memoryBytes(c.memory); err != nil {
		return providerError(cloudName, err)
	}
	return nil
}

// A TAP setting is a template. Each VM gets a distinct, preprovisioned TAP
// and MAC. Absent a template, there is no guest NIC or direct network path.
func (c *CloudHypervisor) tapFor(agentID string) (string, [32]byte, error) {
	sum := sha256.Sum256([]byte(agentID))
	if c.tap == "" {
		return "", sum, nil
	}
	if strings.Count(c.tap, "{id}") != 1 {
		return "", sum, errors.New("MYMUSE_CH_TAP must contain one {id} placeholder")
	}
	tap := strings.Replace(c.tap, "{id}", fmt.Sprintf("%x", sum[:6]), 1)
	if len(tap) > 15 || !tapPattern.MatchString(tap) {
		return "", sum, errors.New("expanded TAP name must contain at most 15 letters, digits, dots, underscores or dashes")
	}
	return tap, sum, nil
}

func (c *CloudHypervisor) vmConfig(state cloudState) (map[string]any, error) {
	size, err := memoryBytes(c.memory)
	if err != nil {
		return nil, err
	}
	tap, sum, err := c.tapFor(state.AgentID)
	if err != nil {
		return nil, err
	}
	// The kernel's reserved CID values are 0, 1, 2, and all ones.
	cid := uint64(binary.BigEndian.Uint32(sum[:4]))%(1<<32-4) + 3
	config := map[string]any{
		"cpus":    map[string]any{"boot_vcpus": c.vcpus, "max_vcpus": c.vcpus},
		"memory":  map[string]any{"size": size, "shared": false},
		"payload": map[string]any{"kernel": c.kernel, "cmdline": "root=/dev/vda1 rw console=ttyS0"},
		"disks":   []map[string]any{{"path": c.diskPath(state.AgentID), "image_type": "Qcow2", "backing_files": true}},
		"serial":  map[string]any{"mode": "File", "file": filepath.Join(c.agentDir(state.AgentID), "serial.log")},
		"console": map[string]any{"mode": "Off"},
		"vsock":   map[string]any{"cid": cid, "socket": state.Socket + ".vsock"},
	}
	if tap != "" {
		mac := net.HardwareAddr{0x02, sum[7], sum[8], sum[9], sum[10], sum[11]}
		config["net"] = []map[string]any{{"tap": tap, "mac": mac.String()}}
	}
	return config, nil
}

func cloudAPI(ctx context.Context, socket, method, action string, body any) ([]byte, error) {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", socket)
		},
		DisableKeepAlives: true,
	}
	client := &http.Client{Transport: transport}
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = strings.NewReader(string(raw))
	}
	request, err := http.NewRequestWithContext(ctx, method, "http://localhost/api/v1/"+action, reader)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return nil, providerError(cloudName, err)
	}
	defer response.Body.Close()
	output, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, providerError(cloudName, fmt.Errorf("%s returned %d: %s", action, response.StatusCode, strings.TrimSpace(string(output))))
	}
	return output, nil
}

func cloudAction(ctx context.Context, state cloudState, action string, body any) error {
	_, err := cloudAPI(ctx, state.Socket, http.MethodPut, action, body)
	return err
}

func vmStatus(ctx context.Context, state cloudState) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	raw, err := cloudAPI(ctx, state.Socket, http.MethodGet, "vm.info", nil)
	if err != nil {
		return "", err
	}
	var info struct {
		State string `json:"state"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return "", err
	}
	if info.State == "" {
		return "", errors.New("VM info did not include its state")
	}
	return strings.ToLower(info.State), nil
}

func processStart(pid int) string {
	if pid <= 0 {
		return ""
	}
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return ""
	}
	end := strings.LastIndexByte(string(raw), ')')
	if end < 0 {
		return ""
	}
	fields := strings.Fields(string(raw[end+1:]))
	if len(fields) <= 19 || fields[0] == "Z" || fields[0] == "X" {
		return ""
	}
	return fields[19] // /proc stat field 22, process start time since boot.
}

func processAlive(state cloudState) bool {
	start := processStart(state.PID)
	return start != "" && (state.ProcessStart == "" || start == state.ProcessStart)
}

func (c *CloudHypervisor) launch(ctx context.Context, state *cloudState, phase string, setup func() error) (err error) {
	if len(state.Socket+".vsock") > 107 {
		return providerError(cloudName, errors.New("Unix socket path is too long; set a shorter absolute DATA_DIR"))
	}
	if err := os.MkdirAll(filepath.Dir(state.Socket), 0o700); err != nil {
		return err
	}
	for _, socket := range []string{state.Socket, state.Socket + ".vsock"} {
		if err := os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	logFile, err := os.OpenFile(filepath.Join(c.agentDir(state.AgentID), "cloud-hypervisor.log"),
		os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	cmd := exec.Command(c.binary, "--api-socket", "path="+state.Socket)
	cmd.Stdout, cmd.Stderr = logFile, logFile
	err = cmd.Start()
	_ = logFile.Close()
	if err != nil {
		return providerError(cloudName, err)
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()
	defer func() {
		if err != nil {
			_ = cmd.Process.Kill()
			<-done
		}
	}()
	state.PID = cmd.Process.Pid
	state.ProcessStart = processStart(state.PID)
	state.Status = phase
	if err := c.save(state); err != nil {
		return err
	}

	readyCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		pingCtx, cancelPing := context.WithTimeout(readyCtx, 100*time.Millisecond)
		_, pingErr := cloudAPI(pingCtx, state.Socket, http.MethodGet, "vmm.ping", nil)
		cancelPing()
		if pingErr == nil {
			break
		}
		select {
		case <-done:
			return providerError(cloudName, errors.New("VMM exited before API ready; inspect cloud-hypervisor.log"))
		case <-readyCtx.Done():
			return providerError(cloudName, fmt.Errorf("API socket did not become ready: %w", readyCtx.Err()))
		case <-ticker.C:
		}
	}
	if err := setup(); err != nil {
		return err
	}
	status, err := vmStatus(ctx, *state)
	if err != nil {
		return err
	}
	if status != "running" {
		return providerError(cloudName, fmt.Errorf("expected a running VM, got %s", status))
	}
	state.Status = status
	return c.save(state)
}

func (c *CloudHypervisor) State(ctx context.Context, agentID string) (State, error) {
	defer c.lock(agentID)()
	state, err := c.load(agentID)
	if err != nil {
		return State{}, err
	}
	if state.Status == "running" {
		if status, err := vmStatus(ctx, state); err == nil {
			state.Status = status
		} else {
			state.Status = "error"
		}
	}
	return state.State, nil
}

func (c *CloudHypervisor) prepareStart(ctx context.Context, state *cloudState) error {
	if err := os.MkdirAll(c.agentDir(state.AgentID), 0o700); err != nil {
		return err
	}
	state.Socket = c.socketPath(state.AgentID)
	state.Disk = c.diskPath(state.AgentID)
	state.Workspace = "" // Guest state resides on its VM disk.
	state.Browser = ""
	state.Memory = c.memory
	tap, _, err := c.tapFor(state.AgentID)
	if err != nil {
		return err
	}
	state.Network = "isolated"
	if tap != "" {
		state.Network = "managed-tap"
	}
	if _, err := os.Stat(state.Disk); err == nil {
		return c.validateBacking(ctx, state.Disk)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	stage := state.Disk + ".new"
	defer os.Remove(stage)
	cmd := exec.CommandContext(ctx, "qemu-img", "create", "-f", "qcow2", "-F", "raw", "-b", c.baseDisk, stage)
	if output, err := cmd.CombinedOutput(); err != nil {
		return providerError(cloudName, fmt.Errorf("create state disk: %w: %s", err, output))
	}
	if err := os.Chmod(stage, 0o600); err != nil {
		return err
	}
	return os.Rename(stage, state.Disk)
}

func (c *CloudHypervisor) validateBacking(ctx context.Context, disk string) error {
	output, err := exec.CommandContext(ctx, "qemu-img", "info", "--output=json", disk).Output()
	if err != nil {
		return providerError(cloudName, fmt.Errorf("inspect qcow2 backing image: %w", err))
	}
	var info struct {
		Format  string `json:"format"`
		Backing string `json:"full-backing-filename"`
	}
	if err := json.Unmarshal(output, &info); err != nil {
		return err
	}
	if info.Format != "qcow2" || filepath.Clean(info.Backing) != filepath.Clean(c.baseDisk) {
		return providerError(cloudName, errors.New("VM disk backing image does not match MYMUSE_GUEST_DISK"))
	}
	return nil
}

func (c *CloudHypervisor) Start(ctx context.Context, agentID string) (State, error) {
	defer c.lock(agentID)()
	state, err := c.load(agentID)
	if err != nil {
		return State{}, err
	}
	if err := c.preflight(ctx); err != nil {
		return State{}, err
	}
	if err := c.recoverInterruptedRestore(ctx, &state); err != nil {
		return State{}, err
	}
	if processAlive(state) {
		status, err := vmStatus(ctx, state)
		if err != nil {
			return State{}, providerError(cloudName, fmt.Errorf("VM process still exists: %w", err))
		}
		if state.Status == "running" {
			if status == "running" {
				return state.State, nil
			}
			if status == "paused" {
				if err := cloudAction(ctx, state, "vm.resume", nil); err != nil {
					return State{}, err
				}
				return state.State, nil
			}
		}
		if err := c.stop(ctx, &state); err != nil {
			return State{}, err
		}
	}
	if err := c.prepareStart(ctx, &state); err != nil {
		return State{}, err
	}
	config, err := c.vmConfig(state)
	if err != nil {
		return State{}, err
	}
	err = c.launch(ctx, &state, "starting", func() error {
		if err := cloudAction(ctx, state, "vm.create", config); err != nil {
			return err
		}
		return cloudAction(ctx, state, "vm.boot", nil)
	})
	if err != nil {
		return State{}, err
	}
	return state.State, nil
}

func (c *CloudHypervisor) stop(ctx context.Context, state *cloudState) error {
	if state.Status == "missing" {
		return nil
	}
	if processAlive(*state) {
		stopCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		err := cloudAction(stopCtx, *state, "vmm.shutdown", nil)
		ticker := time.NewTicker(10 * time.Millisecond)
		defer ticker.Stop()
		for processAlive(*state) {
			select {
			case <-stopCtx.Done():
				return providerError(cloudName, fmt.Errorf("VMM did not stop: %w", errors.Join(err, stopCtx.Err())))
			case <-ticker.C:
			}
		}
	}
	state.Status, state.PID, state.ProcessStart = "stopped", 0, ""
	return c.save(state)
}

func (c *CloudHypervisor) Stop(ctx context.Context, agentID string) (State, error) {
	defer c.lock(agentID)()
	state, err := c.load(agentID)
	if err != nil {
		return State{}, err
	}
	if err := c.recoverInterruptedRestore(ctx, &state); err != nil {
		return State{}, err
	}
	if err := c.stop(ctx, &state); err != nil {
		return State{}, err
	}
	return state.State, nil
}
