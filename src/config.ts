import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface BackendConfig {
  authToken: string;
  dataDir: string;
  dbPath: string;
  defaultShell: string;
  host: string;
  outputByteLimit: number;
  outputChunkLimit: number;
  port: number;
  repositoriesDir: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function resolveNumeric(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function defaultShellForPlatform(): string {
  return process.platform === "win32" ? "powershell.exe" : "/bin/bash";
}

export function loadConfig(): BackendConfig {
  const dataDir = path.resolve(
    process.cwd(),
    process.env.SENTINEL_DATA_DIR ?? "./data",
  );
  const repositoriesDir = path.join(dataDir, "repositories");
  const dbPath = path.join(dataDir, "sentinel-cloud.sqlite");

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repositoriesDir, { recursive: true });

  return {
    authToken: required("SENTINEL_SERVER_KEY"),
    dataDir,
    dbPath,
    defaultShell:
      process.env.SENTINEL_DEFAULT_SHELL?.trim() || defaultShellForPlatform(),
    host: process.env.SENTINEL_HOST?.trim() || "0.0.0.0",
    outputByteLimit: resolveNumeric(
      process.env.SENTINEL_OUTPUT_BYTE_LIMIT,
      2_000_000,
    ),
    outputChunkLimit: resolveNumeric(
      process.env.SENTINEL_OUTPUT_CHUNK_LIMIT,
      4_000,
    ),
    port: resolveNumeric(process.env.SENTINEL_PORT, 42_069),
    repositoriesDir,
  };
}
