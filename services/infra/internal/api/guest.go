package api

import (
	"context"
	"net/http"

	"github.com/mymuse/personal-agent/services/infra/internal/guest"
)

type guestWorkspaceProvider interface {
	Workspace(context.Context, string, guest.Request) (guest.Reply, error)
}

func (s *Server) guestWorkspace(ctx context.Context, w http.ResponseWriter, agentID, action, path, text, url string) {
	target, ok := s.provider.(guestWorkspaceProvider)
	if !ok {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "The machine provider has no guest workspace"})
		return
	}
	reply, err := target.Workspace(ctx, agentID, guest.Request{Operation: action, Path: path, Text: text, URL: url})
	if err != nil {
		respond(w, http.StatusOK, nil, err)
		return
	}
	if reply.Error != "" {
		status := reply.Status
		switch status {
		case http.StatusBadRequest, http.StatusNotFound, http.StatusRequestEntityTooLarge:
		default:
			status = http.StatusServiceUnavailable
		}
		writeJSON(w, status, map[string]string{"error": reply.Error})
		return
	}
	switch action {
	case "browser-read":
		writeJSON(w, http.StatusOK, map[string]any{"url": reply.URL, "title": reply.Title,
			"text": reply.Text, "truncated": reply.Truncated})
	case "files-list":
		if reply.Files == nil {
			reply.Files = []guest.File{}
		}
		writeJSON(w, http.StatusOK, map[string]any{"files": reply.Files, "truncated": reply.Truncated})
	case "file-read":
		writeJSON(w, http.StatusOK, map[string]any{"path": reply.Path, "text": reply.Text})
	case "file-write":
		writeJSON(w, http.StatusOK, map[string]any{"path": reply.Path, "size": reply.Size})
	}
}
