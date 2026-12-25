package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

func (s *server) finalizeForm(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	if !validRoomID(roomID) {
		writeError(w, http.StatusBadRequest, "invalid room id")
		return
	}
	var req struct {
		Share string         `json:"share"`
		Data  map[string]any `json:"data"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	role, err := s.lookupRole(roomID, req.Share)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if role != "editor" {
		writeError(w, http.StatusForbidden, "only editors can finalize this form")
		return
	}
	if req.Data == nil {
		writeError(w, http.StatusBadRequest, "missing form data")
		return
	}
	name, ok := req.Data["name"].(string)
	if !ok || strings.TrimSpace(name) == "" {
		writeError(w, http.StatusUnprocessableEntity, "name is required")
		return
	}
	email, ok := req.Data["email"].(string)
	if !ok || strings.TrimSpace(email) == "" {
		writeError(w, http.StatusUnprocessableEntity, "email is required")
		return
	}

	rawData, err := json.Marshal(req.Data)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid form data")
		return
	}
	now := time.Now().UnixMilli()
	res, err := s.db.ExecContext(r.Context(),
		`INSERT INTO forms (room_id, data, finalized_at) VALUES (?, ?, ?)
		 ON CONFLICT(room_id) DO NOTHING`,
		roomID, string(rawData), now,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to finalize form")
		return
	}
	affected, err := res.RowsAffected()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to finalize form")
		return
	}

	rec, err := s.loadForm(r.Context(), roomID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load finalized form")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"created": affected > 0,
		"record":  rec,
	})
}

func (s *server) loadForm(ctx context.Context, roomID string) (formRecord, error) {
	var raw string
	var finalizedAt int64
	err := s.db.QueryRowContext(ctx,
		`SELECT data, finalized_at FROM forms WHERE room_id = ?`, roomID,
	).Scan(&raw, &finalizedAt)
	if err != nil {
		return formRecord{}, err
	}
	var data map[string]any
	if err := json.Unmarshal([]byte(raw), &data); err != nil {
		return formRecord{}, err
	}
	return formRecord{RoomID: roomID, Data: data, FinalizedAt: finalizedAt}, nil
}

func (s *server) getForm(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	if !validRoomID(roomID) {
		writeError(w, http.StatusBadRequest, "invalid room id")
		return
	}
	if _, err := s.lookupRole(roomID, r.URL.Query().Get("share")); err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	var raw string
	var finalizedAt int64
	err := s.db.QueryRowContext(r.Context(),
		`SELECT data, finalized_at FROM forms WHERE room_id = ?`, roomID,
	).Scan(&raw, &finalizedAt)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(w, http.StatusNotFound, "form is not finalized")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load form")
		return
	}
	var data map[string]any
	if err := json.Unmarshal([]byte(raw), &data); err != nil {
		writeError(w, http.StatusInternalServerError, "stored form data is invalid")
		return
	}
	writeJSON(w, http.StatusOK, formRecord{RoomID: roomID, Data: data, FinalizedAt: finalizedAt})
}
