import Database from "better-sqlite3";

import type {
  OutputChunk,
  SessionEntity,
  WorkspaceEntity,
} from "../domain/types.js";
import { SCHEMA_SQL } from "./schema.js";

export class SentinelDatabase {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  upsertWorkspace(workspace: WorkspaceEntity): void {
    this.db
      .prepare(
        `
      INSERT INTO workspaces (
        id, name, repo_url, default_branch, base_clone_path, primary_checkout_path, created_at, updated_at
      ) VALUES (
        @id, @name, @repoUrl, @defaultBranch, @baseClonePath, @primaryCheckoutPath, @createdAt, @updatedAt
      )
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        repo_url = excluded.repo_url,
        default_branch = excluded.default_branch,
        base_clone_path = excluded.base_clone_path,
        primary_checkout_path = excluded.primary_checkout_path,
        updated_at = excluded.updated_at
    `,
      )
      .run(workspace);
  }

  listWorkspaces(): WorkspaceEntity[] {
    return this.db
      .prepare(
        `
      SELECT
        id,
        name,
        repo_url AS repoUrl,
        default_branch AS defaultBranch,
        base_clone_path AS baseClonePath,
        primary_checkout_path AS primaryCheckoutPath,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM workspaces
      ORDER BY updated_at DESC
    `,
      )
      .all() as WorkspaceEntity[];
  }

  getWorkspace(workspaceId: string): WorkspaceEntity | undefined {
    return this.db
      .prepare(
        `
      SELECT
        id,
        name,
        repo_url AS repoUrl,
        default_branch AS defaultBranch,
        base_clone_path AS baseClonePath,
        primary_checkout_path AS primaryCheckoutPath,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM workspaces
      WHERE id = ?
    `,
      )
      .get(workspaceId) as WorkspaceEntity | undefined;
  }

  upsertSession(session: SessionEntity): void {
    this.db
      .prepare(
        `
      INSERT INTO sessions (
        id, workspace_id, label, kind, status, cwd, shell, cols, rows, pid,
        connected_clients, created_at, updated_at, last_active_at, last_output_seq,
        exit_code, error_message, metrics_json, project_root, workspace_path,
        workspace_strategy, mode, cleanup_state
      ) VALUES (
        @id, @workspaceId, @label, @kind, @status, @cwd, @shell, @cols, @rows, @pid,
        @connectedClients, @createdAt, @updatedAt, @lastActiveAt, @lastOutputSeq,
        @exitCode, @errorMessage, @metricsJson, @projectRoot, @workspacePath,
        @workspaceStrategy, @mode, @cleanupState
      )
      ON CONFLICT(id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        label = excluded.label,
        kind = excluded.kind,
        status = excluded.status,
        cwd = excluded.cwd,
        shell = excluded.shell,
        cols = excluded.cols,
        rows = excluded.rows,
        pid = excluded.pid,
        connected_clients = excluded.connected_clients,
        updated_at = excluded.updated_at,
        last_active_at = excluded.last_active_at,
        last_output_seq = excluded.last_output_seq,
        exit_code = excluded.exit_code,
        error_message = excluded.error_message,
        metrics_json = excluded.metrics_json,
        project_root = excluded.project_root,
        workspace_path = excluded.workspace_path,
        workspace_strategy = excluded.workspace_strategy,
        mode = excluded.mode,
        cleanup_state = excluded.cleanup_state
    `,
      )
      .run({
        ...session,
        metricsJson: JSON.stringify(session.metrics),
      });
  }

  listSessions(workspaceId?: string): SessionEntity[] {
    const rows = (
      workspaceId
        ? this.db
            .prepare(
              `
        SELECT
          id,
          workspace_id AS workspaceId,
          label,
          kind,
          status,
          cwd,
          shell,
          cols,
          rows,
          pid,
          connected_clients AS connectedClients,
          created_at AS createdAt,
          updated_at AS updatedAt,
          last_active_at AS lastActiveAt,
          last_output_seq AS lastOutputSeq,
          exit_code AS exitCode,
          error_message AS errorMessage,
          metrics_json AS metricsJson,
          project_root AS projectRoot,
          workspace_path AS workspacePath,
          workspace_strategy AS workspaceStrategy,
          mode,
          cleanup_state AS cleanupState
        FROM sessions
        WHERE workspace_id = ?
        ORDER BY updated_at DESC
      `,
            )
            .all(workspaceId)
        : this.db
            .prepare(
              `
      SELECT
        id,
        workspace_id AS workspaceId,
        label,
        kind,
        status,
        cwd,
        shell,
        cols,
        rows,
        pid,
        connected_clients AS connectedClients,
        created_at AS createdAt,
        updated_at AS updatedAt,
        last_active_at AS lastActiveAt,
        last_output_seq AS lastOutputSeq,
        exit_code AS exitCode,
        error_message AS errorMessage,
        metrics_json AS metricsJson,
        project_root AS projectRoot,
        workspace_path AS workspacePath,
        workspace_strategy AS workspaceStrategy,
        mode,
        cleanup_state AS cleanupState
      FROM sessions
      ORDER BY updated_at DESC
    `,
            )
            .all()
    ) as any[];

    return rows.map((row) => ({
      ...row,
      metrics: JSON.parse(row.metricsJson),
    }));
  }

