package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

const testSecret = "test-ws-secret"

type testApp struct {
	t         *testing.T
	server    *httptest.Server
	webDir    string
	uploadDir string
}

func newTestApp(t *testing.T) *testApp {
	t.Helper()
	dir := t.TempDir()
	webDir := filepath.Join(dir, "dist")
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatalf("mkdir web dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<!doctype html><html><body><div id=\"app\">collab-index</div></body></html>"), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "app.js"), []byte("console.log('collab');"), 0o644); err != nil {
		t.Fatalf("write app.js: %v", err)
	}
	dbPath := filepath.Join(dir, "test.db")
	uploadDir := filepath.Join(dir, "uploads")
	t.Setenv("UPLOAD_DIR", uploadDir)
	db, err := openDB(dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	srv := httptest.NewServer(newRouter(newServer("http://example.test:8787", testSecret, webDir, db)))
	t.Cleanup(srv.Close)
	return &testApp{t: t, server: srv, webDir: webDir, uploadDir: uploadDir}
}

type createRoomResp struct {
	Room  room              `json:"room"`
	Links map[string]string `json:"links"`
}

func (a *testApp) do(method, path string, body any) (int, map[string]any, string) {
	a.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			a.t.Fatalf("marshal body: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, a.server.URL+path, reader)
	if err != nil {
		a.t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("content-type", "application/json")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		a.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		a.t.Fatalf("read body: %v", err)
	}
	var parsed map[string]any
	_ = json.Unmarshal(raw, &parsed)
	return res.StatusCode, parsed, string(raw)
}

func (a *testApp) createRoom(title string) (createRoomResp, string, string) {
	a.t.Helper()
	status, _, raw := a.do(http.MethodPost, "/api/rooms", map[string]string{"title": title})
	if status != http.StatusCreated {
		a.t.Fatalf("create room status = %d, body = %s", status, raw)
	}
	var out createRoomResp
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		a.t.Fatalf("decode room response: %v", err)
	}
	editor := shareFromLink(a.t, out.Links["editor"])
	viewer := shareFromLink(a.t, out.Links["viewer"])
	return out, editor, viewer
}

func shareFromLink(t *testing.T, link string) string {
	t.Helper()
	u, err := url.Parse(link)
	if err != nil {
		t.Fatalf("parse link %q: %v", link, err)
	}
	share := u.Query().Get("share")
	if share == "" {
		t.Fatalf("link %q has no share token", link)
	}
	return share
}

func TestCreateRoomLinksAndGetRoomRoles(t *testing.T) {
	app := newTestApp(t)
	created, editor, viewer := app.createRoom("Project intake")

	if !roomIDRe.MatchString(created.Room.ID) {
		t.Fatalf("room id %q does not match pattern", created.Room.ID)
	}
	if created.Room.Title != "Project intake" {
		t.Fatalf("title = %q", created.Room.Title)
	}
	if created.Room.CreatedAt <= 0 {
		t.Fatalf("createdAt = %d", created.Room.CreatedAt)
	}
	if editor == viewer {
		t.Fatal("editor and viewer share tokens must differ")
	}
	if got, want := created.Links["editor"], "/s/"+created.Room.ID+"?share="+editor; got != want {
		t.Fatalf("editor link = %q, want %q", got, want)
	}
	if got, want := created.Links["viewer"], "/s/"+created.Room.ID+"?share="+viewer; got != want {
		t.Fatalf("viewer link = %q, want %q", got, want)
	}

	status, body, raw := app.do(http.MethodGet, "/api/rooms/"+created.Room.ID+"?share="+url.QueryEscape(editor), nil)
	if status != http.StatusOK {
		t.Fatalf("get room editor status = %d body=%s", status, raw)
	}
	if body["role"] != "editor" {
		t.Fatalf("role = %v, want editor", body["role"])
	}
	if body["finalized"] != false {
		t.Fatalf("finalized = %v, want false", body["finalized"])
	}

	status, body, raw = app.do(http.MethodGet, "/api/rooms/"+created.Room.ID+"?share="+url.QueryEscape(viewer), nil)
	if status != http.StatusOK {
		t.Fatalf("get room viewer status = %d body=%s", status, raw)
	}
	if body["role"] != "viewer" {
		t.Fatalf("role = %v, want viewer", body["role"])
	}

	status, _, _ = app.do(http.MethodGet, "/api/rooms/"+created.Room.ID+"?share=not-a-valid-token", nil)
	if status != http.StatusForbidden {
		t.Fatalf("invalid share status = %d, want 403", status)
	}

	status, _, _ = app.do(http.MethodGet, "/api/rooms/bad%20id?share="+url.QueryEscape(editor), nil)
	if status != http.StatusBadRequest {
		t.Fatalf("invalid room id status = %d, want 400", status)
	}

	status, _, _ = app.do(http.MethodGet, "/api/rooms/doesnotexist123?share="+url.QueryEscape(editor), nil)
	if status != http.StatusNotFound {
		t.Fatalf("unknown room status = %d, want 404", status)
	}

	status, body, _ = app.do(http.MethodGet, "/health", nil)
	if status != http.StatusOK || body["ok"] != true {
		t.Fatalf("health = %d %v", status, body)
	}
}

