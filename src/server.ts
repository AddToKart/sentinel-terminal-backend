import { randomUUID } from "node:crypto";

import websocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { WebSocket, type RawData } from "ws";

import type { BackendConfig } from "./config.js";
import { SentinelDatabase } from "./db/database.js";
import { parseClientCommand, type ServerMessage } from "./protocol/messages.js";
import { SessionManager } from "./services/session-manager.js";
import { WorkspaceService } from "./services/workspace-service.js";

interface ServerRuntime {
  db: SentinelDatabase;
  fastify: ReturnType<typeof Fastify>;
  sessions: SessionManager;
  workspaces: WorkspaceService;
}

type ConnectionSink = (message: ServerMessage) => void;

function tokenFromRequest(request: FastifyRequest): string | null {
  const bearer = request.headers.authorization;
  if (typeof bearer === "string" && bearer.startsWith("Bearer ")) {
    const token = bearer.slice("Bearer ".length).trim();
    if (token) {
      return token;
    }
  }

  const directHeader = request.headers["x-sentinel-key"];
  if (typeof directHeader === "string" && directHeader.trim()) {
    return directHeader.trim();
  }

  const url = new URL(request.url, "http://localhost");
  return url.searchParams.get("token")?.trim() || null;
}

function isAuthenticated(
  config: BackendConfig,
  request: FastifyRequest,
): boolean {
  return tokenFromRequest(request) === config.authToken;
}

function send(socket: WebSocket, message: ServerMessage): void {
  if (socket.readyState !== WebSocket.OPEN) {
    return;
  }

  socket.send(JSON.stringify(message));
}

function replyWithError(
  reply: FastifyReply,
  statusCode: number,
  message: string,
): FastifyReply {
  reply.code(statusCode);
  return reply.send({ error: message });
}

export async function createServer(
  config: BackendConfig,
): Promise<ServerRuntime> {
  const fastify = Fastify({ logger: true });
  const db = new SentinelDatabase(config.dbPath);
  const workspaces = new WorkspaceService(config, db);
  const sessions = new SessionManager(config, db, workspaces);
  const startedAt = new Date();
  const connections = new Map<string, ConnectionSink>();

  await fastify.register(websocket);

  fastify.addHook("onRequest", async (request, reply) => {
    if (!isAuthenticated(config, request)) {
      return replyWithError(reply, 401, "Invalid Sentinel cloud key.");
    }
  });

  fastify.get("/health", async () => {
    const counts = db.counts();
    return {
      ok: true,
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.floor((Date.now() - startedAt.getTime()) / 1000),
      ...counts,
    };
  });

  fastify.get("/ws", { websocket: true }, (socket) => {
    const connectionId = randomUUID();
    const sink: ConnectionSink = (message) => send(socket, message);
    connections.set(connectionId, sink);

    sink({
      type: "server.ready",
      connectionId,
      serverTime: new Date().toISOString(),
    });

    socket.on("message", async (raw: RawData) => {
      let requestId: string | undefined;
      try {
        const command = parseClientCommand(raw.toString());
        requestId = command.requestId;

        switch (command.type) {
          case "workspace.list": {
            sink({
              type: "response",
              requestId,
              ok: true,
              data: workspaces.list(),
            });
            return;
          }

          case "workspace.create": {
            const workspace = workspaces.create(command.payload);
            for (const connection of connections.values()) {
              connection({ type: "workspace.updated", workspace });
            }
            sink({
              type: "response",
              requestId,
              ok: true,
              data: workspace,
            });
            return;
          }

          case "workspace.sync": {
            const workspace = workspaces.sync(command.payload.workspaceId);
            for (const connection of connections.values()) {
              connection({ type: "workspace.updated", workspace });
            }
            sink({
              type: "response",
              requestId,
              ok: true,
              data: workspace,
            });
            return;
          }

          case "workspace.ensure": {
            const workspace = workspaces.ensure(command.payload);
            for (const connection of connections.values()) {
              connection({ type: "workspace.updated", workspace });
            }
            sink({
              type: "response",
              requestId,
              ok: true,
              data: workspace,
            });
            return;
          }

          case "session.list": {
            sink({
              type: "response",
              requestId,
              ok: true,
              data: sessions.listSessions(command.payload?.workspaceId),
            });
            return;
          }

          case "session.create": {
            const session = sessions.createSession(command.payload);
            sink({ type: "session.state", session });
            sink({
              type: "response",
              requestId,
              ok: true,
              data: session,
            });
            return;
          }

          case "session.attach": {
            const session = sessions.attachClient(
              command.payload.sessionId,
              connectionId,
              sink,
              command.payload.afterSeq ?? 0,
            );
            sink({
              type: "response",
              requestId,
              ok: true,
              data: session,
            });
            return;
          }

          case "session.input": {
            const session = sessions.sendInput(
              command.payload.sessionId,
              command.payload.data,
            );
            sink({
              type: "response",
              requestId,
              ok: true,
              data: session,
            });
            return;
          }

          case "session.resize": {
            const session = sessions.resizeSession(
              command.payload.sessionId,
              command.payload.cols,
              command.payload.rows,
            );
            sink({
              type: "response",
              requestId,
              ok: true,
              data: session,
            });
            return;
          }

          case "session.close": {
            const session = sessions.closeSession(command.payload.sessionId);
            sink({
              type: "response",
              requestId,
              ok: true,
              data: session,
            });
            return;
          }
        }
      } catch (error) {
        sink({
          type: "response",
          requestId,
          ok: false,
          error: {
            message:
              error instanceof Error
                ? error.message
                : "Unhandled server error.",
          },
        });
      }
    });

    socket.on("close", () => {
      sessions.detachClient(connectionId);
      connections.delete(connectionId);
    });
  });

  return {
    db,
    fastify,
    sessions,
    workspaces,
  };
}