  getSession(sessionId: string): SessionEntity | undefined {
    const row = this.db
      .prepare(
        `
      SELECT
        id,
        workspace_id AS workspaceId,
        label,
        kind,
        status,
        cwd,
        shell,
        cols,
        rows,
        pid,
        connected_clients AS connectedClients,
        created_at AS createdAt,
        updated_at AS updatedAt,
        last_active_at AS lastActiveAt,
        last_output_seq AS lastOutputSeq,
        exit_code AS exitCode,
        error_message AS errorMessage,
        metrics_json AS metricsJson,
        project_root AS projectRoot,
        workspace_path AS workspacePath,
        workspace_strategy AS workspaceStrategy,
        mode,
        cleanup_state AS cleanupState
      FROM sessions
      WHERE id = ?
    `,
      )
      .get(sessionId) as any;

    if (!row) return undefined;

    return {
      ...row,
      metrics: JSON.parse(row.metricsJson),
    };
  }

  insertOutputChunk(chunk: OutputChunk): void {
    this.db
      .prepare(
        `
      INSERT OR IGNORE INTO session_output_chunks (
        session_id,
        seq,
        data,
        created_at
      ) VALUES (?, ?, ?, ?)
    `,
      )
      .run(chunk.sessionId, chunk.seq, chunk.data, chunk.createdAt);
  }

  listOutputChunksAfter(sessionId: string, afterSeq: number): OutputChunk[] {
    return this.db
      .prepare(
        `
      SELECT
        session_id AS sessionId,
        seq,
        data,
        created_at AS createdAt
      FROM session_output_chunks
      WHERE session_id = ? AND seq > ?
      ORDER BY seq ASC
    `,
      )
      .all(sessionId, afterSeq) as OutputChunk[];
  }

  pruneOutputChunks(sessionId: string, keepChunkCount: number): void {
    this.db
      .prepare(
        `
      DELETE FROM session_output_chunks
      WHERE session_id = ?
        AND seq <= COALESCE((
          SELECT seq
          FROM session_output_chunks
          WHERE session_id = ?
          ORDER BY seq DESC
          LIMIT 1 OFFSET ?
        ), -1)
    `,
      )
      .run(sessionId, sessionId, keepChunkCount);
  }

  markStaleSessionsClosed(message: string): void {
    this.db
      .prepare(
        `
      UPDATE sessions
      SET
        status = 'closed',
        connected_clients = 0,
        pid = NULL,
        error_message = CASE
          WHEN error_message IS NULL OR error_message = '' THEN ?
          ELSE error_message
        END,
        updated_at = ?,
        last_active_at = ?
      WHERE status IN ('starting', 'ready', 'disconnected')
    `,
      )
      .run(message, new Date().toISOString(), new Date().toISOString());
  }

  counts(): {
    workspaceCount: number;
    sessionCount: number;
    liveSessionCount: number;
  } {
    const workspaceCount = this.db
      .prepare("SELECT COUNT(*) AS count FROM workspaces")
      .get() as {
      count: number;
    };
    const sessionCount = this.db
      .prepare("SELECT COUNT(*) AS count FROM sessions")
      .get() as {
      count: number;
    };
    const liveSessionCount = this.db
      .prepare(
        `
      SELECT COUNT(*) AS count
      FROM sessions
      WHERE status IN ('starting', 'ready', 'disconnected')
    `,
      )
      .get() as { count: number };

    return {
      workspaceCount: workspaceCount.count,
      sessionCount: sessionCount.count,
      liveSessionCount: liveSessionCount.count,
    };
  }
}