func TestTicketURLRolesAndHMAC(t *testing.T) {
	app := newTestApp(t)
	created, editor, viewer := app.createRoom("Tickets")

	status, body, raw := app.do(http.MethodPost, "/api/ticket", map[string]string{
		"room":  created.Room.ID,
		"share": editor,
	})
	if status != http.StatusOK {
		t.Fatalf("editor ticket status = %d body=%s", status, raw)
	}
	if body["role"] != "editor" {
		t.Fatalf("editor ticket role = %v", body["role"])
	}
	wsURL, _ := body["wsUrl"].(string)
	encodedKey := "room%3A" + created.Room.ID
	if !strings.Contains(wsURL, "/ws/"+encodedKey+"?") {
		t.Fatalf("wsUrl %q does not contain encoded key %q", wsURL, encodedKey)
	}
	if !strings.Contains(wsURL, "ticket=") {
		t.Fatalf("wsUrl %q missing ticket param", wsURL)
	}
	u, err := url.Parse(wsURL)
	if err != nil {
		t.Fatalf("parse wsUrl: %v", err)
	}
	if u.Path != "/ws/room:"+created.Room.ID {
		t.Fatalf("decoded ws path = %q", u.Path)
	}
	ticket := u.Query().Get("ticket")
	payload := verifyTestTicket(t, ticket, editorPayloadExpectation{key: "room:" + created.Room.ID, role: ""})

	status, body, raw = app.do(http.MethodPost, "/api/ticket", map[string]string{
		"room":  created.Room.ID,
		"share": viewer,
	})
	if status != http.StatusOK {
		t.Fatalf("viewer ticket status = %d body=%s", status, raw)
	}
	if body["role"] != "viewer" {
		t.Fatalf("viewer ticket role = %v", body["role"])
	}
	viewerURL, _ := body["wsUrl"].(string)
	vu, err := url.Parse(viewerURL)
	if err != nil {
		t.Fatalf("parse viewer wsUrl: %v", err)
	}
	verifyTestTicket(t, vu.Query().Get("ticket"), editorPayloadExpectation{key: "room:" + created.Room.ID, role: "viewer"})

	if payload["r"] != nil {
		t.Fatalf("editor ticket unexpectedly has r = %v", payload["r"])
	}

	status, _, _ = app.do(http.MethodPost, "/api/ticket", map[string]string{
		"room":  created.Room.ID,
		"share": "wrong-token",
	})
	if status != http.StatusForbidden {
		t.Fatalf("invalid share ticket status = %d, want 403", status)
	}

	status, _, _ = app.do(http.MethodPost, "/api/ticket", map[string]string{
		"room":  "bad id",
		"share": editor,
	})
	if status != http.StatusBadRequest {
		t.Fatalf("invalid room ticket status = %d, want 400", status)
	}
}

type editorPayloadExpectation struct {
	key  string
	role string
}

