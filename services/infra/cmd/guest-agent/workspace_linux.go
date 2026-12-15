package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/mymuse/personal-agent/services/infra/internal/guest"
	"golang.org/x/sys/unix"
)

const maxWorkspaceEntries = 256

func openWorkspace() (*os.Root, error) {
	if err := os.Mkdir("workspace", 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	fd, err := unix.Open("workspace", unix.O_RDONLY|unix.O_CLOEXEC|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer unix.Close(fd)
	return os.OpenRoot("/proc/self/fd/" + strconv.Itoa(fd))
}

var (
	errInvalidPath = errors.New("use a relative guest workspace path")
	errNotText     = errors.New("the guest file is not a UTF-8 text file")
	errTooLarge    = errors.New("the guest file exceeds 64 KiB")
)

func workspacePath(name string) bool {
	return len(name) <= 240 && name != "." && fs.ValidPath(name) &&
		strings.Count(name, "/") < 8 && !strings.Contains(name, "\\") &&
		!strings.ContainsFunc(name, unicode.IsControl) &&
		!strings.Contains(name, ".mymuse-write-")
}

func readText(root *os.Root, name string) (string, error) {
	if !workspacePath(name) {
		return "", errInvalidPath
	}
	file, err := root.OpenFile(name, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errNotText
	}
	if info.Size() > guest.MaxTextBytes {
		return "", errTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(file, guest.MaxTextBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > guest.MaxTextBytes {
		return "", errTooLarge
	}
	if !utf8.Valid(data) {
		return "", errNotText
	}
	return string(data), nil
}

func listFiles(root *os.Root, dir string) (guest.Reply, error) {
	if dir == "" {
		dir = "."
	} else if !workspacePath(dir) {
		return guest.Reply{}, errInvalidPath
	}
	folder, err := root.OpenFile(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return guest.Reply{}, err
	}
	defer folder.Close()
	entries, err := folder.ReadDir(maxWorkspaceEntries + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return guest.Reply{}, err
	}
	truncated := len(entries) > maxWorkspaceEntries
	files := make([]guest.File, 0, min(len(entries), maxWorkspaceEntries))
	for _, entry := range entries[:min(len(entries), maxWorkspaceEntries)] {
		name := path.Join(dir, entry.Name())
		if !workspacePath(name) {
			continue
		}
		info, err := entry.Info()
		if err != nil || (!info.Mode().IsRegular() && !info.IsDir()) {
			continue
		}
		files = append(files, guest.File{Path: name, Size: info.Size(), Directory: info.IsDir()})
	}
	slices.SortFunc(files, func(a, b guest.File) int { return strings.Compare(a.Path, b.Path) })
	return guest.Reply{Files: files, Truncated: truncated}, nil
}

func writeText(root *os.Root, name, text string) error {
	if !workspacePath(name) {
		return errInvalidPath
	}
	if len(text) > guest.MaxTextBytes {
		return errTooLarge
	}
	if !utf8.ValidString(text) {
		return errNotText
	}
	dir := path.Dir(name)
	folder, err := root.OpenFile(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer folder.Close()
	dirFD := int(folder.Fd())
	var random [12]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	temp := ".mymuse-write-" + hex.EncodeToString(random[:])
	fd, err := unix.Openat(dirFD, temp, unix.O_CLOEXEC|unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	defer unix.Unlinkat(dirFD, temp, 0)
	file := os.NewFile(uintptr(fd), temp)
	if _, err := file.WriteString(text); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := unix.Renameat(dirFD, temp, dirFD, path.Base(name)); err != nil {
		return err
	}
	return folder.Sync()
}

func workspaceError(err error) guest.Reply {
	switch {
	case errors.Is(err, errInvalidPath), errors.Is(err, errNotText), errors.Is(err, unix.ELOOP), errors.Is(err, unix.ENOTDIR):
		return guest.Reply{Status: 400, Error: "invalid workspace path or file type"}
	case errors.Is(err, errTooLarge):
		return guest.Reply{Status: 413, Error: errTooLarge.Error()}
	case errors.Is(err, fs.ErrNotExist):
		return guest.Reply{Status: 404, Error: "guest workspace file or directory not found"}
	default:
		return guest.Reply{Status: 503, Error: "guest workspace unavailable"}
	}
}
