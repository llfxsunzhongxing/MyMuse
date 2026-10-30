package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/machine"
)

func main() {
	root := os.Getenv("DATA_DIR")
	if root == "" {
		root = ".data"
	}
	root, _ = filepath.Abs(root)
	provider := machine.NewFake(root)
	const total = 120
	const workers = 16
	jobs := make(chan int)
	var wg sync.WaitGroup
	var mu sync.Mutex
	failures := 0
	started := time.Now()
	for worker := 0; worker < workers; worker++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for index := range jobs {
				_, err := provider.Start(context.Background(), fmt.Sprintf("capacity-%03d", index))
				if err != nil {
					mu.Lock()
					failures++
					mu.Unlock()
				}
			}
		}()
	}
	for index := 0; index < total; index++ {
		jobs <- index
	}
	close(jobs)
	wg.Wait()
	report := map[string]any{
		"kind": "capacity", "provider": "fake", "realCloudHypervisor": false,
		"instances": total, "workers": workers, "failures": failures,
		"elapsedMs": float64(time.Since(started).Microseconds()) / 1000,
	}
	raw, _ := json.MarshalIndent(report, "", "  ")
	output := filepath.Join(root, "benchmarks")
	_ = os.MkdirAll(output, 0o700)
	_ = os.WriteFile(filepath.Join(output, "capacity.json"), raw, 0o600)
	fmt.Println(string(raw))
}