var ticketB64Re = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func verifyTestTicket(t *testing.T, ticket string, want editorPayloadExpectation) map[string]any {
	t.Helper()
	parts := strings.Split(ticket, ".")
	if len(parts) != 2 {
		t.Fatalf("ticket %q is not payload.signature", ticket)
	}
	payloadB64, sigB64 := parts[0], parts[1]
	if !ticketB64Re.MatchString(payloadB64) || !ticketB64Re.MatchString(sigB64) {
		t.Fatalf("ticket parts are not base64url: %q", ticket)
	}
	rawPayload, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		t.Fatalf("decode payload: %v", err)
	}
	var payload map[string]any
	if err := json.Unmarshal(rawPayload, &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if payload["k"] != want.key {
		t.Fatalf("ticket k = %v, want %q", payload["k"], want.key)
	}
	exp, ok := payload["e"].(float64)
	if !ok || int64(exp) <= 0 {
		t.Fatalf("ticket e = %v", payload["e"])
	}
	nonce, ok := payload["n"].(string)
	if !ok || nonce == "" {
		t.Fatalf("ticket n = %v", payload["n"])
	}
	if want.role == "" {
		if _, exists := payload["r"]; exists {
			t.Fatalf("editor ticket should omit r, got %v", payload["r"])
		}
	} else if payload["r"] != want.role {
		t.Fatalf("ticket r = %v, want %q", payload["r"], want.role)
	}

	mac := hmac.New(sha256.New, []byte(testSecret))
	_, _ = mac.Write([]byte(payloadB64))
	wantSig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(sigB64), []byte(wantSig)) {
		t.Fatalf("ticket signature mismatch: got %q want %q", sigB64, wantSig)
	}
	return payload
}

