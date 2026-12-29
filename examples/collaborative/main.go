package main

import (
	"database/sql"
	"log"
	"net/http"
	"os"
)

func newServer(baseURL, wsSecret, webDir string, db *sql.DB) *server {
	return &server{
		baseURL:   baseURL,
		wsSecret:  wsSecret,
		db:        db,
		webDir:    webDir,
		uploadDir: env("UPLOAD_DIR", defaultUploadDir),
	}
}

func newRouter(s *server) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("POST /api/rooms", s.createRoom)
	mux.HandleFunc("GET /api/rooms/{id}", s.getRoom)
	mux.HandleFunc("POST /api/ticket", s.createTicket)
	mux.HandleFunc("POST /api/forms/{room}/finalize", s.finalizeForm)
	mux.HandleFunc("GET /api/forms/{room}", s.getForm)
	mux.HandleFunc("POST /api/rooms/{room}/files", s.uploadFile)
	mux.HandleFunc("GET /api/rooms/{room}/files", s.listFiles)
	mux.HandleFunc("GET /api/rooms/{room}/files/{id}", s.downloadFile)
	mux.HandleFunc("DELETE /api/rooms/{room}/files/{id}", s.deleteFile)
	mux.HandleFunc("/", s.serveSPA)
	return mux
}

func main() {
	baseURL := env("DO_KIT_URL", "http://127.0.0.1:8787")
	wsSecret := env("DO_WS_SECRET", "dev-ws-ticket-secret")
	addr := env("ADDR", "127.0.0.1:3000")
	webDir := env("WEB_DIR", "web/dist")
	dbPath := env("MAIN_DB", "/tmp/collab-demo.db")

	db, err := openDB(dbPath)
	if err != nil {
		log.Fatalf("open database: %v", err)
	}
	defer db.Close()

	s := newServer(baseURL, wsSecret, webDir, db)
	if err := os.MkdirAll(s.uploadDir, 0o755); err != nil {
		log.Fatalf("create upload directory: %v", err)
	}

	log.Printf("collaborative example listening on %s", addr)
	// Local development example serves plain HTTP on loopback only.
	// nosemgrep: go.lang.security.audit.net.use-tls.use-tls
	log.Fatal(http.ListenAndServe(addr, newRouter(s)))
}
