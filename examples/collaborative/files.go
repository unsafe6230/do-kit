package main

import (
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

func sanitizeFilename(name string) string {
	name = strings.ReplaceAll(name, "\\", "/")
	name = path.Base(name)
	var b strings.Builder
	for _, r := range name {
		if r < 0x20 || r == 0x7f || r == '/' || r == '\\' {
			continue
		}
		b.WriteRune(r)
	}
	clean := strings.TrimSpace(b.String())
	if clean == "" || clean == "." || clean == ".." {
		clean = "file"
	}
	runes := []rune(clean)
	if len(runes) > 200 {
		clean = string(runes[:200])
	}
	return clean
}

func normalizeMime(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw != "" {
		if mediaType, _, err := mime.ParseMediaType(raw); err == nil {
			raw = strings.ToLower(mediaType)
		} else {
			raw = ""
		}
	}
	if raw == "" || raw == "application/octet-stream" {
		return ""
	}
	return raw
}

func safeInlineMime(mimeType string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	switch base {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "text/plain", "application/pdf":
		return true
	default:
		return false
	}
}

func rfc5987Encode(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			strings.ContainsRune("!#$&+-.^_`|~", rune(c)) {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func (s *server) uploadFile(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	if !validRoomID(roomID) {
		writeError(w, http.StatusBadRequest, "invalid room id")
		return
	}

	// Leave room for multipart boundaries and small form fields.
	body := http.MaxBytesReader(w, r.Body, maxUploadSize+(1<<20))
	defer body.Close()
	r.Body = body
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "file exceeds 15 MB limit")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid multipart form")
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}

	role, err := s.lookupRole(roomID, r.FormValue("share"))
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if role != "editor" {
		writeError(w, http.StatusForbidden, "only editors can upload files")
		return
	}

	part, header, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "missing file")
		return
	}
	defer part.Close()
	if strings.TrimSpace(header.Filename) == "" {
		writeError(w, http.StatusBadRequest, "missing filename")
		return
	}

	data, err := io.ReadAll(io.LimitReader(part, maxUploadSize+1))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "file exceeds 15 MB limit")
			return
		}
		writeError(w, http.StatusBadRequest, "failed to read file")
		return
	}
	if len(data) > maxUploadSize {
		writeError(w, http.StatusRequestEntityTooLarge, "file exceeds 15 MB limit")
		return
	}
	if len(data) == 0 {
		writeError(w, http.StatusBadRequest, "file is empty")
		return
	}

	name := sanitizeFilename(header.Filename)
	mimeType := normalizeMime(header.Header.Get("Content-Type"))
	if mimeType == "" {
		mimeType = normalizeMime(http.DetectContentType(data))
	}
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	uploadedBy := strings.TrimSpace(r.FormValue("uploadedBy"))
	if uploadedBy == "" {
		uploadedBy = "Guest"
	}
	if runes := []rune(uploadedBy); len(runes) > 80 {
		uploadedBy = string(runes[:80])
	}

	if err := os.MkdirAll(s.uploadDir, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to prepare upload directory")
		return
	}
	id := newRandom(16)
	storedName := newRandom(24)
	storedPath := filepath.Join(s.uploadDir, storedName)
	file, err := os.OpenFile(storedPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to store file")
		return
	}
	if _, err := file.Write(data); err != nil {
		file.Close()
		_ = os.Remove(storedPath)
		writeError(w, http.StatusInternalServerError, "failed to store file")
		return
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(storedPath)
		writeError(w, http.StatusInternalServerError, "failed to store file")
		return
	}

	now := time.Now().UnixMilli()
	if _, err := s.db.ExecContext(r.Context(),
		`INSERT INTO uploads (id, room_id, name, stored_name, mime, size, uploaded_by, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		id, roomID, name, storedName, mimeType, len(data), uploadedBy, now,
	); err != nil {
		_ = os.Remove(storedPath)
		writeError(w, http.StatusInternalServerError, "failed to save file metadata")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"file": uploadFile{
			ID:         id,
			RoomID:     roomID,
			Name:       name,
			Mime:       mimeType,
			Size:       int64(len(data)),
			UploadedBy: uploadedBy,
			CreatedAt:  now,
		},
	})
}

func (s *server) listFiles(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	if !validRoomID(roomID) {
		writeError(w, http.StatusBadRequest, "invalid room id")
		return
	}
	if _, err := s.lookupRole(roomID, r.URL.Query().Get("share")); err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	rows, err := s.db.QueryContext(r.Context(),
		`SELECT id, room_id, name, mime, size, uploaded_by, created_at
		 FROM uploads WHERE room_id = ? ORDER BY created_at DESC, rowid DESC`, roomID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list files")
		return
	}
	defer rows.Close()
	files := make([]uploadFile, 0)
	for rows.Next() {
		var f uploadFile
		if err := rows.Scan(&f.ID, &f.RoomID, &f.Name, &f.Mime, &f.Size, &f.UploadedBy, &f.CreatedAt); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to list files")
			return
		}
		files = append(files, f)
	}
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list files")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"files": files})
}

func (s *server) downloadFile(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	if !validRoomID(roomID) {
		writeError(w, http.StatusBadRequest, "invalid room id")
		return
	}
	if _, err := s.lookupRole(roomID, r.URL.Query().Get("share")); err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	var f uploadFile
	err := s.db.QueryRowContext(r.Context(),
		`SELECT id, room_id, name, stored_name, mime, size, uploaded_by, created_at
		 FROM uploads WHERE id = ? AND room_id = ?`, r.PathValue("id"), roomID,
	).Scan(&f.ID, &f.RoomID, &f.Name, &f.StoredName, &f.Mime, &f.Size, &f.UploadedBy, &f.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(w, http.StatusNotFound, "file not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load file")
		return
	}

	filePath := filepath.Join(s.uploadDir, filepath.Base(f.StoredName))
	file, err := os.Open(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, "file not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to read file")
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read file")
		return
	}

	contentType := f.Mime
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	disposition := "attachment"
	if r.URL.Query().Get("inline") == "1" && safeInlineMime(contentType) {
		disposition = "inline"
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=0")
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", disposition+"; filename*=UTF-8''"+rfc5987Encode(f.Name))
	http.ServeContent(w, r, f.Name, info.ModTime(), file)
}

func (s *server) deleteFile(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	if !validRoomID(roomID) {
		writeError(w, http.StatusBadRequest, "invalid room id")
		return
	}
	role, err := s.lookupRole(roomID, r.URL.Query().Get("share"))
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if role != "editor" {
		writeError(w, http.StatusForbidden, "only editors can delete files")
		return
	}
	var storedName string
	err = s.db.QueryRowContext(r.Context(),
		`SELECT stored_name FROM uploads WHERE id = ? AND room_id = ?`, r.PathValue("id"), roomID,
	).Scan(&storedName)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(w, http.StatusNotFound, "file not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load file")
		return
	}
	res, err := s.db.ExecContext(r.Context(),
		`DELETE FROM uploads WHERE id = ? AND room_id = ?`, r.PathValue("id"), roomID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete file")
		return
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		writeError(w, http.StatusNotFound, "file not found")
		return
	}
	if err := os.Remove(filepath.Join(s.uploadDir, filepath.Base(storedName))); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("failed to remove upload %s: %v", storedName, err)
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