func TestFormFinalizeAndSPAFallback(t *testing.T) {
	app := newTestApp(t)
	created, editor, viewer := app.createRoom("Finalize me")

	// Before finalize: 404 for both roles, 403 for bad share.
	status, _, raw := app.do(http.MethodGet, "/api/forms/"+created.Room.ID+"?share="+url.QueryEscape(editor), nil)
	if status != http.StatusNotFound {
		t.Fatalf("getForm before finalize = %d body=%s, want 404", status, raw)
	}
	status, _, _ = app.do(http.MethodGet, "/api/forms/"+created.Room.ID+"?share="+url.QueryEscape("nope"), nil)
	if status != http.StatusForbidden {
		t.Fatalf("getForm invalid share = %d, want 403", status)
	}

	// Viewer cannot finalize.
	status, _, _ = app.do(http.MethodPost, "/api/forms/"+created.Room.ID+"/finalize", map[string]any{
		"share": viewer,
		"data":  map[string]any{"name": "Alice", "email": "alice@example.com"},
	})
	if status != http.StatusForbidden {
		t.Fatalf("viewer finalize status = %d, want 403", status)
	}

	// Missing/invalid fields return 422.
	invalidCases := []struct {
		name string
		data map[string]any
	}{
		{"missing name", map[string]any{"email": "alice@example.com"}},
		{"blank name", map[string]any{"name": "   ", "email": "alice@example.com"}},
		{"non-string name", map[string]any{"name": 42, "email": "alice@example.com"}},
		{"missing email", map[string]any{"name": "Alice"}},
		{"blank email", map[string]any{"name": "Alice", "email": "  "}},
		{"non-string email", map[string]any{"name": "Alice", "email": []string{"a@b.com"}}},
	}
	for _, tc := range invalidCases {
		status, body, raw := app.do(http.MethodPost, "/api/forms/"+created.Room.ID+"/finalize", map[string]any{
			"share": editor,
			"data":  tc.data,
		})
		if status != http.StatusUnprocessableEntity {
			t.Fatalf("%s: status = %d body=%s, want 422", tc.name, status, raw)
		}
		if msg, _ := body["error"].(string); msg == "" {
			t.Fatalf("%s: missing error message", tc.name)
		}
	}

	// Missing data object returns 400.
	status, _, _ = app.do(http.MethodPost, "/api/forms/"+created.Room.ID+"/finalize", map[string]any{
		"share": editor,
	})
	if status != http.StatusBadRequest {
		t.Fatalf("missing data status = %d, want 400", status)
	}

	original := map[string]any{
		"name":  "Alice",
		"email": "alice@example.com",
		"role":  "Engineer",
		"notes": "first",
	}
	status, body, raw := app.do(http.MethodPost, "/api/forms/"+created.Room.ID+"/finalize", map[string]any{
		"share": editor,
		"data":  original,
	})
	if status != http.StatusOK {
		t.Fatalf("first finalize status = %d body=%s", status, raw)
	}
	if body["created"] != true {
		t.Fatalf("first finalize created = %v, want true", body["created"])
	}
	record, _ := body["record"].(map[string]any)
	if record == nil {
		t.Fatalf("first finalize missing record: %s", raw)
	}
	if record["roomId"] != created.Room.ID {
		t.Fatalf("record roomId = %v", record["roomId"])
	}
	if int64(record["finalizedAt"].(float64)) <= 0 {
		t.Fatalf("record finalizedAt = %v", record["finalizedAt"])
	}
	recordData, _ := record["data"].(map[string]any)
	if recordData["name"] != "Alice" || recordData["email"] != "alice@example.com" || recordData["role"] != "Engineer" {
		t.Fatalf("first finalize record data = %v", recordData)
	}

	// Second finalize is idempotent and keeps the original record.
	status, body, raw = app.do(http.MethodPost, "/api/forms/"+created.Room.ID+"/finalize", map[string]any{
		"share": editor,
		"data":  map[string]any{"name": "Bob", "email": "bob@example.com"},
	})
	if status != http.StatusOK {
		t.Fatalf("second finalize status = %d body=%s", status, raw)
	}
	if body["created"] != false {
		t.Fatalf("second finalize created = %v, want false", body["created"])
	}
	secondRecord, _ := body["record"].(map[string]any)
	secondData, _ := secondRecord["data"].(map[string]any)
	if secondData["name"] != "Alice" || secondData["email"] != "alice@example.com" || secondData["notes"] != "first" {
		t.Fatalf("second finalize changed record data: %v", secondData)
	}
	if secondRecord["finalizedAt"] != record["finalizedAt"] {
		t.Fatalf("second finalize changed finalizedAt: %v vs %v", secondRecord["finalizedAt"], record["finalizedAt"])
	}

	// getForm returns the stored record to editors and viewers.
	for _, share := range []string{editor, viewer} {
		status, body, raw = app.do(http.MethodGet, "/api/forms/"+created.Room.ID+"?share="+url.QueryEscape(share), nil)
		if status != http.StatusOK {
			t.Fatalf("getForm status = %d body=%s", status, raw)
		}
		if body["roomId"] != created.Room.ID {
			t.Fatalf("getForm roomId = %v", body["roomId"])
		}
		data, _ := body["data"].(map[string]any)
		if data["name"] != "Alice" || data["email"] != "alice@example.com" {
			t.Fatalf("getForm data = %v", data)
		}
		if int64(body["finalizedAt"].(float64)) <= 0 {
			t.Fatalf("getForm finalizedAt = %v", body["finalizedAt"])
		}
	}

	// Room endpoint reports finalized.
	status, body, raw = app.do(http.MethodGet, "/api/rooms/"+created.Room.ID+"?share="+url.QueryEscape(viewer), nil)
	if status != http.StatusOK || body["finalized"] != true {
		t.Fatalf("room finalized response = %d %s", status, raw)
	}

	// SPA fallback serves index.html with HTML content type, static assets still work.
	status, _, raw = app.do(http.MethodGet, "/s/"+created.Room.ID+"?share="+url.QueryEscape(editor), nil)
	if status != http.StatusOK || !strings.Contains(raw, "collab-index") {
		t.Fatalf("SPA fallback = %d %q", status, raw)
	}
	req, _ := http.NewRequest(http.MethodGet, app.server.URL+"/s/"+created.Room.ID, nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("SPA request: %v", err)
	}
	res.Body.Close()
	if ct := res.Header.Get("content-type"); !strings.Contains(ct, "text/html") {
		t.Fatalf("SPA content-type = %q", ct)
	}
	status, _, raw = app.do(http.MethodGet, "/app.js", nil)
	if status != http.StatusOK || !strings.Contains(raw, "collab") {
		t.Fatalf("static asset = %d %q", status, raw)
	}
	status, body, raw = app.do(http.MethodGet, "/api/unknown", nil)
	if status != http.StatusNotFound {
		t.Fatalf("unknown api = %d %s, want 404", status, raw)
	}
	if body["error"] != "not found" {
		t.Fatalf("unknown api body = %s", raw)
	}
}

