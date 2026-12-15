package machine

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/guest"
)

func callGuest(ctx context.Context, socket string, request guest.Request) (guest.Reply, error) {
	reply, err := exchangeGuest(ctx, socket, request)
	if err != nil {
		return guest.Reply{}, providerError(cloudName, fmt.Errorf("guest vsock: %w", err))
	}
	if reply.Error != "" {
		return guest.Reply{}, providerError(cloudName, errors.New(reply.Error))
	}
	return reply, nil
}

func exchangeGuest(ctx context.Context, socket string, request guest.Request) (guest.Reply, error) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", socket)
	if err != nil {
		return guest.Reply{}, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			return guest.Reply{}, err
		}
	}
	if _, err := fmt.Fprintf(conn, "CONNECT %d\n", guest.Port); err != nil {
		return guest.Reply{}, err
	}
	reader := bufio.NewReaderSize(conn, 128)
	ack, err := reader.ReadSlice('\n')
	if err != nil {
		return guest.Reply{}, err
	}
	fields := strings.Fields(string(ack))
	if len(fields) != 2 || fields[0] != "OK" {
		return guest.Reply{}, errors.New("unexpected Cloud Hypervisor vsock handshake")
	}
	if _, err := strconv.ParseUint(fields[1], 10, 32); err != nil {
		return guest.Reply{}, errors.New("invalid Cloud Hypervisor vsock port")
	}
	if err := json.NewEncoder(conn).Encode(request); err != nil {
		return guest.Reply{}, err
	}
	var reply guest.Reply
	if err := json.NewDecoder(io.LimitReader(reader, guest.MaxReplyBytes)).Decode(&reply); err != nil {
		return guest.Reply{}, err
	}
	return reply, nil
}

// Ready distinguishes a running VMM from a guest that can accept work.
func (c *CloudHypervisor) Ready(ctx context.Context, agentID string) error {
	state, err := c.load(agentID)
	if err != nil {
		return err
	}
	if state.Status != "running" {
		return providerError(cloudName, errors.New("guest is not running"))
	}
	ctx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	reply, err := callGuest(ctx, state.Socket+".vsock", guest.Request{Operation: "ready"})
	if err != nil {
		return err
	}
	if !reply.Ready {
		return providerError(cloudName, errors.New("guest is not ready"))
	}
	return nil
}

func (c *CloudHypervisor) Exec(ctx context.Context, agentID, command string, timeout time.Duration) (ExecResult, error) {
	defer c.lock(agentID)()
	if len(strings.TrimSpace(command)) == 0 || len(command) > guest.MaxCommandBytes {
		return ExecResult{}, providerError(cloudName, errors.New("command is empty or exceeds 16 KiB"))
	}
	state, err := c.load(agentID)
	if err != nil {
		return ExecResult{}, err
	}
	if state.Status != "running" {
		return ExecResult{}, providerError(cloudName, errors.New("start the machine before executing a command"))
	}
	if timeout < time.Millisecond {
		return ExecResult{}, providerError(cloudName, errors.New("terminal timeout must be at least 1ms"))
	}
	timeout = min(timeout, guest.MaxTimeout)
	ctx, cancel := context.WithTimeout(ctx, timeout+2*time.Second)
	defer cancel()
	reply, err := callGuest(ctx, state.Socket+".vsock", guest.Request{
		Operation: "exec", Command: command, TimeoutMS: timeout.Milliseconds(),
	})
	if err != nil {
		return ExecResult{}, err
	}
	return ExecResult{
		Output: reply.Output, ExitCode: reply.ExitCode,
		TimedOut: reply.TimedOut, Truncated: reply.Truncated,
	}, nil
}

// Workspace addresses requests to the running VM's private guest socket.
func (c *CloudHypervisor) Workspace(ctx context.Context, agentID string, request guest.Request) (guest.Reply, error) {
	defer c.lock(agentID)()
	switch request.Operation {
	case "files-list", "file-read", "file-write", "browser-read":
	default:
		return guest.Reply{}, providerError(cloudName, errors.New("unsupported workspace operation"))
	}
	state, err := c.load(agentID)
	if err != nil {
		return guest.Reply{}, err
	}
	if state.Status != "running" {
		return guest.Reply{}, providerError(cloudName, errors.New("start the machine before opening the workspace"))
	}
	reply, err := exchangeGuest(ctx, state.Socket+".vsock", request)
	if err != nil {
		return guest.Reply{}, providerError(cloudName, fmt.Errorf("guest workspace transport: %w", err))
	}
	return reply, nil
}
