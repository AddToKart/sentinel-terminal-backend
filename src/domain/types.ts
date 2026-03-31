export type SessionKind = "agent" | "terminal";

export type SessionStatus =
  | "starting"
  | "ready"
  | "disconnected"
  | "closed"
  | "error";

export interface WorkspaceEntity {
  id: string;
  name: string;
  repoUrl: string | null;
  defaultBranch: string | null;
  baseClonePath: string | null;
  primaryCheckoutPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProcessMetrics {
  cpuPercent: number;
  memoryMb: number;
  threadCount: number;
  handleCount: number;
  processCount: number;
}

export interface SessionEntity {
  id: string;
  workspaceId: string;
  label: string;
  kind: SessionKind;
  status: SessionStatus;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  pid: number | null;
  connectedClients: number;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string;
  lastOutputSeq: number;
  exitCode: number | null;
  errorMessage: string | null;
  metrics: ProcessMetrics;
  projectRoot: string;
  workspacePath: string;
  workspaceStrategy: "sandbox-copy" | "git-worktree";
  mode: "local" | "cloud";
  cleanupState: "active" | "removed" | "preserved" | "failed";
}

export interface OutputChunk {
  sessionId: string;
  seq: number;
  data: string;
  createdAt: string;
}

export interface WorkspaceCreateInput {
  name: string;
  repoUrl?: string;
  defaultBranch?: string;
}

export interface SessionCreateInput {
  workspaceId: string;
  label?: string;
  kind?: SessionKind;
  cwd?: string;
  shell?: string;
  cols?: number;
  rows?: number;
  workspaceStrategy?: "sandbox-copy" | "git-worktree";
}
