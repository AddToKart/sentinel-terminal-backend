import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { spawn, type IPty } from "node-pty";

import type { BackendConfig } from "../config.js";
import { SentinelDatabase } from "../db/database.js";
import type {
  OutputChunk,
  SessionCreateInput,
  SessionEntity,
  SessionStatus,
  WorkspaceEntity,
} from "../domain/types.js";
import type { ServerMessage } from "../protocol/messages.js";
import { WorkspaceService } from "./workspace-service.js";

interface SessionRuntime {
  pty: IPty;
  session: SessionEntity;
  clients: Map<string, ClientSink>;
  bufferBytes: number;
  bufferChunks: OutputChunk[];
  explicitClose: boolean;
  workspacePath: string;
  branchName: string | null;
}

type ClientSink = (message: ServerMessage) => void;

function nowIso(): string {
  return new Date().toISOString();
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function defaultLabel(kind: SessionEntity["kind"], sequence: number): string {
  return kind === "agent" ? `Agent ${sequence}` : `Terminal ${sequence}`;
}

function statusFromExit(exitCode: number | undefined): SessionStatus {
  return exitCode === 0 ? "closed" : "error";
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "session"
  );
}

function ensureDirectory(targetPath: string): void {
  fs.mkdirSync(targetPath, { recursive: true });
}

function runGit(args: string[], cwd?: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });

  if (result.status !== 0) {
    const detail = (
      result.stderr ||
      result.stdout ||
      "Unknown git failure."
    ).trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }

  return (result.stdout || "").trim();
}

function isGitRepository(repoPath: string): boolean {
  try {
    runGit(["rev-parse", "--show-toplevel"], repoPath);
    return true;
  } catch {
    return false;
  }
}

function removeWorkspace(targetPath: string): void {
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only.
  }
}

interface SessionWorkspaceResult {
  workspacePath: string;
  branchName: string | null;
}

export class SessionManager {
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly connectionMembership = new Map<string, Set<string>>();

  constructor(
    private readonly config: BackendConfig,
    private readonly db: SentinelDatabase,
    private readonly workspaces: WorkspaceService,
  ) {
    this.db.markStaleSessionsClosed(
      "The backend server restarted before this terminal session could be resumed.",
    );
  }

  listSessions(workspaceId?: string): SessionEntity[] {
    return this.db.listSessions(workspaceId);
  }

  createSession(input: SessionCreateInput): SessionEntity {
    const workspace = this.workspaces.get(input.workspaceId);
    const existingSessions = this.db.listSessions(workspace.id);
    const kind = input.kind ?? "terminal";
    const sequence =
      existingSessions.filter((session) => session.kind === kind).length + 1;
    const createdAt = nowIso();
    const sessionId = randomUUID();
    const label = input.label?.trim() || defaultLabel(kind, sequence);
    const workspaceStrategy = input.workspaceStrategy ?? "sandbox-copy";
    const sessionWorkspace = this.createSessionWorkspace(
      workspace,
      sessionId,
      label,
      workspaceStrategy,
    );
    const resolvedCwd = this.resolveCwd(
      input.cwd,
      sessionWorkspace.workspacePath,
    );
    const session: SessionEntity = {
      id: sessionId,
      workspaceId: workspace.id,
      label,
      kind,
      status: "starting",
      cwd: resolvedCwd,
      shell: input.shell?.trim() || this.config.defaultShell,
      cols: input.cols ?? 120,
      rows: input.rows ?? 36,
      pid: null,
      connectedClients: 0,
      createdAt,
      updatedAt: createdAt,
      lastActiveAt: createdAt,
      lastOutputSeq: 0,
      exitCode: null,
      errorMessage: null,
      metrics: {
        cpuPercent: 0,
        memoryMb: 0,
        threadCount: 0,
        handleCount: 0,
        processCount: 0,
      },
      projectRoot: workspace.primaryCheckoutPath,
      workspacePath: sessionWorkspace.workspacePath,
      workspaceStrategy,
      mode: "cloud",
      cleanupState: "active",
    };

    let pty: IPty;
    try {
      pty = spawn(session.shell, [], {
        name: "xterm-256color",
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        env: {
          ...process.env,
          TERM: "xterm-256color",
        },
      });
    } catch (error) {
      this.cleanupCreatedSessionWorkspace(workspace, sessionWorkspace);
      session.status = "error";
      session.errorMessage =
        error instanceof Error ? error.message : "Failed to spawn PTY.";
      session.updatedAt = nowIso();
      session.lastActiveAt = session.updatedAt;
      this.db.upsertSession(session);
      throw error;
    }

    session.pid = pty.pid;
    session.status = "ready";
    session.updatedAt = nowIso();
    session.lastActiveAt = session.updatedAt;

    const runtime: SessionRuntime = {
      pty,
      session,
      clients: new Map<string, ClientSink>(),
      bufferBytes: 0,
      bufferChunks: [],
      explicitClose: false,
      workspacePath: sessionWorkspace.workspacePath,
      branchName: sessionWorkspace.branchName,
    };

    this.runtimes.set(session.id, runtime);
    this.db.upsertSession(session);

    pty.onData((data) => {
      this.handleRuntimeData(runtime, data);
    });

    pty.onExit(({ exitCode }) => {
      this.handleRuntimeExit(runtime, exitCode);
    });

    return { ...session };
  }

