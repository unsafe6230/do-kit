package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func (s *server) createRoom(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Title string `json:"title"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = "Untitled form"
	}
	if len(title) > 200 {
		writeError(w, http.StatusBadRequest, "title must be 200 characters or fewer")
		return
	}

	id := newRoomID()
	editorToken := newRandom(32)
	viewerToken := newRandom(32)
	now := time.Now().UnixMilli()

	tx, err := s.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create room")
		return
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(r.Context(),
		`INSERT INTO rooms (id, title, created_at) VALUES (?, ?, ?)`,
		id, title, now,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create room")
		return
	}
	for role, token := range map[string]string{"editor": editorToken, "viewer": viewerToken} {
		if _, err := tx.ExecContext(r.Context(),
			`INSERT INTO shares (room_id, role, token_hash) VALUES (?, ?, ?)`,
			id, role, hashToken(token),
		); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to create share links")
			return
		}
	}
	if err := tx.Commit(); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create room")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"room": room{ID: id, Title: title, CreatedAt: now},
		"links": map[string]string{
			"editor": "/s/" + id + "?share=" + editorToken,
			"viewer": "/s/" + id + "?share=" + viewerToken,
		},
	})
}

func (s *server) getRoom(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validRoomID(id) {
		writeError(w, http.StatusBadRequest, "invalid room id")
		return
	}
	var rm room
	err := s.db.QueryRowContext(r.Context(),
		`SELECT id, title, created_at FROM rooms WHERE id = ?`, id,
	).Scan(&rm.ID, &rm.Title, &rm.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(w, http.StatusNotFound, "room not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load room")
		return
	}

	role, err := s.lookupRole(id, r.URL.Query().Get("share"))
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}

	var finalized int
	err = s.db.QueryRowContext(r.Context(),
		`SELECT 1 FROM forms WHERE room_id = ?`, id,
	).Scan(&finalized)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		writeError(w, http.StatusInternalServerError, "failed to load room state")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"room":      rm,
		"role":      role,
		"finalized": err == nil,
	})
}

func (s *server) createTicket(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Room  string `json:"room"`
		Share string `json:"share"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if !validRoomID(req.Room) {
		writeError(w, http.StatusBadRequest, "invalid room id")
		return
	}
	role, err := s.lookupRole(req.Room, req.Share)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}

	key := "room:" + req.Room
	ticket, err := mintTicket(key, s.wsSecret, role, 60*time.Second)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to mint ticket")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"wsUrl": buildWSURL(s.baseURL, key, ticket),
		"role":  role,
	})
}

func mintTicket(key, secret, role string, ttl time.Duration) (string, error) {
	payload := map[string]any{
		"k": key,
		"e": time.Now().Add(ttl).UnixMilli(),
		"n": newRandom(16),
	}
	if role == "viewer" {
		payload["r"] = "viewer"
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	b64 := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(b64))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return b64 + "." + sig, nil
}

func buildWSURL(base, key, ticket string) string {
	u, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil || u.Host == "" {
		u = &url.URL{Scheme: "http", Host: "127.0.0.1:8787"}
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	default:
		u.Scheme = "ws"
	}
	encodedKey := strings.ReplaceAll(url.PathEscape(key), ":", "%3A")
	u.Path = "/ws/" + key
	u.RawPath = "/ws/" + encodedKey
	u.RawQuery = "ticket=" + url.QueryEscape(ticket)
	return u.String()
}
