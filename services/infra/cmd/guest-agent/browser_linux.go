package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/mymuse/personal-agent/services/infra/internal/guest"
	"golang.org/x/sys/unix"
)

const maxCDPMessage = 1 << 20
const offlineCSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'">`

// Each guest service owns one browser process and one persistent profile on
// that guest's state disk. DevTools is connected through inherited file descriptors.
type guestBrowser struct {
	binary  string
	profile string
	slot    chan struct{}
	cdp     *cdpPipe
	address string
}

func newGuestBrowser(binary, profile string) *guestBrowser {
	return &guestBrowser{binary: binary, profile: profile, slot: make(chan struct{}, 1)}
}

func browserFile(raw string) (string, bool) {
	if len(raw) > 512 {
		return "", false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "workspace" || parsed.Opaque != "" ||
		parsed.Host != "" || parsed.User != nil || parsed.Fragment != "" ||
		parsed.RawQuery != "" || parsed.ForceQuery || !strings.HasPrefix(parsed.Path, "/") {
		return "", false
	}
	name := strings.TrimPrefix(parsed.Path, "/")
	lower := strings.ToLower(name)
	return name, workspacePath(name) && (strings.HasSuffix(lower, ".html") || strings.HasSuffix(lower, ".htm"))
}

func (b *guestBrowser) read(ctx context.Context, root *os.Root, raw string) guest.Reply {
	var html string
	if raw != "" {
		name, ok := browserFile(raw)
		if !ok {
			return guest.Reply{Status: 400, Error: "use a guest HTML address such as workspace:/index.html"}
		}
		var err error
		html, err = readText(root, name)
		if err != nil {
			return workspaceError(err)
		}
	}
	select {
	case b.slot <- struct{}{}:
		defer func() { <-b.slot }()
	case <-ctx.Done():
		return guest.Reply{Status: 503, Error: "guest browser is busy"}
	}
	if b.cdp != nil {
		select {
		case <-b.cdp.done:
			b.reset()
		default:
		}
	}
	if raw == "" {
		if b.cdp == nil || b.address == "" {
			return guest.Reply{Status: 404, Error: "the guest browser has no open page"}
		}
		result, err := b.cdp.inspect(ctx, b.cdp.session)
		if err != nil {
			b.reset()
			return guest.Reply{Status: 503, Error: "guest Chromium did not finish rendering"}
		}
		return browserReply(b.address, result)
	}
	if b.cdp == nil {
		var err error
		b.cdp, err = openChromium(b.binary, b.profile)
		if err != nil {
			return guest.Reply{Status: 503, Error: "guest Chromium could not be started"}
		}
	}
	snapshot, err := b.cdp.render(ctx, html)
	if err != nil {
		b.reset()
		return guest.Reply{Status: 503, Error: "guest Chromium did not finish rendering"}
	}
	b.address = raw
	return browserReply(raw, snapshot)
}

func browserReply(address string, snapshot renderedPage) guest.Reply {
	return guest.Reply{URL: address, Title: snapshot.Title, Text: snapshot.Text, Truncated: snapshot.Truncated}
}

func (b *guestBrowser) reset() {
	if b.cdp == nil {
		return
	}
	b.cdp.close()
	b.cdp = nil
	b.address = ""
}

type cdpPipe struct {
	cmd     *exec.Cmd
	input   *os.File
	output  *os.File
	reader  *bufio.Reader
	done    chan struct{}
	nextID  int64
	target  string
	session string
}

func openChromium(binary, profile string) (*cdpPipe, error) {
	fromGo, toChrome, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer fromGo.Close()
	fromChrome, toGo, err := os.Pipe()
	if err != nil {
		_ = toChrome.Close()
		return nil, err
	}
	defer toGo.Close()
	cmd := exec.Command(binary,
		"--headless=new",
		"--remote-debugging-pipe",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-networking",
		"--disable-component-update",
		"--disable-default-apps",
		"--disable-extensions",
		"--disable-gpu",
		"--disable-dev-shm-usage",
		"--disk-cache-size=16777216",
		"--proxy-server=http://127.0.0.1:9",
		"--proxy-bypass-list=<-loopback>",
		"--user-data-dir="+profile,
		"about:blank",
	)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.ExtraFiles = []*os.File{fromGo, toGo}
	if err := cmd.Start(); err != nil {
		_ = toChrome.Close()
		_ = fromChrome.Close()
		return nil, err
	}
	devtools := &cdpPipe{
		cmd: cmd, input: toChrome, output: fromChrome,
		reader: bufio.NewReaderSize(fromChrome, 64<<10),
		done:   make(chan struct{}),
	}
	go func() {
		_ = cmd.Wait()
		close(devtools.done)
	}()
	return devtools, nil
}

func (p *cdpPipe) close() {
	_ = p.input.Close()
	_ = p.output.Close()
	select {
	case <-p.done:
		return
	default:
		_ = unix.Kill(-p.cmd.Process.Pid, unix.SIGKILL)
	}
}

type cdpError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *cdpError) Error() string { return fmt.Sprintf("Chromium (%d): %s", e.Code, e.Message) }