func (a *testApp) uploadMultipart(roomID, share, filename, contentType, uploadedBy string, data []byte) (int, map[string]any, string) {
	a.t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	if err := writer.WriteField("share", share); err != nil {
		a.t.Fatalf("write share field: %v", err)
	}
	if uploadedBy != "" {
		if err := writer.WriteField("uploadedBy", uploadedBy); err != nil {
			a.t.Fatalf("write uploadedBy field: %v", err)
		}
	}
	header := textproto.MIMEHeader{}
	header.Set("Content-Disposition", `form-data; name="file"; filename="`+strings.ReplaceAll(filename, `"`, `\"`)+`"`)
	if contentType != "" {
		header.Set("Content-Type", contentType)
	}
	part, err := writer.CreatePart(header)
	if err != nil {
		a.t.Fatalf("create file part: %v", err)
	}
	if _, err := part.Write(data); err != nil {
		a.t.Fatalf("write file part: %v", err)
	}
	if err := writer.Close(); err != nil {
		a.t.Fatalf("close multipart: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, a.server.URL+"/api/rooms/"+roomID+"/files", &buf)
	if err != nil {
		a.t.Fatalf("new upload request: %v", err)
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		a.t.Fatalf("upload request: %v", err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		a.t.Fatalf("read upload response: %v", err)
	}
	var parsed map[string]any
	_ = json.Unmarshal(raw, &parsed)
	return res.StatusCode, parsed, string(raw)
}

func (a *testApp) getFile(roomID, fileID, share, inline string) (*http.Response, []byte) {
	a.t.Helper()
	qs := url.Values{"share": {share}}
	if inline != "" {
		qs.Set("inline", inline)
	}
	res, err := http.Get(a.server.URL + "/api/rooms/" + roomID + "/files/" + fileID + "?" + qs.Encode())
	if err != nil {
		a.t.Fatalf("get file: %v", err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		a.t.Fatalf("read file response: %v", err)
	}
	return res, raw
}

func uploadCount(t *testing.T, dir string) int {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0
		}
		t.Fatalf("read upload dir: %v", err)
	}
	return len(entries)
}

func TestUploadListDownloadDelete(t *testing.T) {
	app := newTestApp(t)
	created, editor, viewer := app.createRoom("Uploads")
	roomID := created.Room.ID

	// Upload as editor with a messy filename and explicit uploader.
	status, body, raw := app.uploadMultipart(roomID, editor, "../../notes\\bad name.txt", "text/plain; charset=utf-8", "Alice", []byte("hello upload"))
	if status != http.StatusCreated {
		t.Fatalf("upload status = %d body=%s", status, raw)
	}
	fileObj, _ := body["file"].(map[string]any)
	if fileObj == nil {
		t.Fatalf("upload missing file: %s", raw)
	}
	fileID, _ := fileObj["id"].(string)
	if fileID == "" {
		t.Fatalf("upload missing id: %s", raw)
	}
	if fileObj["roomId"] != roomID {
		t.Fatalf("upload roomId = %v", fileObj["roomId"])
	}
	if fileObj["name"] != "bad name.txt" {
		t.Fatalf("sanitized name = %q, want bad name.txt", fileObj["name"])
	}
	if fileObj["mime"] != "text/plain" {
		t.Fatalf("mime = %v, want text/plain", fileObj["mime"])
	}
	if int64(fileObj["size"].(float64)) != int64(len("hello upload")) {
		t.Fatalf("size = %v", fileObj["size"])
	}
	if fileObj["uploadedBy"] != "Alice" {
		t.Fatalf("uploadedBy = %v", fileObj["uploadedBy"])
	}
	if int64(fileObj["createdAt"].(float64)) <= 0 {
		t.Fatalf("createdAt = %v", fileObj["createdAt"])
	}
	if _, leaked := fileObj["storedName"]; leaked {
		t.Fatalf("stored name leaked in metadata: %s", raw)
	}
	if got := uploadCount(t, app.uploadDir); got != 1 {
		t.Fatalf("upload dir file count = %d, want 1", got)
	}

	// Second upload defaults uploader to Guest and gets detected mime.
	status, body, raw = app.uploadMultipart(roomID, editor, "second.bin", "application/octet-stream", "", []byte("%PDF-1.4 tiny"))
	if status != http.StatusCreated {
		t.Fatalf("second upload status = %d body=%s", status, raw)
	}
	second := body["file"].(map[string]any)
	if second["uploadedBy"] != "Guest" {
		t.Fatalf("default uploadedBy = %v, want Guest", second["uploadedBy"])
	}
	if second["mime"] != "application/pdf" {
		t.Fatalf("sniffed mime = %v, want application/pdf", second["mime"])
	}
	secondID := second["id"].(string)

	// List visible to editor and viewer, newest first, metadata only.
	for _, share := range []string{editor, viewer} {
		status, body, raw = app.do(http.MethodGet, "/api/rooms/"+roomID+"/files?share="+url.QueryEscape(share), nil)
		if status != http.StatusOK {
			t.Fatalf("list files status = %d body=%s", status, raw)
		}
		files, _ := body["files"].([]any)
		if len(files) != 2 {
			t.Fatalf("list files len = %d body=%s", len(files), raw)
		}
		first := files[0].(map[string]any)
		if first["id"] != secondID {
			t.Fatalf("list not newest first: %v", files)
		}
		if _, leaked := first["storedName"]; leaked {
			t.Fatalf("list leaked storedName: %s", raw)
		}
	}

	// Viewer can download bytes; default disposition is attachment.
	res, data := app.getFile(roomID, fileID, viewer, "")
	if res.StatusCode != http.StatusOK || string(data) != "hello upload" {
		t.Fatalf("download = %d %q", res.StatusCode, data)
	}
	if res.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("nosniff header = %q", res.Header.Get("X-Content-Type-Options"))
	}
	if res.Header.Get("Cache-Control") != "private, max-age=0" {
		t.Fatalf("cache-control = %q", res.Header.Get("Cache-Control"))
	}
	if !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment;") ||
		!strings.Contains(res.Header.Get("Content-Disposition"), "filename*=UTF-8''bad%20name.txt") {
		t.Fatalf("attachment disposition = %q", res.Header.Get("Content-Disposition"))
	}

	// Safe inline text uses inline disposition and is served with nosniff.
	res, data = app.getFile(roomID, fileID, viewer, "1")
	if res.StatusCode != http.StatusOK || string(data) != "hello upload" {
		t.Fatalf("inline download = %d %q", res.StatusCode, data)
	}
	if !strings.HasPrefix(res.Header.Get("Content-Disposition"), "inline;") {
		t.Fatalf("inline disposition = %q", res.Header.Get("Content-Disposition"))
	}
	if !strings.Contains(res.Header.Get("Content-Type"), "text/plain") {
		t.Fatalf("inline content-type = %q", res.Header.Get("Content-Type"))
	}

	// Unsafe HTML/SVG are never inlined even with inline=1.
	status, body, raw = app.uploadMultipart(roomID, editor, "xss.html", "text/html", "Alice", []byte("<script>alert(1)</script>"))
	if status != http.StatusCreated {
		t.Fatalf("html upload status = %d body=%s", status, raw)
	}
	htmlID := body["file"].(map[string]any)["id"].(string)
	res, _ = app.getFile(roomID, htmlID, viewer, "1")
	if !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment;") {
		t.Fatalf("html inline disposition = %q", res.Header.Get("Content-Disposition"))
	}
	status, body, raw = app.uploadMultipart(roomID, editor, "image.svg", "image/svg+xml", "Alice", []byte("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"))
	if status != http.StatusCreated {
		t.Fatalf("svg upload status = %d body=%s", status, raw)
	}
	svgID := body["file"].(map[string]any)["id"].(string)
	res, _ = app.getFile(roomID, svgID, viewer, "1")
	if !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment;") {
		t.Fatalf("svg inline disposition = %q", res.Header.Get("Content-Disposition"))
	}

	// Invalid shares and wrong room/file IDs.
	if status, _, raw = app.uploadMultipart(roomID, "bad-share", "a.txt", "text/plain", "Alice", []byte("x")); status != http.StatusForbidden {
		t.Fatalf("invalid share upload = %d body=%s, want 403", status, raw)
	}
	if status, _, raw = app.uploadMultipart(roomID, viewer, "a.txt", "text/plain", "Alice", []byte("x")); status != http.StatusForbidden {
		t.Fatalf("viewer upload = %d body=%s, want 403", status, raw)
	}
	if status, _, raw = app.do(http.MethodGet, "/api/rooms/"+roomID+"/files?share=bad", nil); status != http.StatusForbidden {
		t.Fatalf("invalid share list = %d body=%s, want 403", status, raw)
	}
	if status, _, raw = app.do(http.MethodGet, "/api/rooms/bad%20id/files?share="+url.QueryEscape(editor), nil); status != http.StatusBadRequest {
		t.Fatalf("invalid room list = %d body=%s, want 400", status, raw)
	}
	if status, _, raw = app.do(http.MethodGet, "/api/rooms/doesnotexist123/files?share="+url.QueryEscape(editor), nil); status != http.StatusForbidden {
		t.Fatalf("unknown room list = %d body=%s, want 403", status, raw)
	}
	status, body, raw = app.do(http.MethodGet, "/api/rooms/"+roomID+"/files/missing-file?share="+url.QueryEscape(viewer), nil)
	if status != http.StatusNotFound || body["error"] == nil {
		t.Fatalf("missing file download = %d body=%s, want 404 JSON", status, raw)
	}
	other, otherEditor, _ := app.createRoom("Other room")
	res, _ = app.getFile(other.Room.ID, fileID, otherEditor, "")
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-room download status = %d, want 404", res.StatusCode)
	}

	// Empty filename and zero-byte file are rejected.
	if status, _, raw = app.uploadMultipart(roomID, editor, "empty.txt", "text/plain", "Alice", nil); status != http.StatusBadRequest {
		t.Fatalf("empty file upload = %d body=%s, want 400", status, raw)
	}
	if status, _, raw = app.uploadMultipart(roomID, editor, "", "text/plain", "Alice", []byte("x")); status != http.StatusBadRequest {
		t.Fatalf("missing filename upload = %d body=%s, want 400", status, raw)
	}

	// Viewer cannot delete.
	if status, _, raw = app.do(http.MethodDelete, "/api/rooms/"+roomID+"/files/"+fileID+"?share="+url.QueryEscape(viewer), nil); status != http.StatusForbidden {
		t.Fatalf("viewer delete = %d body=%s, want 403", status, raw)
	}

	// Editor delete removes DB row and stored file.
	beforeDelete := uploadCount(t, app.uploadDir)
	status, body, raw = app.do(http.MethodDelete, "/api/rooms/"+roomID+"/files/"+fileID+"?share="+url.QueryEscape(editor), nil)
	if status != http.StatusOK || body["ok"] != true {
		t.Fatalf("editor delete = %d body=%s", status, raw)
	}
	if got := uploadCount(t, app.uploadDir); got != beforeDelete-1 {
		t.Fatalf("upload dir count after delete = %d, want %d", got, beforeDelete-1)
	}
	if status, _, raw = app.do(http.MethodDelete, "/api/rooms/"+roomID+"/files/"+fileID+"?share="+url.QueryEscape(editor), nil); status != http.StatusNotFound {
		t.Fatalf("repeat delete = %d body=%s, want 404", status, raw)
	}
	res, _ = app.getFile(roomID, fileID, viewer, "")
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("download after delete = %d, want 404", res.StatusCode)
	}
	status, body, raw = app.do(http.MethodGet, "/api/rooms/"+roomID+"/files?share="+url.QueryEscape(viewer), nil)
	if status != http.StatusOK {
		t.Fatalf("list after delete = %d body=%s", status, raw)
	}
	files, _ := body["files"].([]any)
	if len(files) != 3 {
		t.Fatalf("list after delete len = %d body=%s", len(files), raw)
	}
	for _, entry := range files {
		if entry.(map[string]any)["id"] == fileID {
			t.Fatalf("deleted file still listed: %s", raw)
		}
	}
}

func TestUploadOversizeAndSanitize(t *testing.T) {
	app := newTestApp(t)
	created, editor, _ := app.createRoom("Oversize")
	roomID := created.Room.ID

	oversize := bytes.Repeat([]byte("a"), maxUploadSize+1)
	status, body, raw := app.uploadMultipart(roomID, editor, "big.txt", "text/plain", "Alice", oversize)
	if status != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize upload = %d body=%s, want 413", status, raw)
	}
	if msg, _ := body["error"].(string); msg == "" {
		t.Fatalf("oversize body missing error: %s", raw)
	}
	if got := uploadCount(t, app.uploadDir); got != 0 {
		t.Fatalf("oversize upload left %d files", got)
	}

	cases := map[string]string{
		"../../etc/passwd":  "passwd",
		"a\\b\\c.txt":       "c.txt",
		"  ":                "file",
		"":                  "file",
		"bad\x00name\n.txt": "badname.txt",
		"..":                "file",
	}
	for input, want := range cases {
		if got := sanitizeFilename(input); got != want {
			t.Fatalf("sanitizeFilename(%q) = %q, want %q", input, got, want)
		}
	}
}
