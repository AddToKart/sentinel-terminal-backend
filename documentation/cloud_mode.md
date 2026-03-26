# Cloud Mode — Implementation Plan

## Overview

Cloud Mode is a new operational mode for the Sentinel desktop application that delegates all terminal, session, and workspace execution to a remote server instead of the local machine. The existing local mode — powered by the embedded Rust backend inside the Tauri app — is preserved completely and continues to function as the default. Cloud Mode is an opt-in, per-workspace configuration that unlocks persistent sessions, cloud-hosted repositories, and long-running agent tasks that survive beyond the lifespan of any single client connection.

This server is a **personal server** — it runs for one person only. There is no multi-tenancy, no user accounts, no access controls between users. You own the server, you are the only one connecting to it.

This document defines the full plan for building the `sentinel-terminal-backend` server and the corresponding Cloud Mode integration in the Sentinel frontend.

---

## Goals

The backend server must be a production-grade service that can be self-hosted on any Linux VPS, cloud VM, or container runtime. It must maintain session state independently of any client connection. When a user closes Sentinel, reopens it an hour later, and reconnects to the same workspace, everything — the running terminal, the agent task in progress, the file diffs accumulating in the sandbox — must be exactly as they left it.

The Sentinel frontend must be able to switch between Local Mode and Cloud Mode without the user experiencing any meaningful change in the interface. The same workspace tiles, the same terminal renderer, the same diff viewer — only the source of the data changes.

---

## Core Concepts

### Local Mode vs Cloud Mode

Local Mode is the current state of Sentinel. The Tauri app bundles its own Rust backend. Everything executes on the user's machine. Nothing in the current codebase is modified by this project.

Cloud Mode is a new connection target. When a workspace is configured in Cloud Mode, the Sentinel frontend opens a persistent WebSocket connection to the remote `sentinel-terminal-backend` server and issues all commands through that connection rather than through local Tauri IPC. The server owns the PTY sessions, the sandboxes, the git worktrees, and the SQLite state for that user.

A single Sentinel instance can have workspaces in both modes simultaneously. The mode is stored per workspace.

### Session Persistence

This is the defining difference between the cloud backend and the local embedded backend. On a local machine, PTY sessions are tied to the Tauri process. If the app closes, sessions close. On the cloud backend, PTY sessions are owned by the server process. Client connections are separate from session lifecycle. A session that has no connected clients is simply in a "disconnected" state — it continues running, accumulating output to a scrollback buffer, until a client reconnects or the session is explicitly closed.

This enables:
- Long-running agent tasks that take hours without requiring the user to stay online
- Reconnecting from a different network or machine and resuming exactly where the session left off
- Monitoring sessions passively without an active input connection

### Cloud Repositories

In Local Mode, a workspace is tied to a directory on the user's machine. In Cloud Mode, the repository lives on the server. The server handles cloning, fetching, branch management, and the creation of sandboxes or worktrees from the server-side checkout. The user's local machine never touches the repository files. It only receives terminal output and diff summaries streamed over the WebSocket connection.

### Access Control

The server is single-user. There are no user accounts and no resource scoping between users. Access is controlled by a single shared secret — a key you configure on the server and enter once in Sentinel's settings. Any client that has this key can connect and access everything. If you want to revoke access, you rotate the key.

---

## Feature Plan

### 1. Authentication and Connection Management

The server uses a single shared secret key for access control. You set the key once in the server's environment configuration. The Sentinel desktop app stores this key in its cloud connection settings and presents it on every WebSocket connection. If the key does not match, the connection is rejected immediately.

There are no user accounts, no token management UI, no expiry logic. If the key leaks or you want to cycle it, you update the environment variable and restart the server, then update the key in Sentinel's settings.

The server must handle multiple simultaneous connections gracefully. If you have two Sentinel windows open and both connect to the same session, they both receive all terminal output and either can send input. This exists because you might be working from two machines at once, not because multiple people are sharing the server.

