package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

const (
	defaultUploadDir = "/tmp/collab-uploads"
	maxUploadSize    = 15 << 20
)

var roomIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type server struct {
	baseURL   string
	wsSecret  string
	db        *sql.DB
	webDir    string
	uploadDir string
}

type uploadFile struct {
	ID         string `json:"id"`
	RoomID     string `json:"roomId"`
	Name       string `json:"name"`
	StoredName string `json:"-"`
	Mime       string `json:"mime"`
	Size       int64  `json:"size"`
	UploadedBy string `json:"uploadedBy"`
	CreatedAt  int64  `json:"createdAt"`
}

type room struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	CreatedAt int64  `json:"createdAt"`
}

type formRecord struct {
	RoomID      string         `json:"roomId"`
	Data        map[string]any `json:"data"`
	FinalizedAt int64          `json:"finalizedAt"`
}

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func newRandom(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return hex.EncodeToString([]byte(time.Now().Format(time.RFC3339Nano)))
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func newRoomID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return hex.EncodeToString([]byte(time.Now().Format("150405.000")))
	}
	return hex.EncodeToString(b)
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, out any) bool {
	body := http.MaxBytesReader(w, r.Body, 1<<20)
	defer body.Close()
	dec := json.NewDecoder(body)
	if err := dec.Decode(out); err != nil {
		if errors.Is(err, io.EOF) {
			return true
		}
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	return true
}

func validRoomID(id string) bool {
	return roomIDRe.MatchString(id)
}

func (s *server) lookupRole(roomID, token string) (string, error) {
	if strings.TrimSpace(token) == "" {
		return "", errors.New("missing share token")
	}
	var role string
	err := s.db.QueryRow(
		`SELECT role FROM shares WHERE room_id = ? AND token_hash = ?`,
		roomID, hashToken(token),
	).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", errors.New("invalid share token")
	}
	return role, err
}
