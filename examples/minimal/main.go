package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

//go:embed web/index.html web/style.css web/app.js
var web embed.FS

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	baseURL := env("DO_KIT_URL", "http://127.0.0.1:8787")
	wsSecret := env("DO_WS_SECRET", "dev-ws-ticket-secret")
	key := env("DO_KEY", "minimal:demo")
	addr := env("ADDR", "127.0.0.1:3010")

	log.Printf("minimal example listening on %s (key %s)", addr, key)
	// Local development example serves plain HTTP on loopback only.
	// nosemgrep: go.lang.security.audit.net.use-tls.use-tls
	log.Fatal(http.ListenAndServe(addr, newHandler(baseURL, wsSecret, key)))
}

func newHandler(baseURL, wsSecret, key string) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /{$}", serveAsset("web/index.html", "text/html; charset=utf-8"))
	mux.HandleFunc("GET /style.css", serveAsset("web/style.css", "text/css; charset=utf-8"))
	mux.HandleFunc("GET /app.js", serveAsset("web/app.js", "text/javascript; charset=utf-8"))

	mux.HandleFunc("GET /api/ticket", func(w http.ResponseWriter, r *http.Request) {
		ticket, err := mintTicket(key, wsSecret, time.Minute)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to mint ticket"})
			return
		}
		w.Header().Set("cache-control", "no-store")
		writeJSON(w, http.StatusOK, map[string]string{
			"wsUrl": buildWSURL(baseURL, key, ticket),
		})
	})

	return mux
}

func serveAsset(name, contentType string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		data, err := web.ReadFile(name)
		if err != nil {
			http.Error(w, "asset not found", http.StatusInternalServerError)
			return
		}
		w.Header().Set("content-type", contentType)
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(data))
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func mintTicket(key, secret string, ttl time.Duration) (string, error) {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	payload := map[string]any{
		"k": key,
		"e": time.Now().Add(ttl).UnixMilli(),
		"n": base64.RawURLEncoding.EncodeToString(nonce),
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
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	u.Path = "/ws/" + key
	u.RawPath = "/ws/" + strings.ReplaceAll(url.PathEscape(key), ":", "%3A")
	u.RawQuery = "ticket=" + url.QueryEscape(ticket)
	return u.String()
}
