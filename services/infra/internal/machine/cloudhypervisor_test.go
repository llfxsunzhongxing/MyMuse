package machine

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/guest"
)

func TestCloudMemoryConfig(t *testing.T) {
	for _, tc := range []struct {
		size string
		want uint64
	}{
		{"1G", 1 << 30}, {"512MB", 512 << 20}, {"1048576", 1048576},
		{"0", 0}, {"1GBB", 0}, {"18446744073709551615G", 0}, {"NaN", 0},
	} {
		got, err := memoryBytes(tc.size)
		if got != tc.want || (err != nil) != (tc.want == 0) {
			t.Errorf("memoryBytes(%q) = (%d, %v), want %d", tc.size, got, err, tc.want)
		}
	}
	root := t.TempDir()
	provider := NewCloudHypervisor(root, "ch", "/assets/kernel", "/assets/disk", "", "512M", 2)
	state, err := provider.load("agent-a")
	if err != nil {
		t.Fatal(err)
	}
	config, err := provider.vmConfig(state)
	if err != nil {
		t.Fatal(err)
	}
	if config["memory"].(map[string]any)["size"] != uint64(512<<20) ||
		config["serial"].(map[string]any)["mode"] != "File" ||
		config["vsock"].(map[string]any)["socket"] != state.Socket+".vsock" {
		t.Fatalf("unexpected Cloud Hypervisor configuration: %#v", config)
	}
	if disk := config["disks"].([]map[string]any)[0]; disk["backing_files"] != true {
		t.Fatal("qcow2 instance overlays require explicit backing-file access")
	}
	if _, enabled := config["net"]; enabled {
		t.Fatal("default VM should have no direct network device")
	}
	provider.tap = "m-{id}"
	other, err := provider.load("agent-b")
	if err != nil {
		t.Fatal(err)
	}
	first, tag, err := provider.tapFor(state.AgentID)
	if err != nil {
		t.Fatal(err)
	}
	second, otherTag, err := provider.tapFor(other.AgentID)
	if err != nil || first == second || tag == otherTag {
		t.Fatalf("agents share a TAP: %q %q (%v)", first, second, err)
	}
	provider.tap = "shared0"
	if _, _, err := provider.tapFor(state.AgentID); err == nil {
		t.Fatal("shared TAP must be rejected")
	}
}

func TestCloudSnapshotValidatesConfigAndFiles(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	provider := NewCloudHypervisor(root, "ch", "/assets/kernel", "/assets/disk", "", "512M", 2)
	state, err := provider.load("agent-a")
	if err != nil {
		t.Fatal(err)
	}
	config, err := provider.vmConfig(state)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	for _, name := range cloudSnapshotFiles {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := writeJSON(filepath.Join(dir, cloudSnapshotConfig), config); err != nil {
		t.Fatal(err)
	}
	hash, err := cloudSnapshotHash(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	manifest := Snapshot{
		ID: "checkpoint-1", AgentID: state.AgentID, Provider: cloudName, Memory: cloudSnapshotMemory,
		Disk: cloudSnapshotDisk, ProcessState: cloudSnapshotState, MemoryMode: cloudMemoryMode, SHA256: hash,
	}
	if err := writeJSON(filepath.Join(dir, "manifest.json"), manifest); err != nil {
		t.Fatal(err)
	}
	if err := provider.verifySnapshot(ctx, dir, manifest.ID, state); err != nil {
		t.Fatalf("valid snapshot failed verification: %v", err)
	}
	other, err := provider.load("agent-b")
	if err != nil {
		t.Fatal(err)
	}
	if err := provider.verifySnapshot(ctx, dir, manifest.ID, other); err == nil {
		t.Fatal("accepted another agent's checkpoint")
	}
	disk := config["disks"].([]map[string]any)[0]
	disk["path"] = provider.diskPath(other.AgentID)
	if err := writeJSON(filepath.Join(dir, cloudSnapshotConfig), config); err != nil {
		t.Fatal(err)
	}
	if err := provider.verifySnapshot(ctx, dir, manifest.ID, state); err == nil {
		t.Fatal("changed config was not detected")
	}
	manifest.SHA256, err = cloudSnapshotHash(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeJSON(filepath.Join(dir, "manifest.json"), manifest); err != nil {
		t.Fatal(err)
	}
	if err := provider.verifySnapshot(ctx, dir, manifest.ID, state); err == nil {
		t.Fatal("accepted a disk config outside this agent")
	}
}

func listenTestSocket(t *testing.T) (net.Listener, string) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("Cloud Hypervisor sockets require Linux")
	}
	dir, err := os.MkdirTemp("", "mymuse-socket-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "socket")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	return listener, socket
}

func TestCloudVMInfoUsesGET(t *testing.T) {
	listener, socket := listenTestSocket(t)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/v1/vm.info" {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		_, _ = io.WriteString(w, "{\"state\":\"Paused\"}")
	})}
	t.Cleanup(func() { _ = server.Close() })
	go func() { _ = server.Serve(listener) }()
	status, err := vmStatus(context.Background(), cloudState{Socket: socket})
	if err != nil || status != "paused" {
		t.Fatalf("vmStatus = %q, %v", status, err)
	}
}

func TestCloudGuestHandshakeAndExecution(t *testing.T) {
	listener, socket := listenTestSocket(t)
	served := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			served <- err
			return
		}
		defer conn.Close()
		reader := bufio.NewReader(conn)
		line, err := reader.ReadString('\n')
		if err == nil && line != "CONNECT 10700\n" {
			err = io.ErrUnexpectedEOF
		}
		if err == nil {
			_, err = io.WriteString(conn, "OK 6000\n")
		}
		var request guest.Request
		if err == nil {
			err = json.NewDecoder(reader).Decode(&request)
		}
		if err == nil && (request.Operation != "exec" || request.Command != "printf hello" || request.TimeoutMS != 1000) {
			err = io.ErrUnexpectedEOF
		}
		if err == nil {
			err = json.NewEncoder(conn).Encode(guest.Reply{Output: "hello"})
		}
		served <- err
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	reply, err := exchangeGuest(ctx, socket, guest.Request{Operation: "exec", Command: "printf hello", TimeoutMS: 1000})
	if err != nil || reply.Output != "hello" {
		t.Fatalf("exchangeGuest = %+v, %v", reply, err)
	}
	if err := <-served; err != nil {
		t.Fatal(err)
	}
}
