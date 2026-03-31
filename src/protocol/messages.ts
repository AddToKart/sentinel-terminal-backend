import type {
  OutputChunk,
  SessionCreateInput,
  SessionEntity,
  WorkspaceCreateInput,
  WorkspaceEntity,
} from "../domain/types.js";

export interface CommandEnvelope<TType extends string, TPayload = undefined> {
  type: TType;
  requestId?: string;
  payload: TPayload;
}

export type ClientCommand =
  | CommandEnvelope<"workspace.list", undefined>
  | CommandEnvelope<"workspace.create", WorkspaceCreateInput>
  | CommandEnvelope<
      "workspace.ensure",
      {
        id: string;
        name: string;
        primaryCheckoutPath: string;
        repoUrl?: string;
        defaultBranch?: string;
      }
    >
  | CommandEnvelope<"workspace.sync", { workspaceId: string }>
  | CommandEnvelope<"session.list", { workspaceId?: string } | undefined>
  | CommandEnvelope<"session.create", SessionCreateInput>
  | CommandEnvelope<"session.attach", { sessionId: string; afterSeq?: number }>
  | CommandEnvelope<"session.input", { sessionId: string; data: string }>
  | CommandEnvelope<
      "session.resize",
      { sessionId: string; cols: number; rows: number }
    >
  | CommandEnvelope<"session.close", { sessionId: string }>;

export type ServerMessage =
  | {
      type: "server.ready";
      connectionId: string;
      serverTime: string;
    }
  | {
      type: "response";
      requestId?: string;
      ok: boolean;
      data?: unknown;
      error?: { message: string };
    }
  | {
      type: "workspace.updated";
      workspace: WorkspaceEntity;
    }
  | {
      type: "session.state";
      session: SessionEntity;
    }
  | {
      type: "session.output";
      sessionId: string;
      seq: number;
      data: string;
      createdAt: string;
    }
  | {
      type: "session.replay";
      sessionId: string;
      chunks: OutputChunk[];
    };

export function parseClientCommand(raw: string): ClientCommand {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (typeof parsed.type !== "string") {
    throw new Error('Command is missing a string "type" field.');
  }

  return {
    type: parsed.type,
    requestId:
      typeof parsed.requestId === "string" ? parsed.requestId : undefined,
    payload: (parsed.payload ?? undefined) as never,
  } as ClientCommand;
}
