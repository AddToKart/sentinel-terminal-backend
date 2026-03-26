# Sentinel Terminal Backend

Fastify + WebSocket + SQLite backend for Sentinel Cloud Mode.

## Implemented Foundation

- Single-key authentication for HTTP and WebSocket access
- Fastify server with `/health` and `/ws`
- Persistent SQLite metadata for workspaces, sessions, and output chunks
- PTY session lifecycle with `node-pty`
- Multi-client session attachment and live output fan-out
- Scrollback replay from SQLite after reconnect
- Basic cloud workspace creation and optional repository cloning
- Graceful session state checkpointing on shutdown

## Planned Next Layers

- Sandbox and git worktree strategies per cloud session
- File watchers and diff streaming
- Telemetry polling and historical metrics
- Shell integration hooks and CWD tracking
- Deployment packaging for Docker and VPS

## Environment

Copy `.env.example` to `.env` and set at least:

- `SENTINEL_SERVER_KEY`
- `SENTINEL_HOST`
- `SENTINEL_PORT`
- `SENTINEL_DATA_DIR`
- `SENTINEL_DEFAULT_SHELL`

## Development

```bash
npm install
npm run dev
```

Or with Bun:

```bash
bun install
bun run dev
```

## WebSocket Protocol

Clients connect to `/ws` and authenticate with either:

- `x-sentinel-key: <key>`
- `Authorization: Bearer <key>`
- `?token=<key>`

Supported commands:

- `workspace.list`
- `workspace.create`
- `workspace.sync`
- `session.list`
- `session.create`
- `session.attach`
- `session.input`
- `session.resize`
- `session.close`

The server emits:

- `server.ready`
- `response`
- `workspace.updated`
- `session.state`
- `session.output`
- `session.replay`