  attachClient(
    sessionId: string,
    clientId: string,
    sink: ClientSink,
    afterSeq = 0,
  ): SessionEntity {
    const runtime = this.runtimes.get(sessionId);
    const persistedSession = this.db.getSession(sessionId);
    if (!persistedSession) {
      throw new Error(`Session ${sessionId} was not found.`);
    }

    const membership =
      this.connectionMembership.get(clientId) ?? new Set<string>();
    membership.add(sessionId);
    this.connectionMembership.set(clientId, membership);

    if (!runtime) {
      sink({ type: "session.state", session: persistedSession });
      sink({
        type: "session.replay",
        sessionId,
        chunks: this.db.listOutputChunksAfter(sessionId, afterSeq),
      });
      return persistedSession;
    }

    runtime.clients.set(clientId, sink);
    runtime.session.connectedClients = runtime.clients.size;
    runtime.session.updatedAt = nowIso();
    runtime.session.lastActiveAt = runtime.session.updatedAt;
    if (runtime.session.status === "disconnected") {
      runtime.session.status = "ready";
    }

    this.db.upsertSession(runtime.session);
    sink({ type: "session.state", session: { ...runtime.session } });
    sink({
      type: "session.replay",
      sessionId,
      chunks: this.db.listOutputChunksAfter(sessionId, afterSeq),
    });
    this.broadcastSessionState(runtime);
    return { ...runtime.session };
  }

  detachClient(clientId: string): void {
    const membership = this.connectionMembership.get(clientId);
    if (!membership) {
      return;
    }

    for (const sessionId of membership) {
      const runtime = this.runtimes.get(sessionId);
      if (!runtime) {
        continue;
      }

      runtime.clients.delete(clientId);
      runtime.session.connectedClients = runtime.clients.size;
      runtime.session.updatedAt = nowIso();
      runtime.session.lastActiveAt = runtime.session.updatedAt;
      if (runtime.clients.size === 0 && runtime.session.status === "ready") {
        runtime.session.status = "disconnected";
      }
      this.db.upsertSession(runtime.session);
      this.broadcastSessionState(runtime);
    }

    this.connectionMembership.delete(clientId);
  }

  sendInput(sessionId: string, data: string): SessionEntity {
    const runtime = this.requireRuntime(sessionId);
    runtime.pty.write(data);
    runtime.session.lastActiveAt = nowIso();
    runtime.session.updatedAt = runtime.session.lastActiveAt;
    this.db.upsertSession(runtime.session);
    return { ...runtime.session };
  }

  resizeSession(sessionId: string, cols: number, rows: number): SessionEntity {
    const runtime = this.requireRuntime(sessionId);
    runtime.pty.resize(cols, rows);
    runtime.session.cols = cols;
    runtime.session.rows = rows;
    runtime.session.lastActiveAt = nowIso();
    runtime.session.updatedAt = runtime.session.lastActiveAt;
    this.db.upsertSession(runtime.session);
    this.broadcastSessionState(runtime);
    return { ...runtime.session };
  }

  closeSession(sessionId: string): SessionEntity {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      const persisted = this.db.getSession(sessionId);
      if (!persisted) {
        throw new Error(`Session ${sessionId} was not found.`);
      }

      const closedSession: SessionEntity = {
        ...persisted,
        status: "closed",
        pid: null,
        connectedClients: 0,
        cleanupState: "preserved",
        updatedAt: nowIso(),
        lastActiveAt: nowIso(),
      };
      this.db.upsertSession(closedSession);
      return closedSession;
    }

