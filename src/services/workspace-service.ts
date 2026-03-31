import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { BackendConfig } from "../config.js";
import { SentinelDatabase } from "../db/database.js";
import type { WorkspaceCreateInput, WorkspaceEntity } from "../domain/types.js";

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "workspace"
  );
}

function nowIso(): string {
  return new Date().toISOString();
}

function inferRepoSlug(repoUrl: string): string {
  const trimmed = repoUrl.replace(/\/+$/, "");
  const lastSegment = trimmed.split("/").pop() ?? "repository";
  return slugify(lastSegment.replace(/\.git$/i, ""));
}

function hashRepoUrl(repoUrl: string): string {
  return createHash("sha1").update(repoUrl).digest("hex").slice(0, 10);
}

function resolveClonePath(
  repositoriesDir: string,
  repoUrl: string,
): string {
  const repoSlug = inferRepoSlug(repoUrl);
  return path.join(
    repositoriesDir,
    `${repoSlug}-${hashRepoUrl(repoUrl)}`,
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

function detectCurrentBranch(repoPath: string): string | null {
  try {
    const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoPath);
    return branch || null;
  } catch {
    return null;
  }
}

function ensureRepositoryCheckout(
  config: BackendConfig,
  repoUrl: string,
  defaultBranch?: string | null,
): { clonePath: string; defaultBranch: string | null } {
  const clonePath = resolveClonePath(config.repositoriesDir, repoUrl);
  const normalizedBranch = defaultBranch?.trim() || null;

  ensureDirectory(config.repositoriesDir);
  if (!fs.existsSync(path.join(clonePath, ".git"))) {
    const cloneArgs = ["clone"];
    if (normalizedBranch) {
      cloneArgs.push("--branch", normalizedBranch);
    }
    cloneArgs.push(repoUrl, clonePath);
    runGit(cloneArgs);
  } else {
    runGit(["fetch", "--all", "--prune"], clonePath);
  }

  return {
    clonePath,
    defaultBranch: normalizedBranch ?? detectCurrentBranch(clonePath),
  };
}

export class WorkspaceService {
  constructor(
    private readonly config: BackendConfig,
    private readonly db: SentinelDatabase,
  ) {}

  list(): WorkspaceEntity[] {
    return this.db.listWorkspaces();
  }

  get(workspaceId: string): WorkspaceEntity {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) {
      throw new Error(`Workspace ${workspaceId} was not found.`);
    }

    return workspace;
  }

  ensure(input: {
    id: string;
    name: string;
    primaryCheckoutPath: string;
    repoUrl?: string;
    defaultBranch?: string;
  }): WorkspaceEntity {
    const repoUrl = input.repoUrl?.trim() || null;
    const checkout =
      repoUrl !== null
        ? ensureRepositoryCheckout(this.config, repoUrl, input.defaultBranch)
        : null;
    const primaryCheckoutPath =
      checkout?.clonePath ?? input.primaryCheckoutPath;
    const defaultBranch =
      checkout?.defaultBranch ?? (input.defaultBranch?.trim() || null);
    const existing = this.db.getWorkspace(input.id);
    if (existing) {
      if (
        existing.primaryCheckoutPath !== primaryCheckoutPath ||
        existing.name !== input.name ||
        existing.repoUrl !== repoUrl ||
        existing.defaultBranch !== defaultBranch
      ) {
        const updated: WorkspaceEntity = {
          ...existing,
          name: input.name,
          repoUrl,
          defaultBranch,
          baseClonePath: repoUrl ? primaryCheckoutPath : existing.baseClonePath,
          primaryCheckoutPath,
          updatedAt: nowIso(),
        };
        this.db.upsertWorkspace(updated);
        return updated;
      }
      return existing;
    }

    const createdAt = nowIso();
    const workspace: WorkspaceEntity = {
      id: input.id,
      name: input.name,
      repoUrl,
      defaultBranch,
      baseClonePath: repoUrl ? primaryCheckoutPath : null,
      primaryCheckoutPath,
      createdAt,
      updatedAt: createdAt,
    };

    this.db.upsertWorkspace(workspace);
    return workspace;
  }

  create(input: WorkspaceCreateInput): WorkspaceEntity {
    const name = input.name.trim();
    if (!name) {
      throw new Error("Workspace name is required.");
    }

    const workspaceId = randomUUID();
    const createdAt = nowIso();
    const updatedAt = createdAt;
    const repoUrl = input.repoUrl?.trim() || null;

    let baseClonePath: string | null;
    let primaryCheckoutPath: string;
    let defaultBranch = input.defaultBranch?.trim() || null;

    if (repoUrl) {
      const checkout = ensureRepositoryCheckout(
        this.config,
        repoUrl,
        defaultBranch,
      );
      baseClonePath = checkout.clonePath;
      primaryCheckoutPath = checkout.clonePath;
      defaultBranch = checkout.defaultBranch;
    } else {
      const manualRoot = path.join(this.config.repositoriesDir, "manual");
      ensureDirectory(manualRoot);
      primaryCheckoutPath = path.join(
        manualRoot,
        `${slugify(name)}-${workspaceId.slice(0, 8)}`,
      );
      ensureDirectory(primaryCheckoutPath);
      baseClonePath = null;
    }

    const workspace: WorkspaceEntity = {
      id: workspaceId,
      name,
      repoUrl,
      defaultBranch,
      baseClonePath,
      primaryCheckoutPath,
      createdAt,
      updatedAt,
    };

    this.db.upsertWorkspace(workspace);
    return workspace;
  }

  sync(workspaceId: string): WorkspaceEntity {
    const workspace = this.get(workspaceId);
    if (workspace.repoUrl && workspace.baseClonePath) {
      runGit(["fetch", "--all", "--prune"], workspace.baseClonePath);
    }

    const updatedWorkspace: WorkspaceEntity = {
      ...workspace,
      updatedAt: nowIso(),
    };
    this.db.upsertWorkspace(updatedWorkspace);
    return updatedWorkspace;
  }
}
