# Examples

- [`minimal/`](minimal/README.md) — start here. The smallest useful app: a small Go server mints a WebSocket ticket and a static page adds shared chat + presence. No build step.
- [`collaborative/`](collaborative/README.md) — full-featured showcase/reference app: forms, files, code editor, rich text, chat, presence, undo, and share links. Larger by design; read its reading guide before diving into the code.

Both examples expect the gateway on `http://127.0.0.1:8787` and use `WS_TICKET_SECRET` from `.dev.vars`. See each example's README for run commands.
