# Sources

Last verified: 2026-12-25. Prefer official docs if behavior may have changed.

Project repository: https://github.com/unsafe6230/do-kit

## Cloudflare Durable Objects docs

- Overview: https://developers.cloudflare.com/durable-objects/
- Limits: https://developers.cloudflare.com/durable-objects/platform/limits/
- Best practices index: https://developers.cloudflare.com/durable-objects/best-practices/
- Rules of Durable Objects: https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
- Architecture guidance: https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/
- Architecture examples: https://developers.cloudflare.com/durable-objects/best-practices/architecture-examples/
- Access storage / SQLite: https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/
- SQLite storage API: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
- WebSockets: https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- Alarms: https://developers.cloudflare.com/durable-objects/api/alarms/
- In-memory state: https://developers.cloudflare.com/durable-objects/reference/in-memory-state/
- Automatic retries: https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/
- Error handling: https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
- Durable Object state API: https://developers.cloudflare.com/durable-objects/api/state/

## workerd

- Repository / README: https://github.com/cloudflare/workerd
- Cap'n Proto config: https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp
- Container image docs: https://github.com/cloudflare/workerd/blob/main/docker/README.md
- Kubernetes cluster sample: https://github.com/cloudflare/workerd/blob/main/samples/kubernetes/README.md
- systemd: https://github.com/cloudflare/workerd/blob/main/docs/systemd.md
- Development/build: https://github.com/cloudflare/workerd/blob/main/docs/development.md
- Open-source launch background: https://blog.cloudflare.com/workerd-open-source-workers-runtime/

## Talks and videos

Only the public links below are required; captions are not bundled with this skill.

- Why modern software engineering needs Durable Objects (Cloudflare Connect 2026) — https://www.youtube.com/watch?v=75jxhU6z3ho
  - DO model, AI traffic/agents, pitfalls: hot singleton, placement, hibernation, memory reset, new pending I/O/shutdown/rolling deploy/retry features.
- Self-hosting Durable Objects (Cloudflare Connect 2026) — https://www.youtube.com/watch?v=1MAbxxGnsDk
  - DO as primitive, SQLite per object, R2/S3-backed self-host/cluster, Deno/celld + workerd direction.
- How Durable Objects and D1 Work: A Deep Dive with Cloudflare's Josh Howard — https://www.youtube.com/watch?v=C5-741uQPVU
  - Input/output gates, storage relay/durability, placement, D1 vs DO, platform internals and limits.
- Self-hosted durable objects are pretty interesting! (Academind) — https://www.youtube.com/watch?v=G-v1hkQ8Sf8
  - Practical self-host demo from the celld era; useful for cost/control tradeoffs, but celld is historical—workerd now owns self-host DO clustering.
- Durable Objects Finally Make Sense (Cloudflare Developers) — https://www.youtube.com/watch?v=k4UXEfZf3sc
  - Compact walkthrough of DO + SQLite + hibernatable WebSockets.
- Building Real-Time Applications with Cloudflare Durable Objects (James Eastham) — https://www.youtube.com/watch?v=zDo3qbikeLo
  - Real-time WebSocket/alarm/broadcast patterns and limits.
- Building durable agents with Durable Objects (Cloudflare Connect 2026) — https://www.youtube.com/watch?v=VBsqp3NutAE
- 100 billion profiles, one early bet on Cloudflare Durable Objects (Connect 2026) — https://www.youtube.com/watch?v=ssN10zMaXkk