Connection drops must be handled transparently. If a WebSocket connection closes unexpectedly, the server keeps all sessions running. When the client reconnects, it requests to resume and the server replays buffered output from the point of disconnection.

### 2. PTY Session Lifecycle

The server manages a pool of PTY sessions that outlive individual client connections. Each session is identified by a stable ID that persists in the SQLite database. Sessions have a lifecycle:

A session is created when the user deploys an agent or opens a terminal in Cloud Mode. The PTY process starts, its PID is recorded, and output begins streaming to any connected clients. If all clients disconnect, the session transitions to a "disconnected" state but the PTY process keeps running. When a client reconnects and resumes the session, output buffered during the disconnected period is replayed. A session is only terminated when the user explicitly closes it from the Sentinel UI or when the PTY process exits on its own.

The server must handle PTY process crashes gracefully — detecting when a PTY dies unexpectedly, updating the session status, and notifying any connected clients.

Session metadata — current working directory, shell, creation time, last active time, exit code if applicable — must be persisted in SQLite so it survives server restarts.

### 3. Cloud Repository Management

The server maintains a dedicated directory for cloned repositories. When a user creates a workspace in Cloud Mode and provides a repository URL, the server clones it into this directory. The clone is reused across sessions — multiple workspaces pointing to the same repo share a single base clone, which is kept up to date via `git fetch`.

For workspace isolation, the server applies the same strategies as the local Tauri backend:

In Sandbox strategy, the server creates a full copy of the repository directory in a per-session sandbox location. The agent's PTY session runs inside this copy. All file modifications stay inside the sandbox until the user reviews and applies them.

In Git Worktree strategy, the server creates a `git worktree` for the session's branch. The agent works directly against the worktree. Changes are committed to the branch and can be pushed to the remote without affecting the main checkout.

The server tracks which sessions are using which repositories and sandbox directories, preventing concurrent modifications from creating conflicts.

### 4. File Change Tracking and Diff Streaming

The server watches the filesystem inside each active sandbox or worktree using a recursive file watcher. When files are created, modified, or deleted by an agent, the server computes a structured diff between the changed state and the base repository state. These diffs are streamed to connected clients in real time so the Sentinel frontend can show the same diff view that currently works in local mode.

When a user clicks "Apply Changes" in Cloud Mode, the server handles the merge operation server-side — applying the sandbox's file changes to the base repository checkout — and reports the result back to the client.

Diff data is also persisted in SQLite so it can be retrieved by a client that connects after changes have already accumulated.

### 5. Telemetry and Process Monitoring

The server polls resource usage for all active PTY sessions at a configurable interval. CPU percentage, memory usage, and process uptime are computed for each session's PTY process and its child processes. These metrics are broadcast to all connected clients observing the relevant sessions.

Because sessions run continuously, telemetry should also be stored historically in SQLite so users can see a usage timeline for a session even if they were disconnected during part of it.

### 6. Shell Integration

The server injects the same shell integration hooks used by the local backend. These hooks report CWD changes and command history back to the server process, which then emits structured events to connected clients. This is how Sentinel knows where the terminal's current working directory is, which is used to label terminal tabs and provide context in the diff viewer.

### 7. Multi-Client Session Sharing

When a user connects to a session that already has an active client connection, the new connection joins as a secondary observer. Both connections receive all terminal output events. Input from either connection is written to the PTY stdin — both clients can type into the same terminal.

This is the foundation for the future collaboration use case, but even without a collaboration UI, it enables monitoring the same session from two machines without conflict.

---

## Integration with the Sentinel Frontend

The Sentinel desktop app needs a Cloud Mode connection layer. This layer sits alongside the existing local Tauri IPC and activates only for workspaces configured in Cloud Mode.

### Connection Settings

A new "Cloud Connection" section in Sentinel's settings allows the user to enter the server URL and their personal access token. The connection can be tested before saving. Once configured, any workspace can be switched to Cloud Mode from its settings.

