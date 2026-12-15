package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/machine"
)

type cloudProvider interface {
	machine.Provider
	Ready(context.Context, string) error
}

type sample struct {
	AgentID   string  `json:"agentId"`
	Stage     string  `json:"stage"`
	ElapsedMS float64 `json:"elapsedMs"`
	Error     string  `json:"error,omitempty"`
}

type report struct {
	Kind                string   `json:"kind"`
	Provider            string   `json:"provider"`
	RealCloudHypervisor bool     `json:"realCloudHypervisor"`
	StartedAt           string   `json:"startedAt"`
	Host                string   `json:"host"`
	OS                  string   `json:"os"`
	Architecture        string   `json:"architecture"`
	LogicalCPUs         int      `json:"logicalCPUs"`
	HostMemory          string   `json:"hostMemory,omitempty"`
	HypervisorVersion   string   `json:"hypervisorVersion,omitempty"`
	DiskFilesystem      string   `json:"diskFilesystem,omitempty"`
	RunDirectory        string   `json:"runDirectory"`
	Fault               string   `json:"fault,omitempty"`
	GuestMemory         string   `json:"guestMemory,omitempty"`
	GuestVCPUs          int      `json:"guestVCPUs,omitempty"`
	Instances           int      `json:"instances"`
	Workers             int      `json:"workers"`
	ReadyAtSoakEnd      int      `json:"readyAtSoakEnd"`
	SoakSeconds         float64  `json:"soakSeconds"`
	Failures            int      `json:"failures"`
	RecoveryP95MS       *float64 `json:"recoveryP95Ms,omitempty"`
	MeetsTarget         bool     `json:"meetsTarget"`
	ElapsedMS           float64  `json:"elapsedMs"`
	Samples             []sample `json:"samples"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	mode := flag.String("mode", "capacity", "capacity or restore")
	instances := flag.Int("instances", 120, "number of instances in a capacity run")
	workers := flag.Int("workers", 16, "concurrent startups and probes")
	samples := flag.Int("samples", 20, "number of restore repetitions")
	fault := flag.String("fault", "graceful-stop", "graceful-stop or abrupt-vmm-exit")
	soak := flag.Duration("soak", 30*time.Second, "minimum time between startup and capacity proof")
	timeout := flag.Duration("timeout", time.Minute, "timeout per instance or restore")
	flag.Parse()
	if *instances < 1 || *workers < 1 || *samples < 1 || *soak < 0 || *timeout <= 0 {
		return errors.New("instance count, worker count, sample count and timeout must be positive")
	}
	if *mode != "capacity" && *mode != "restore" {
		return errors.New("mode must be capacity or restore")
	}
	if *fault != "graceful-stop" && *fault != "abrupt-vmm-exit" {
		return errors.New("fault must be graceful-stop or abrupt-vmm-exit")
	}

	root, err := filepath.Abs(env("DATA_DIR", ".data"))
	if err != nil {
		return err
	}
	name := env("MACHINE_PROVIDER", "fake")
	if name != "fake" && name != "cloud-hypervisor" {
		return fmt.Errorf("unsupported provider %q", name)
	}
	if *mode == "restore" && name != "cloud-hypervisor" {
		return errors.New("restore benchmark requires MACHINE_PROVIDER=cloud-hypervisor")
	}
	if name == "cloud-hypervisor" && os.Getenv("MYMUSE_CH_TAP") != "" {
		return errors.New("leave MYMUSE_CH_TAP empty for this isolated benchmark")
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	runRoot, err := os.MkdirTemp(root, "bench-")
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	started := time.Now()
	host, _ := os.Hostname()
	result := report{
		Kind: *mode, Provider: name,
		StartedAt: started.UTC().Format(time.RFC3339), Host: host, OS: runtime.GOOS,
		Architecture: runtime.GOARCH, LogicalCPUs: runtime.NumCPU(),
		RunDirectory: runRoot, Instances: *instances, Workers: *workers, SoakSeconds: soak.Seconds(),
	}
	var provider machine.Provider = machine.NewFake(runRoot)
	if name == "cloud-hypervisor" {
		binary := env("CLOUD_HYPERVISOR_BIN", "cloud-hypervisor")
		result.GuestMemory = env("MYMUSE_CH_MEMORY", "1G")
		result.GuestVCPUs, err = strconv.Atoi(env("MYMUSE_CH_VCPUS", "2"))
		if err != nil || result.GuestVCPUs <= 0 {
			return errors.New("MYMUSE_CH_VCPUS must be a positive integer")
		}
		if raw, err := exec.CommandContext(ctx, binary, "--version").Output(); err == nil {
			result.HypervisorVersion = strings.TrimSpace(string(raw))
		}
		if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
			result.HostMemory, _, _ = strings.Cut(string(raw), "\n")
		}
		if raw, err := exec.CommandContext(ctx, "df", "-T", "-B1", runRoot).Output(); err == nil {
			result.DiskFilesystem = strings.TrimSpace(string(raw))
		}
		provider = machine.NewCloudHypervisor(runRoot, binary, os.Getenv("MYMUSE_GUEST_KERNEL"),
			os.Getenv("MYMUSE_GUEST_DISK"), "", result.GuestMemory, result.GuestVCPUs)
	}
	if *mode == "capacity" {
		if name == "fake" {
			result.SoakSeconds = 0
			*soak = 0
		}
		runCapacity(ctx, provider, *instances, *workers, *soak, *timeout, &result)
		result.MeetsTarget = result.RealCloudHypervisor && result.ReadyAtSoakEnd >= 120
	} else {
		result.Instances, result.Workers, result.SoakSeconds, result.Fault = 1, 1, 0, *fault
		runRestore(ctx, provider.(cloudProvider), *samples, *fault, *timeout, &result)
		if result.RecoveryP95MS != nil {
			result.MeetsTarget = *samples >= 20 && *result.RecoveryP95MS < 400
		}
	}
	for _, observation := range result.Samples {
		if observation.Error != "" {
			result.Failures++
		}
	}
	result.MeetsTarget = result.MeetsTarget && result.Failures == 0
	result.ElapsedMS = milliseconds(time.Since(started))
	raw, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		return err
	}
	output := filepath.Join(root, "benchmarks")
	if err := os.MkdirAll(output, 0o700); err != nil {
		return err
	}
	filename := "capacity.json"
	if name == "cloud-hypervisor" {
		filename = *mode + "-cloud-hypervisor-" + filepath.Base(runRoot) + ".json"
	}
	path := filepath.Join(output, filename)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return err
	}
	fmt.Println(string(raw))
	if result.Failures > 0 {
		return fmt.Errorf("%d failed operations; see %s", result.Failures, path)
	}
	return nil
}

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func milliseconds(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

func measure(id, stage string, work func() error) sample {
	started := time.Now()
	err := work()
	entry := sample{AgentID: id, Stage: stage, ElapsedMS: milliseconds(time.Since(started))}
	if err != nil {
		entry.Error = err.Error()
	}
	return entry
}

func parallel(instances, workers int, run func(int) sample) []sample {
	results := make([]sample, instances)
	jobs := make(chan int)
	var group sync.WaitGroup
	for i := 0; i < min(workers, instances); i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			for index := range jobs {
				results[index] = run(index)
			}
		}()
	}
	for index := range results {
		jobs <- index
	}
	close(jobs)
	group.Wait()
	return results
}

func probeReady(ctx context.Context, provider cloudProvider, id string) error {
	ticker := time.NewTicker(15 * time.Millisecond)
	defer ticker.Stop()
	for {
		err := provider.Ready(ctx, id)
		if err == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return errors.Join(err, ctx.Err())
		case <-ticker.C:
		}
	}
}

func runCapacity(ctx context.Context, provider machine.Provider, count, workers int, soak, timeout time.Duration, result *report) {
	idFor := func(index int) string { return fmt.Sprintf("capacity-%03d", index) }
	cloud, real := provider.(cloudProvider)
	boot := parallel(count, workers, func(index int) sample {
		id := idFor(index)
		return measure(id, "start-and-ready", func() error {
			ctx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			if err := ctx.Err(); err != nil {
				return err
			}
			state, err := provider.Start(ctx, id)
			if err != nil {
				return err
			}
			if state.Status != "running" {
				return fmt.Errorf("expected running, got %s", state.Status)
			}
			if real {
				return probeReady(ctx, cloud, id)
			}
			return nil
		})
	})
	result.Samples = append(result.Samples, boot...)
	if real {
		for _, observation := range boot {
			if observation.Error == "" {
				result.RealCloudHypervisor = true
				break
			}
		}
	}
	timer := time.NewTimer(soak)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
	}
	probes := parallel(count, workers, func(index int) sample {
		id := idFor(index)
		return measure(id, "soak-end-probe", func() error {
			if boot[index].Error != "" {
				return errors.New("instance did not start")
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			ctx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			if real {
				return cloud.Ready(ctx, id)
			}
			state, err := provider.State(ctx, id)
			if err != nil {
				return err
			}
			if state.Status != "running" {
				return fmt.Errorf("expected running, got %s", state.Status)
			}
			return nil
		})
	})
	for _, observation := range probes {
		if observation.Error == "" {
			result.ReadyAtSoakEnd++
		}
	}
	result.Samples = append(result.Samples, probes...)
	result.Samples = append(result.Samples, parallel(count, workers, func(index int) sample {
		id := idFor(index)
		return measure(id, "cleanup", func() error {
			ctx, cancel := context.WithTimeout(context.Background(), timeout)
			defer cancel()
			_, err := provider.Stop(ctx, id)
			return err
		})
	})...)
}

func guestCommand(ctx context.Context, provider cloudProvider, id, command string) (string, error) {
	reply, err := provider.Exec(ctx, id, command, 5*time.Second)
	if err != nil {
		return "", err
	}
	if reply.ExitCode != 0 || reply.Truncated || reply.TimedOut {
		return "", fmt.Errorf("guest command exited %d: %s", reply.ExitCode, reply.Output)
	}
	return strings.TrimSpace(reply.Output), nil
}

func runRestore(ctx context.Context, cloud cloudProvider, repetitions int, fault string, timeout time.Duration, result *report) {
	const id = "restore-proof"
	const marker = "umask 077; printf 'disk-before\n' > $HOME/.mymuse-restore-proof; printf 'ram-before\n' > /dev/shm/mymuse-restore-proof; sync"
	const assert = "cat $HOME/.mymuse-restore-proof /dev/shm/mymuse-restore-proof /proc/sys/kernel/random/boot_id; awk '/^PPid:/{print $2}' /proc/$$/status"
	const mutate = "printf 'disk-after\n' > $HOME/.mymuse-restore-proof; printf 'ram-after\n' > /dev/shm/mymuse-restore-proof; sync"
	var vm machine.State
	var checkpoint machine.Snapshot
	var expected string
	setup := measure(id, "checkpoint", func() error {
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		var err error
		vm, err = cloud.Start(ctx, id)
		if err != nil {
			return err
		}
		if err := probeReady(ctx, cloud, id); err != nil {
			return err
		}
		if _, err := guestCommand(ctx, cloud, id, marker); err != nil {
			return err
		}
		result.RealCloudHypervisor = true
		expected, err = guestCommand(ctx, cloud, id, assert)
		if err != nil {
			return err
		}
		if !strings.HasPrefix(expected, "disk-before\nram-before\n") || len(strings.Split(expected, "\n")) != 4 {
			return errors.New("guest disk, RAM, boot ID or parent process markers are missing")
		}
		checkpoint, err = cloud.Snapshot(ctx, id)
		return err
	})
	result.Samples = append(result.Samples, setup)
	var recovery []float64
	for i := 0; setup.Error == "" && i < repetitions; i++ {
		mutated := measure(id, "mutate-checkpoint-markers", func() error {
			ctx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			_, err := guestCommand(ctx, cloud, id, mutate)
			return err
		})
		result.Samples = append(result.Samples, mutated)
		if mutated.Error != "" {
			break
		}
		entry := measure(id, "fault-to-verified-ready", func() error {
			ctx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			switch fault {
			case "graceful-stop":
				if _, err := cloud.Stop(ctx, id); err != nil {
					return err
				}
			case "abrupt-vmm-exit":
				if err := crashVM(ctx, vm.PID, result.RunDirectory); err != nil {
					return err
				}
			}
			var err error
			vm, err = cloud.Restore(ctx, id, checkpoint.ID)
			if err != nil {
				return err
			}
			if err := probeReady(ctx, cloud, id); err != nil {
				return err
			}
			actual, err := guestCommand(ctx, cloud, id, assert)
			if err != nil {
				return err
			}
			if actual != expected {
				return errors.New("restored guest disk, RAM, boot ID or process differs from checkpoint")
			}
			return nil
		})
		result.Samples = append(result.Samples, entry)
		if entry.Error != "" {
			break
		}
		recovery = append(recovery, entry.ElapsedMS)
	}
	if len(recovery) == repetitions {
		sort.Float64s(recovery)
		value := recovery[((95*len(recovery)+99)/100)-1]
		result.RecoveryP95MS = &value
	}
	result.Samples = append(result.Samples, measure(id, "cleanup", func() error {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		_, err := cloud.Stop(ctx, id)
		return err
	}))
}
