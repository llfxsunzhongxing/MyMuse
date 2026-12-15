package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// Only call with the PID returned by the provider after starting a dedicated
// benchmark VM. A pidfd protects signaling and observation from PID reuse.
func crashVM(ctx context.Context, pid int, runRoot string) error {
	if pid <= 0 {
		return errors.New("benchmark VMM did not have a PID")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return err
	}
	owned := false
	for _, arg := range strings.Split(string(raw), "\x00") {
		socket, ok := strings.CutPrefix(arg, "path=")
		if ok && filepath.Dir(socket) == filepath.Join(runRoot, "ch-sockets") {
			owned = true
			break
		}
	}
	if !owned {
		return errors.New("refusing to signal a process outside this benchmark run")
	}
	if err := unix.PidfdSendSignal(fd, unix.SIGKILL, nil, 0); err != nil {
		return err
	}
	for {
		count, err := unix.Poll([]unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}, 10)
		if err != nil && !errors.Is(err, unix.EINTR) {
			return err
		}
		if count > 0 {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
	}
}