func (p *cdpPipe) frame() ([]byte, error) {
	var data bytes.Buffer
	for {
		part, err := p.reader.ReadSlice(0)
		if data.Len()+len(part) > maxCDPMessage {
			return nil, errors.New("oversized Chromium response")
		}
		_, _ = data.Write(part)
		if err == nil {
			return data.Bytes()[:data.Len()-1], nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, err
		}
	}
}

func (p *cdpPipe) call(ctx context.Context, session, method string, params any, out any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.nextID++
	payload, err := json.Marshal(struct {
		ID      int64  `json:"id"`
		Method  string `json:"method"`
		Session string `json:"sessionId,omitempty"`
		Params  any    `json:"params,omitempty"`
	}{p.nextID, method, session, params})
	if err != nil {
		return err
	}
	closed := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		p.close()
		close(closed)
	})
	defer func() {
		if !stop() {
			<-closed
		}
	}()
	if _, err := p.input.Write(append(payload, 0)); err != nil {
		return err
	}
	for {
		data, err := p.frame()
		if err != nil {
			return err
		}
		var response struct {
			ID     int64           `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *cdpError       `json:"error"`
		}
		if err := json.Unmarshal(data, &response); err != nil {
			return err
		}
		if response.ID != p.nextID {
			continue
		}
		if response.Error != nil {
			return fmt.Errorf("Chromium rejected %s: %w", method, response.Error)
		}
		if out == nil {
			return nil
		}
		if len(response.Result) == 0 {
			return io.ErrUnexpectedEOF
		}
		return json.Unmarshal(response.Result, out)
	}
}

type renderedPage struct {
	Title     string `json:"title"`
	Text      string `json:"text"`
	Truncated bool   `json:"truncated"`
}

func (p *cdpPipe) render(ctx context.Context, html string) (renderedPage, error) {
	// A data origin blocks access to guest files and has no persistent origin.
	// Chromium itself stays alive and its profile lives on the state disk.
	address := "data:text/html;charset=utf-8;base64," +
		base64.StdEncoding.EncodeToString([]byte(offlineCSP+html))
	var target struct {
		ID string `json:"targetId"`
	}
	if err := p.call(ctx, "", "Target.createTarget", map[string]any{"url": address}, &target); err != nil {
		return renderedPage{}, err
	}
	var attached struct {
		ID string `json:"sessionId"`
	}
	if err := p.call(ctx, "", "Target.attachToTarget", map[string]any{"targetId": target.ID, "flatten": true}, &attached); err != nil {
		return renderedPage{}, err
	}
	page, err := p.inspect(ctx, attached.ID)
	if err != nil {
		return renderedPage{}, err
	}
	if p.target != "" {
		if err := p.call(ctx, "", "Target.closeTarget", map[string]string{"targetId": p.target}, nil); err != nil {
			return renderedPage{}, err
		}
	}
	p.target = target.ID
	p.session = attached.ID
	return page, nil
}

func (p *cdpPipe) inspect(ctx context.Context, session string) (renderedPage, error) {
	for {
		var evaluated struct {
			Result struct {
				Value *renderedPage `json:"value"`
			} `json:"result"`
		}
		err := p.call(ctx, session, "Runtime.evaluate", map[string]any{
			"expression": `location.protocol === 'data:' && document.readyState === 'complete' && document.body ? (() => {
				const text = document.body.innerText || '';
				return { title: document.title.slice(0, 512), text: text.slice(0, 16384), truncated: text.length > 16384 };
			})() : null`,
			"returnByValue": true,
		}, &evaluated)
		var remote *cdpError
		contextChanging := errors.As(err, &remote) && remote.Code == -32000 &&
			(strings.Contains(remote.Message, "execution context") || strings.Contains(remote.Message, "Execution context"))
		if err != nil && !contextChanging {
			return renderedPage{}, err
		}
		if page := evaluated.Result.Value; page != nil {
			if !utf8.ValidString(page.Text) {
				return renderedPage{}, errors.New("invalid browser response text")
			}
			return *page, nil
		}
		select {
		case <-ctx.Done():
			return renderedPage{}, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
}
