package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/guest"
	"golang.org/x/sys/unix"
)

func main() {
	if os.Geteuid() == 0 {
		log.Fatal("run the guest agent as an unprivileged VM user")
	}
	root, err := openWorkspace()
	if err != nil {
		log.Fatal("open private guest workspace: ", err)
	}
	defer root.Close()
	profile, err := filepath.Abs("chromium-profile")
	if err != nil {
		log.Fatal(err)
	}
	binary := os.Getenv("MYMUSE_CHROMIUM_BIN")
	if binary == "" {
		binary = "/usr/bin/chromium"
	}
	browser := newGuestBrowser(binary, profile)
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		log.Fatal(err)
	}
	defer unix.Close(fd)
	if err := unix.Bind(fd, &unix.SockaddrVM{CID: unix.VMADDR_CID_ANY, Port: guest.Port}); err != nil {
		log.Fatal(err)
	}
	if err := unix.Listen(fd, 8); err != nil {
		log.Fatal(err)
	}
	active := make(chan struct{}, 8)
	for {
		conn, addr, err := unix.Accept4(fd, unix.SOCK_CLOEXEC)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			log.Fatal(err)
		}
		peer, ok := addr.(*unix.SockaddrVM)
		if !ok || peer.CID != unix.VMADDR_CID_HOST {
			_ = unix.Close(conn)
			continue
		}
		select {
		case active <- struct{}{}:
			go func() {
				defer func() { <-active }()
				handle(conn, root, browser)
			}()
		default:
			_ = unix.Close(conn)
		}
	}
}

func handle(fd int, root *os.Root, browser *guestBrowser) {
	file := os.NewFile(uintptr(fd), "guest-vsock")
	defer file.Close()
	// The guest-side socket is blocking. Bound waiting even if the caller disconnects mid-request.
	stopped := make(chan struct{})
	timer := time.AfterFunc(guest.MaxTimeout+5*time.Second, func() {
		_ = unix.Shutdown(fd, unix.SHUT_RDWR)
		close(stopped)
	})
	defer func() {
		if !timer.Stop() {
			<-stopped
		}
	}()
	var req guest.Request
	decoder := json.NewDecoder(io.LimitReader(file, guest.MaxRequestBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		return
	}
	var reply guest.Reply
	switch req.Operation {
	case "ready":
		reply.Ready = true
	case "exec":
		reply = execute(req)
	case "files-list":
		var err error
		reply, err = listFiles(root, req.Path)
		if err != nil {
			reply = workspaceError(err)
		}
	case "file-read":
		text, err := readText(root, req.Path)
		if err != nil {
			reply = workspaceError(err)
		} else {
			reply = guest.Reply{Path: req.Path, Text: text}
		}
	case "file-write":
		if err := writeText(root, req.Path, req.Text); err != nil {
			reply = workspaceError(err)
		} else {
			reply = guest.Reply{Path: req.Path, Size: int64(len(req.Text))}
		}
	case "browser-read":
		ctx, cancel := context.WithTimeout(context.Background(), 22*time.Second)
		reply = browser.read(ctx, root, req.URL)
		cancel()
	default:
		reply = guest.Reply{Status: 400, Error: "unsupported guest operation"}
	}
	_ = json.NewEncoder(file).Encode(reply)
}

type outputBuffer struct {
	data      []byte
	truncated bool
}

func (b *outputBuffer) Write(data []byte) (int, error) {
	original := len(data)
	if remaining := guest.MaxOutputBytes - len(b.data); remaining < len(data) {
		data = data[:remaining]
		b.truncated = true
	}
	b.data = append(b.data, data...)
	return original, nil
}

func execute(req guest.Request) guest.Reply {
	if req.TimeoutMS <= 0 || req.TimeoutMS > guest.MaxTimeout.Milliseconds() ||
		len(strings.TrimSpace(req.Command)) == 0 || len(req.Command) > guest.MaxCommandBytes {
		return guest.Reply{Error: "invalid guest command or timeout"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(req.TimeoutMS)*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", req.Command)
	cmd.Dir = "workspace"
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		err := unix.Kill(-cmd.Process.Pid, unix.SIGKILL)
		if errors.Is(err, unix.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	cmd.WaitDelay = 500 * time.Millisecond
	var output outputBuffer
	cmd.Stdout = &output
	cmd.Stderr = &output
	err := cmd.Run()
	if errors.Is(err, exec.ErrWaitDelay) && cmd.Process != nil {
		_ = unix.Kill(-cmd.Process.Pid, unix.SIGKILL)
	}
	reply := guest.Reply{Output: string(output.data), Truncated: output.truncated}
	var exit *exec.ExitError
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		reply.ExitCode = 124
		reply.TimedOut = true
	case errors.As(err, &exit):
		reply.ExitCode = exit.ExitCode()
	case err != nil:
		reply.Error = "unable to complete the guest command"
	}
	return reply
}
