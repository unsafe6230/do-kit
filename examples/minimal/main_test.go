package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestTicket(t *testing.T) {
	const secret = "test-secret"
	h := newHandler("http://127.0.0.1:8787/", secret, "minimal:demo")

	req := newRequest(t, "GET", "/api/ticket")
	rec := serve(h, req)
	if rec.Code != 200 {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var body struct {
		WSURL string `json:"wsUrl"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(body.WSURL)
	if err != nil {
		t.Fatal(err)
	}
	if u.Scheme != "ws" || u.Host != "127.0.0.1:8787" || u.Path != "/ws/minimal:demo" {
		t.Fatalf("unexpected ws url: %s", body.WSURL)
	}
	parts := strings.Split(u.Query().Get("ticket"), ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		t.Fatalf("malformed ticket: %q", u.Query().Get("ticket"))
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		K string `json:"k"`
		E int64  `json:"e"`
		N string `json:"n"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.K != "minimal:demo" || payload.N == "" {
		t.Fatalf("unexpected payload: %+v", payload)
	}
	if payload.E <= time.Now().UnixMilli() {
		t.Fatal("ticket already expired")
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(parts[0]))
	if parts[1] != base64.RawURLEncoding.EncodeToString(mac.Sum(nil)) {
		t.Fatal("bad signature")
	}
}

func TestIndex(t *testing.T) {
	h := newHandler("http://127.0.0.1:8787", "secret", "minimal:demo")
	rec := serve(h, newRequest(t, "GET", "/"))
	if rec.Code != 200 {
		t.Fatalf("status = %d", rec.Code)
	}
	if ct := rec.Header().Get("content-type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("content-type = %q", ct)
	}
	if !strings.Contains(rec.Body.String(), "do-kit minimal") {
		t.Fatal("missing page title")
	}
}

func TestAssets(t *testing.T) {
	h := newHandler("http://127.0.0.1:8787", "secret", "minimal:demo")
	cases := []struct {
		path        string
		contentType string
		body        string
	}{
		{"/style.css", "text/css", "--bg"},
		{"/app.js", "text/javascript", "new WebSocket"},
	}
	for _, tc := range cases {
		rec := serve(h, newRequest(t, "GET", tc.path))
		if rec.Code != 200 {
			t.Fatalf("%s status = %d", tc.path, rec.Code)
		}
		if ct := rec.Header().Get("content-type"); !strings.HasPrefix(ct, tc.contentType) {
			t.Fatalf("%s content-type = %q", tc.path, ct)
		}
		if !strings.Contains(rec.Body.String(), tc.body) {
			t.Fatalf("%s missing expected content", tc.path)
		}
	}
}

func newRequest(t *testing.T, method, target string) *http.Request {
	t.Helper()
	return httptest.NewRequest(method, target, nil)
}

func serve(h http.Handler, req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}