### Per-Workspace Mode Selection

When creating a new workspace, the user sees a mode selection: Local or Cloud. Local is the default. Selecting Cloud requires an active cloud connection configured in settings. The mode is saved with the workspace and persists across app restarts.

### Transparent Command Routing

The frontend already issues commands through a typed interface to get terminal output, create sessions, resize PTYs, etc. In Cloud Mode, this interface routes commands through the WebSocket client to the remote server instead of through the Tauri IPC bridge. The terminal renderer, session tiles, diff viewer, and all other UI components have no awareness of which routing path is in use.

### Reconnection and State Recovery

When the Sentinel app starts and finds workspaces in Cloud Mode, it attempts to reconnect to the server immediately. For each workspace, it queries the server for the current state of all sessions — which are running, which have accumulated output, which have pending diffs. The frontend restores its local state from this query and resumes streaming output from the current buffer position.

---

## Deployment Model

The `sentinel-terminal-backend` server is designed to be self-hosted on hardware you control. There is no central Sentinel-operated cloud. You pick the machine, you run the server, you own everything on it.

The server is packaged as a Node.js application. Deployment targets:

A basic Linux VM or VPS is the primary target. Install Node.js, clone the backend repository, set four environment variables, and start the process. A process manager keeps it running continuously and restarts it on failure. The whole setup should take under fifteen minutes.

A Docker container is the secondary target. The server is fully containerizable with a single configuration file. Repository checkouts and SQLite data are stored in mounted volumes so they persist across container restarts and image updates.

The server should expose only the WebSocket port. All external access should go through a reverse proxy that handles TLS termination so the connection between your machine and the server is always encrypted in transit.

---

## Implementation Phases

### Phase 1 — Core Server Foundation

Set up the Fastify server with WebSocket support. Implement token-based authentication and connection scoping. Build the PTY session pool with persistent session state backed by SQLite. Implement the basic command and event protocol for creating terminals, writing input, resizing, and receiving output. Implement session reconnection with scrollback replay. Deploy a working instance that a manually configured Sentinel client can connect to and use for basic terminal operations.

### Phase 2 — Repository and Workspace Management

Implement the cloud repository manager — cloning, fetching, branch tracking. Implement the sandbox and worktree workspace strategies against server-side repository checkouts. Implement the filesystem watcher and diff streaming pipeline. Connect the full workspace lifecycle — create, deploy agent, track changes, stream diffs, apply changes — over the cloud transport. Validate that the Sentinel frontend's existing diff viewer and "Apply Changes" workflow works identically in Cloud Mode.

### Phase 3 — Telemetry, Shell Integration, and Monitoring

Implement shell integration hook injection and CWD tracking over the cloud connection. Implement telemetry polling and broadcasting with historical storage. Implement multi-client session sharing so two Sentinel windows can observe the same session simultaneously. Add a server health endpoint so the Sentinel connection settings UI can show server status, uptime, and active session counts at a glance.

### Phase 4 — Production Hardening and Deployment

Write deployment documentation for VPS and Docker targets. Implement structured logging for operator visibility into server activity. Implement graceful shutdown — draining active connections, checkpointing PTY buffers, closing SQLite cleanly. Add configurable session timeout — automatically closing sessions that have been disconnected for longer than a configured threshold. Package the server for easy installation and first-run setup.

---

## Out of Scope for This Plan

The swarm orchestration system (multi-agent coordination, mailboxes, task routing) is documented separately and is independent of this backend. The cloud backend's PTY infrastructure will be reused by future swarm sessions, but the swarm feature itself is not part of this plan.

No centrally-hosted Sentinel cloud service is in scope. The server is always self-hosted.

No multi-user or team access is in scope. This is a personal server. One person, one key, full access.

No browser-based frontend is in scope. Sentinel remains a desktop application. The backend serves exactly one type of client: the Sentinel Tauri app.
