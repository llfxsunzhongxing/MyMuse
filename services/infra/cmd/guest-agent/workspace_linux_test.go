package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/guest"
)

func TestWorkspaceKeepsFilesInSelectedRoot(t *testing.T) {
	base := t.TempDir()
	if err := os.WriteFile(filepath.Join(base, "outside.txt"), []byte("other workspace"), 0600); err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(base, "alpha")
	if err := os.MkdirAll(filepath.Join(workspace, "docs"), 0700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := writeText(root, "docs/notes.txt", "你好"); err != nil {
		t.Fatal(err)
	}
	if text, err := readText(root, "docs/notes.txt"); err != nil || text != "你好" {
		t.Fatalf("read text = %q, error = %v", text, err)
	}
	if err := writeText(root, "docs/notes.txt", ""); err != nil {
		t.Fatal(err)
	}
	list, err := listFiles(root, "docs")
	if err != nil || len(list.Files) != 1 || list.Files[0] != (guest.File{Path: "docs/notes.txt"}) {
		t.Fatalf("unexpected file list: %#v, error = %v", list, err)
	}
	if err := writeText(root, "too-big.txt", strings.Repeat("x", guest.MaxTextBytes+1)); !errors.Is(err, errTooLarge) {
		t.Fatalf("expected bounded write, got %v", err)
	}
	if err := os.Symlink("../outside.txt", filepath.Join(workspace, "link.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := readText(root, "link.txt"); err == nil {
		t.Fatal("read followed a symlink")
	}
	if err := os.Symlink("..", filepath.Join(workspace, "outside")); err != nil {
		t.Fatal(err)
	}
	if err := writeText(root, "outside/outside.txt", "unsafe"); err == nil {
		t.Fatal("write followed an external directory")
	}
	if _, err := readText(root, "../outside.txt"); !errors.Is(err, errInvalidPath) {
		t.Fatalf("expected path rejection, got %v", err)
	}
	if _, err := readText(root, "absent.txt"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("expected not found, got %v", err)
	}
}

func TestChromiumRendersWorkspaceAndKeepsBrowserProcess(t *testing.T) {
	binary := os.Getenv("MYMUSE_GUEST_TEST_CHROMIUM")
	if binary == "" {
		t.Skip("set MYMUSE_GUEST_TEST_CHROMIUM to the guest-compatible Chromium executable")
	}
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	profile := t.TempDir()
	browser := newGuestBrowser(binary, profile)
	defer browser.reset()
	devtools, err := openChromium(binary, profile)
	if err != nil {
		t.Fatal(err)
	}
	browser.cdp = devtools
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	_, err = devtools.render(ctx, "<title>probe</title><p>probe</p>")
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	pid := 0
	for i := range 2 {
		marker := fmt.Sprintf("rendered %d", i)
		html := "<title>isolated</title><main></main><script>document.querySelector('main').textContent=" +
			fmt.Sprintf("%q", marker) + "</script>"
		if err := writeText(root, "index.html", html); err != nil {
			t.Fatal(err)
		}
		if i > 0 {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			current := browser.read(ctx, root, "")
			cancel()
			if current.Error != "" || current.Text != "rendered 0" {
				t.Fatalf("current page changed without navigation: %#v", current)
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		reply := browser.read(ctx, root, "workspace:/index.html")
		cancel()
		if reply.Error != "" || reply.Title != "isolated" || reply.Text != marker {
			t.Fatalf("Chromium read %#v", reply)
		}
		if pid == 0 {
			pid = browser.cdp.cmd.Process.Pid
		}
		if browser.cdp.cmd.Process.Pid != pid {
			t.Fatal("second read replaced the guest browser process")
		}
	}
	if _, err := os.Stat(filepath.Join(profile, "Default")); err != nil {
		t.Fatalf("browser profile was not written: %v", err)
	}
	if reply := browser.read(context.Background(), root, "https://example.com/"); reply.Status != 400 {
		t.Fatalf("unexpected result for an unapproved network URL: %#v", reply)
	}
}
