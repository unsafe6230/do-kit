# Collaborative example

Full-featured showcase/reference app: Go API server + SQLite + Vite/Vue 3/TypeScript frontend, backed by the do-kit durable object. For a small first read, start with [`../minimal`](../minimal/README.md).

## Reading guide

This example is intentionally feature-complete; read it by feature rather than top to bottom.

Backend (Go, `package main`):

| File | Responsibility |
| --- | --- |
| `main.go` | entrypoint and routes |
| `server.go` | shared types, JSON/HTTP helpers, share-token role lookup |
| `rooms.go` | room creation, ticket minting, WebSocket URL |
| `forms.go` | form finalize/read |
| `files.go` | upload/list/download/delete |
| `store.go` | SQLite schema and open |
| `web.go` | SPA fallback |

Frontend (`web/src/`):

| File | Responsibility |
| --- | --- |
| `lib/gateway.ts` | WebSocket connection, requests, reconnect |
| `lib/stream.ts` | stream subscribe/log/event and compaction |
| `lib/presence.ts` | ephemeral presence state |
| `lib/form.ts`, `chat.ts`, `files.ts`, `yjs.ts` | per-feature data adapters |
| `components/RoomShell.vue` | layout, navigation, share/profile |
| `components/FormPanel.vue`, `CodePanel.vue`, `TextPanel.vue`, `ChatPanel.vue`, `FilesPanel.vue` | feature panels |

## What it demonstrates

- Rooms with editor/viewer share links, presence, follow mode, activity feed, and profile editing.
- **Form**: collaborative KV draft fields with per-field attribution, local undo/redo, export, and SQLite-backed finalize (idempotent, editors only, viewers read-only) — plus an embedded **Attachments** section for shared room files (15 MiB per file) stored on the Go server filesystem with SQLite metadata; live list refresh via the generic gateway `files` stream channel; list, download, safe inline preview (images, PDF, plain text — never SVG/HTML), and editor-only upload/delete. Viewers can list and download only.
- **Chat**: persistent room chat over a gateway stream.
- **Code**: CodeMirror 6 + Yjs multi-file editor (`main.ts`, `notes.md`, `data.json`) with local undo/redo, file presence, follow, copy/download.
- **Text**: TipTap + Yjs rich text with local undo/redo, formatting toolbar, HTML copy/export.
- Read-only enforcement for viewers across all panels, plus late-join/reload state restoration.

## Architecture and gateway data mapping

Everything for a room lives under the gateway key `room:<roomId>`:

| Data | Gateway mechanism | Key/channel |
| --- | --- | --- |
| Room metadata, share tokens, finalized form | SQLite (`rooms`, `shares`, `forms` tables) in the Go server | `rooms.id`, `shares.token_hash` (SHA-256), `forms.room_id` |
| Shared files (Form panel Attachments section) | SQLite metadata (`uploads` table) + bytes on the Go server filesystem (`UPLOAD_DIR`) | `uploads.room_id`, random stored filename; gateway stream `files` |
| Form draft fields and status | Durable object KV | `form:f:<field>`, `form:meta` |
| Chat history | Durable object stream | `chat` |
| Code files | Durable object streams + Yjs updates | `code:main.ts`, `code:notes.md`, `code:data.json` |
| Rich text document | Durable object stream + Yjs updates | `doc:main` |
| Presence, active tab/file, cursors, field focus | Durable object ephemeral state | `state.set` (`user`, `active`, `file`, `field`, `typing`, `awareness`) |
| File-list refresh events (Attachments section) | Durable object stream (browser pub events) | `files` (`{action: "uploaded"|"deleted", id}`) |

The Go server serves the built SPA and API; the browser connects directly to the gateway WebSocket using short-lived HMAC tickets minted by the Go server (`k`, `e`, `n`, optional `r: "viewer"`).

### Attachments / Files API

Binary uploads go directly to the Go app server (not through gateway KV/stream payloads), which enforces a 15 MiB per-file limit:

- `POST /api/rooms/{room}/files` — multipart fields `share`, `uploadedBy` (optional, defaults to `Guest`), `file`; editors only, returns `201 {file}`.
- `GET /api/rooms/{room}/files?share=...` — list file metadata newest first for editors and viewers.
- `GET /api/rooms/{room}/files/{id}?share=...&inline=1` — download bytes (`inline=1` only previews safe types: PNG/JPEG/GIF/WebP, PDF, `text/plain`; SVG/HTML always download as attachments).
- `DELETE /api/rooms/{room}/files/{id}?share=...` — editors only; removes metadata and stored bytes, returns `{ok: true}`.

Attachments are managed inside the Form panel (no separate Files tab). After uploads/deletes the client publishes a best-effort event to the gateway `files` stream so other clients refresh their list via the API; SQLite/filesystem remain the source of truth.

## Run

Gateway (already on `:8787` by default):

```sh
bun run dev
```

Go app server (serves the built SPA and API):

```sh
cd examples/collaborative
go run .
# http://127.0.0.1:3000
```

Frontend dev server (proxies `/api` to `http://127.0.0.1:3000`):

```sh
cd examples/collaborative/web
bun install
bun run dev
# http://127.0.0.1:5173
```

Build the frontend:

```sh
cd examples/collaborative/web
bun run build
# output: web/dist
```

## Tests

Web unit tests (32 tests) and typecheck:

```sh
cd examples/collaborative/web
bun run typecheck
bun test
```

Go tests (httptest + temporary SQLite DB):

```sh
cd examples/collaborative
go test ./...
go vet ./...
```

Browser E2E smoke (requires gateway on `:8787` and a built `web/dist`):

```sh
cd examples/collaborative
bun e2e/smoke.mjs
```

The smoke test self-manages the Go app server (temporary SQLite DB, cleaned up on exit) on `E2E_PORT`/`3000`/`5173` (whichever is free and allowed by the gateway's `ALLOWED_ORIGINS`). It uses the global `playwright` package with the **system Google Chrome** (`channel: "chrome"`); do not run `playwright install` and keep `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `DO_KIT_URL` | `http://127.0.0.1:8787` | Gateway base URL |
| `DO_WS_SECRET` | `dev-ws-ticket-secret` | HMAC secret shared with gateway `WS_TICKET_SECRET` |
| `ADDR` | `127.0.0.1:3000` | Go app listen address |
| `WEB_DIR` | `web/dist` | Built SPA directory |
| `MAIN_DB` | `/tmp/collab-demo.db` | SQLite database path |
| `UPLOAD_DIR` | `/tmp/collab-uploads` | Directory for uploaded file bytes (created at startup) |
| `E2E_PORT` | unset | Optional preferred port for `bun e2e/smoke.mjs` |

## Share token and role model

- Room links use `/s/<room>?share=<token>`. Editor tokens can edit shared content, finalize the form, and publish stream updates; viewer tokens are read-only and enforced both in the UI and at the gateway WebSocket role.
- Share tokens are stored in SQLite as SHA-256 hashes only. The plaintext tokens are returned once when the room is created; the browser may cache the editor/viewer links in `localStorage`.
- Finalization writes the record to SQLite; existing records are never overwritten (`created: false` returns the original record). Viewers get `403` on finalize.
- Viewers also get `403` on file upload/delete; they can list and download shared files.
- `GET /health` returns `{ "ok": true }`.
