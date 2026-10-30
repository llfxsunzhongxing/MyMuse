package machine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

type Docker struct {
	image    string
	provider string
}

func NewDocker(image string) *Docker {
	return &Docker{image: image, provider: "docker"}
}

func (d *Docker) Name() string { return d.provider }

func (d *Docker) run(ctx context.Context, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "docker", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = err.Error()
		}
		return out, providerError("docker", errors.New(detail))
	}
	return out, nil
}

func (d *Docker) names(agentID string) (string, string) {
	return "mymuse-computer-" + agentID, "mymuse-workspace-" + agentID
}

func (d *Docker) State(ctx context.Context, agentID string) (State, error) {
	if err := CheckAgentID(agentID); err != nil {
		return State{}, err
	}
	container, workspace := d.names(agentID)
	out, err := d.run(ctx, "container", "inspect", "--format", "{{json .State}}", container)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "no such") {
			return State{AgentID: agentID, Provider: "docker", Status: "missing", Network: "disabled"}, nil
		}
		return State{}, err
	}
	var value struct {
		Running bool `json:"Running"`
		Pid     int  `json:"Pid"`
	}
	if err := json.Unmarshal(out, &value); err != nil {
		return State{}, providerError("docker", err)
	}
	status := "stopped"
	if value.Running {
		status = "running"
	}
	return State{
		AgentID: agentID, Provider: "docker", Status: status, Workspace: workspace,
		Browser: "host Playwright worker (development profile)", Network: "disabled",
		PID: value.Pid, UpdatedAt: time.Now().UTC(),
	}, nil
}

func (d *Docker) Start(ctx context.Context, agentID string) (State, error) {
	state, err := d.State(ctx, agentID)
	if err != nil {
		return State{}, err
	}
	container, workspace := d.names(agentID)
	if state.Status != "missing" {
		if state.Status != "running" {
			_, err = d.run(ctx, "container", "start", container)
		}
		if err != nil {
			return State{}, err
		}
		return d.State(ctx, agentID)
	}
	if _, err := d.run(ctx, "volume", "create",
		"--label", "mymuse.agent="+agentID,
		"--label", "mymuse.managed=true", workspace); err != nil {
		return State{}, err
	}
	_, err = d.run(ctx,
		"container", "create", "--pull", "never", "--name", container,
		"--label", "mymuse.agent="+agentID,
		"--label", "mymuse.managed=true",
		"--user", "1000:1000", "--workdir", "/workspace", "--read-only",
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--network", "none",
		"--ipc", "private", "--memory", "512m", "--memory-swap", "512m",
		"--cpus", "1", "--pids-limit", "128", "--restart", "no",
		"--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=67108864,mode=1777",
		"--mount", "type=volume,source="+workspace+",target=/workspace",
		"--env", "HOME=/workspace", "--env", "LANG=C.UTF-8",
		"--entrypoint", "/usr/bin/sleep", d.image, "infinity")
	if err != nil {
		return State{}, err
	}
	if _, err := d.run(ctx, "container", "start", container); err != nil {
		return State{}, err
	}
	return d.State(ctx, agentID)
}

func (d *Docker) Stop(ctx context.Context, agentID string) (State, error) {
	container, _ := d.names(agentID)
	if _, err := d.run(ctx, "container", "stop", "--time", "5", container); err != nil {
		return State{}, err
	}
	return d.State(ctx, agentID)
}

func (d *Docker) Snapshot(context.Context, string) (Snapshot, error) {
	return Snapshot{}, providerError("docker", errors.New("snapshot requires the Cloud Hypervisor provider"))
}

func (d *Docker) Restore(context.Context, string, string) (State, error) {
	return State{}, providerError("docker", errors.New("restore requires the Cloud Hypervisor provider"))
}

func (d *Docker) Exec(ctx context.Context, agentID, command string, timeout time.Duration) (ExecResult, error) {
	if len(command) == 0 || len(command) > 20000 {
		return ExecResult{}, providerError("docker", errors.New("command must contain 1 to 20000 bytes"))
	}
	container, _ := d.names(agentID)
	commandCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(commandCtx, "docker", "exec", "--workdir", "/workspace", container, "sh", "-lc", command)
	output := &limitedBuffer{max: 128 * 1024}
	cmd.Stdout = output
	cmd.Stderr = output
	err := cmd.Run()
	result := ExecResult{Output: output.String(), Truncated: len(output.data) >= output.max}
	if commandCtx.Err() == context.DeadlineExceeded {
		result.TimedOut = true
		result.ExitCode = 124
		return result, nil
	}
	if err != nil {
		var exitError *exec.ExitError
		if errors.As(err, &exitError) {
			result.ExitCode = exitError.ExitCode()
			return result, nil
		}
		return result, providerError("docker", fmt.Errorf("execute command: %w", err))
	}
	return result, nil
}
