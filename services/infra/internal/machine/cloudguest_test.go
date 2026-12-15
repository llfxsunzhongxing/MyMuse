package machine

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/guest"
)

func TestCloudWorkspaceRoutesToTheSelectedGuest(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Cloud Hypervisor sockets require Linux")
	}
	base, err := os.MkdirTemp("", "mm-work-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	provider := NewCloudHypervisor(base, "ch", "/assets/kernel", "/assets/disk", "", "512M", 1)
	for _, agent := range []string{"alpha", "beta"} {
		state, err := provider.load(agent)
		if err != nil {
			t.Fatal(err)
		}
		state.Status = "running"
		if err := provider.save(&state); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(state.Socket), 0700); err != nil {
			t.Fatal(err)
		}
		listener, err := net.Listen("unix", state.Socket+".vsock")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = listener.Close() })
		go func() {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
			reader := bufio.NewReader(conn)
			line, err := reader.ReadString('\n')
			if err != nil || line != "CONNECT 10700\n" {
				return
			}
			if _, err := io.WriteString(conn, "OK 6000\n"); err != nil {
				return
			}
			var req guest.Request
			if err := json.NewDecoder(reader).Decode(&req); err != nil || req.Operation != "file-read" || req.Path != "private.txt" {
				return
			}
			_ = json.NewEncoder(conn).Encode(guest.Reply{Path: req.Path, Text: agent})
		}()
	}
	for _, agent := range []string{"beta", "alpha"} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		reply, err := provider.Workspace(ctx, agent, guest.Request{Operation: "file-read", Path: "private.txt"})
		cancel()
		if err != nil || reply.Text != agent {
			t.Fatalf("selected agent %s, got %#v, error %v", agent, reply, err)
		}
	}
}
