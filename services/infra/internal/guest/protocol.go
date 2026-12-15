package guest

import "time"

const (
	Port            = 10700
	MaxCommandBytes = 16 << 10
	MaxOutputBytes  = 64 << 10
	MaxTextBytes    = 64 << 10
	MaxRequestBytes = 6*MaxTextBytes + 4<<10
	MaxReplyBytes   = 6*MaxOutputBytes + 4<<10
	MaxTimeout      = 25 * time.Second
)

type Request struct {
	Operation string `json:"operation"`
	Command   string `json:"command,omitempty"`
	TimeoutMS int64  `json:"timeoutMs,omitempty"`
	Path      string `json:"path,omitempty"`
	Text      string `json:"text,omitempty"`
	URL       string `json:"url,omitempty"`
}

type Reply struct {
	Ready     bool   `json:"ready,omitempty"`
	Output    string `json:"output,omitempty"`
	ExitCode  int    `json:"exitCode"`
	TimedOut  bool   `json:"timedOut,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	Error     string `json:"error,omitempty"`
	Status    int    `json:"status,omitempty"`
	Path      string `json:"path,omitempty"`
	Text      string `json:"text,omitempty"`
	Size      int64  `json:"size,omitempty"`
	URL       string `json:"url,omitempty"`
	Title     string `json:"title,omitempty"`
	Files     []File `json:"files,omitempty"`
}

type File struct {
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	Directory bool   `json:"directory"`
}