    runtime.explicitClose = true;
    runtime.session.status = "closed";
    runtime.session.pid = null;
    runtime.session.connectedClients = runtime.clients.size;
    runtime.session.cleanupState = "preserved";
    runtime.session.updatedAt = nowIso();
    runtime.session.lastActiveAt = runtime.session.updatedAt;
    this.db.upsertSession(runtime.session);
    this.broadcastSessionState(runtime);
    runtime.pty.kill();
    this.runtimes.delete(sessionId);
    return { ...runtime.session };
  }

  async shutdown(): Promise<void> {
    for (const [sessionId, runtime] of this.runtimes) {
      runtime.explicitClose = true;
      runtime.session.status = "closed";
      runtime.session.pid = null;
      runtime.session.connectedClients = runtime.clients.size;
      runtime.session.cleanupState = "preserved";
      runtime.session.errorMessage =
        runtime.session.errorMessage ?? "The Sentinel cloud backend shut down.";
      runtime.session.updatedAt = nowIso();
      runtime.session.lastActiveAt = runtime.session.updatedAt;
      this.db.upsertSession(runtime.session);
      this.broadcastSessionState(runtime);
      runtime.pty.kill();
      this.runtimes.delete(sessionId);
    }

    this.connectionMembership.clear();
  }

  private resolveCwd(cwd: string | undefined, workspacePath: string): string {
    if (!cwd) {
      return workspacePath;
    }

    return path.isAbsolute(cwd) ? cwd : path.resolve(workspacePath, cwd);
  }

  private createSessionWorkspace(
    workspace: WorkspaceEntity,
    sessionId: string,
    label: string,
    workspaceStrategy: SessionEntity["workspaceStrategy"],
  ): SessionWorkspaceResult {
    const rootPath = workspace.baseClonePath ?? workspace.primaryCheckoutPath;
    if (!fs.existsSync(rootPath)) {
      throw new Error(
        `The workspace checkout path does not exist on the cloud backend: ${rootPath}`,
      );
    }

    const workspaceRoot = path.join(
      this.config.dataDir,
      "session-workspaces",
      slugify(workspace.name),
    );
    ensureDirectory(workspaceRoot);

    const sessionWorkspacePath = path.join(
      workspaceRoot,
      `${slugify(label)}-${sessionId.slice(0, 8)}`,
    );

    if (workspaceStrategy === "git-worktree") {
      if (!isGitRepository(rootPath)) {
        throw new Error(
          "Git worktree mode requires the cloud workspace to be backed by a Git repository.",
        );
      }

      const branchName = `sentinel/${slugify(label)}-${sessionId.slice(0, 8)}`;
      runGit(
        ["worktree", "add", "-b", branchName, sessionWorkspacePath, "HEAD"],
        rootPath,
      );
      return {
        workspacePath: sessionWorkspacePath,
        branchName,
      };
    }

    fs.cpSync(rootPath, sessionWorkspacePath, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
    return {
      workspacePath: sessionWorkspacePath,
      branchName: null,
    };
  }

  private cleanupCreatedSessionWorkspace(
    workspace: WorkspaceEntity,
    sessionWorkspace: SessionWorkspaceResult,
  ): void {
    const rootPath = workspace.baseClonePath ?? workspace.primaryCheckoutPath;
    if (sessionWorkspace.branchName) {
      try {
        runGit(
          ["worktree", "remove", "--force", sessionWorkspace.workspacePath],
          rootPath,
        );
      } catch {
        // Fall through to best-effort filesystem cleanup.
      }

      try {
        runGit(["branch", "-D", sessionWorkspace.branchName], rootPath);
      } catch {
        // Best-effort only.
      }
    }

    removeWorkspace(sessionWorkspace.workspacePath);
  }

  private requireRuntime(sessionId: string): SessionRuntime {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      const session = this.db.getSession(sessionId);
      if (session?.status === "closed" || session?.status === "error") {
        throw new Error(`Session ${sessionId} is no longer running.`);
      }
      throw new Error(`Session ${sessionId} is not attached to a live PTY.`);
    }

    return runtime;
  }

  private handleRuntimeData(runtime: SessionRuntime, data: string): void {
    const createdAt = nowIso();
    runtime.session.lastOutputSeq += 1;
    runtime.session.lastActiveAt = createdAt;
    runtime.session.updatedAt = createdAt;

    const chunk: OutputChunk = {
      sessionId: runtime.session.id,
      seq: runtime.session.lastOutputSeq,
      data,
      createdAt,
    };

    runtime.bufferChunks.push(chunk);
    runtime.bufferBytes += byteLength(chunk.data);
    while (
      runtime.bufferChunks.length > this.config.outputChunkLimit ||
      runtime.bufferBytes > this.config.outputByteLimit
    ) {
      const removed = runtime.bufferChunks.shift();
      if (!removed) {
        break;
      }
      runtime.bufferBytes -= byteLength(removed.data);
    }

    this.db.insertOutputChunk(chunk);
    this.db.pruneOutputChunks(runtime.session.id, this.config.outputChunkLimit);
    this.db.upsertSession(runtime.session);

    this.broadcast(runtime, {
      type: "session.output",
      sessionId: chunk.sessionId,
      seq: chunk.seq,
      data: chunk.data,
      createdAt: chunk.createdAt,
    });
  }

  private handleRuntimeExit(
    runtime: SessionRuntime,
    exitCode: number | undefined,
  ): void {
    if (runtime.explicitClose) {
      return;
    }

    runtime.session.status = statusFromExit(exitCode);
    runtime.session.exitCode = typeof exitCode === "number" ? exitCode : null;
    runtime.session.pid = null;
    runtime.session.connectedClients = runtime.clients.size;
    runtime.session.cleanupState = "preserved";
    runtime.session.updatedAt = nowIso();
    runtime.session.lastActiveAt = runtime.session.updatedAt;
    if (runtime.session.status === "error") {
      runtime.session.errorMessage = `PTY exited unexpectedly with code ${exitCode ?? "unknown"}.`;
    }

    this.db.upsertSession(runtime.session);
    this.broadcastSessionState(runtime);
    this.runtimes.delete(runtime.session.id);
  }

  private broadcast(runtime: SessionRuntime, message: ServerMessage): void {
    for (const sink of runtime.clients.values()) {
      sink(message);
    }
  }

  private broadcastSessionState(runtime: SessionRuntime): void {
    this.broadcast(runtime, {
      type: "session.state",
      session: { ...runtime.session },
    });
  }
}
