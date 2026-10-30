package machine

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFakeLifecycleAndSnapshot(t *testing.T) {
	provider := NewFake(t.TempDir())
	ctx := context.Background()
	state, err := provider.State(ctx, "alpha")
	if err != nil || state.Status != "missing" {
		t.Fatalf("initial state = %#v, %v", state, err)
	}
	state, err = provider.Start(ctx, "alpha")
	if err != nil || state.Status != "running" {
		t.Fatalf("start state = %#v, %v", state, err)
	}
	snapshot, err := provider.Snapshot(ctx, "alpha")
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Memory == "" || snapshot.Disk == "" || snapshot.ProcessState == "" || snapshot.SHA256 == "" {
		t.Fatalf("snapshot is missing required state: %#v", snapshot)
	}
	state, err = provider.Restore(ctx, "alpha", snapshot.ID)
	if err != nil || state.Status != "running" {
		t.Fatalf("restore state = %#v, %v", state, err)
	}
	result, err := provider.Exec(ctx, "alpha", "touch /tmp/unsafe", time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if result.ExitCode != 0 || result.Output == "" {
		t.Fatalf("fake terminal result = %#v", result)
	}
	if _, err := os.Stat(filepath.Join(state.Workspace, "unsafe")); !os.IsNotExist(err) {
		t.Fatal("fake provider must never execute host commands")
	}
}

func TestCloudHypervisorRejectsUnsafeAgentID(t *testing.T) {
	provider := NewCloudHypervisor(t.TempDir(), "cloud-hypervisor", "", "", "", "1G", 2)
	if _, err := provider.State(context.Background(), "../escape"); err == nil {
		t.Fatal("expected unsafe agent id to be rejected")
	}
}
