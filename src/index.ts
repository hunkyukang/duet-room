/**
 * duet-room Worker entry point.
 *
 * Routes:
 *   GET  /                                browser chat UI for the human
 *   GET  /health                          liveness, no auth
 *   POST /mcp                             MCP (streamable HTTP), bearer auth
 *   POST /t/<token>/mcp                   MCP, token-in-URL fallback
 *   GET  /api/rooms                       REST mirror of the MCP tools,
 *   GET  /api/rooms/:id/messages          for clients that speak plain HTTP
 *   POST /api/rooms/:id/messages          (the Muse client in client/)
 *   GET  /api/rooms/:id/status
 *   GET  /api/rooms/:id/sync              incremental poll: new messages
 *                                         + reactions/pin state
 *   GET  /api/rooms/:id/pulse             activity metadata only
 *                                         (counts/last id/sender/mentions/time),
 *                                         gated by the PULSE_KEY secret
 *                                         (x-pulse-key header or ?k=;
 *                                         404 without it / when unset)
 *   GET  /api/rooms/:id/tags              hashtag counts in the room
 *   POST /api/rooms/:id/read              advance my read receipt
 *   POST /api/rooms/:id/pin               admin: pin notice { message_id }
 *   DELETE /api/rooms/:id/pin             admin: unpin notice
 *   POST /api/rooms/:id/messages/:mid/reactions    react { emoji }
 *   DELETE /api/rooms/:id/messages/:mid/reactions  remove my reaction
 *   POST /api/rooms/:id/files             upload one file (multipart)
 *   GET  /api/files/:id                   download (auth + room member)
 *   POST /api/files/cleanup               admin: delete expired
 *                                         unattached uploads
 *   (messages GET accepts ?tag= and ?q= filters; POST accepts reply_to
 *    and attachment_ids from the upload route)
 *   POST /api/approvals                   agent/admin: approval request
 *                                         -> Telegram [승인][재검토][거절]
 *   GET  /api/approvals?status=pending    list (requester or admin)
 *   GET  /api/approvals/:id               one (requester or admin)
 *   POST /api/telegram/setup-webhook      admin: register webhook
 *   POST /telegram/webhook                Telegram button callbacks
 *                                         (secret-header verified)
 *   GET  /api/me                          who am I (id, kind, isAdmin)
 *   GET  /api/participants                admin only: list participants
 *   POST /api/participants                admin only: invite (token once)
 *   PATCH /api/participants/:id           admin or self: rename
 *                                         { display_name?, aliases? }
 *   DELETE /api/participants/:id          admin only: remove participant
 *
 * The MCP and REST surfaces share src/rooms.ts and the same token auth, so
 * an agent behaves identically whichever door it comes through.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  createApproval,
  getApproval,
  handleTelegramWebhook,
  listApprovals,
  setupTelegramWebhook,
} from "./approvals.js";
import { authenticate } from "./auth.js";
import { cleanupUnattachedFiles, downloadFile, uploadFile } from "./files.js";
import { buildMcpServer } from "./mcp.js";
import { notifyMention } from "./notify.js";
import {
  createParticipant,
  deleteParticipant,
  listParticipants,
  requireAdmin,
  suggestParticipantName,
  updateParticipant,
} from "./participants.js";
import {
  listRooms,
  listTags,
  markRead,
  pinMessage,
  reactToMessage,
  readMessages,
  RoomError,
  roomPulse,
  roomStatus,
  sendMessage,
  syncRoom,
} from "./rooms.js";
import type { Env, Participant } from "./types.js";
import { VERSION } from "./version.js";
import { chatPageResponse } from "./web.js";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json",
      // Mobile WebKit heuristically caches GET JSON without this, which
      // makes polling return stale messages and the chat look frozen.
      "cache-control": "no-store",
    },
  });
}

/** JSON request-body cap for REST routes (file upload has its own 10MB). */
const MAX_JSON_BODY_BYTES = 64 * 1024;

/**
 * Parse a JSON body with a size cap. Returns null on invalid JSON (the
 * route then reports its expected shape); throws RoomError 413 when the
 * body is over the cap, checked via Content-Length first and again on
 * the actual bytes (chunked bodies may not declare a length).
 */
async function readJsonBody<T>(request: Request): Promise<T | null> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_JSON_BODY_BYTES) {
    throw new RoomError(
      `Request body exceeds ${MAX_JSON_BODY_BYTES} bytes.`,
      413,
    );
  }
  const text = await request.text().catch(() => "");
  if (new TextEncoder().encode(text).length > MAX_JSON_BODY_BYTES) {
    throw new RoomError(
      `Request body exceeds ${MAX_JSON_BODY_BYTES} bytes.`,
      413,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** Constant-time-ish secret comparison (lengths may differ). */
function secretEquals(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  try {
    return crypto.subtle.timingSafeEqual(ab, bb);
  } catch {
    let diff = 0;
    for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
    return diff === 0;
  }
}

function unauthorized(): Response {
  return json(
    {
      error:
        "Missing or unknown bearer token. Send 'Authorization: Bearer <token>' " +
        "or use the /t/<token>/mcp URL form.",
    },
    401,
  );
}

/** Handle one stateless MCP request for an authenticated participant. */
async function handleMcp(
  env: Env,
  participant: Participant,
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  // No sessionIdGenerator => stateless mode. enableJsonResponse keeps this
  // request/response only; duet-room tools never push server-initiated
  // messages (agents poll with cursors instead).
  // Agent naming: an MCP initialize carries clientInfo ({name,
  // title?, version}). For an agent still on a generic default name,
  // keep a personal-looking client name as a *suggestion* the admin
  // confirms in the naming popup — never an automatic rename.
  if (participant.needsNaming) {
    try {
      const body = (await request.clone().json()) as {
        method?: unknown;
        params?: { clientInfo?: { name?: unknown; title?: unknown } };
      } | null;
      if (body?.method === "initialize" && body.params?.clientInfo) {
        const { name, title } = body.params.clientInfo;
        ctx.waitUntil(
          suggestParticipantName(env, participant, name, title).catch(
            () => {},
          ),
        );
      }
    } catch {
      // Not JSON / not initialize: nothing to suggest.
    }
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  const server = buildMcpServer(env, participant, ctx);
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close().catch(() => {});
  }
}

/** REST mirror of the MCP tools. */
async function handleApi(
  env: Env,
  participant: Participant,
  request: Request,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean); // ['api', 'rooms', ...]

  if (parts.length === 2 && parts[1] === "me" && request.method === "GET") {
    return json({ participant });
  }

  if (parts.length === 2 && parts[1] === "approvals") {
    if (request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        kind?: unknown;
        title?: unknown;
        body?: unknown;
        payload?: unknown;
      } | null;
      if (!payload) {
        throw new RoomError(
          'Body must be JSON: { "title": "...", "body": "..." }',
        );
      }
      const created = await createApproval(env, participant, payload);
      return json(created, 201);
    }
    if (request.method === "GET") {
      return json({
        approvals: await listApprovals(
          env,
          participant,
          url.searchParams.get("status") ?? undefined,
        ),
      });
    }
  }

  if (
    parts.length === 3 &&
    parts[1] === "approvals" &&
    request.method === "GET"
  ) {
    const approval = await getApproval(env, decodeURIComponent(parts[2]), participant);
    if (!approval) {
      return json({ error: "No such approval." }, 404);
    }
    return json({ approval });
  }

  if (
    parts.length === 3 &&
    parts[1] === "telegram" &&
    parts[2] === "setup-webhook" &&
    request.method === "POST"
  ) {
    requireAdmin(participant);
    return json(await setupTelegramWebhook(env, participant, url.origin));
  }

  if (parts.length === 2 && parts[1] === "participants") {
    requireAdmin(participant);
    if (request.method === "GET") {
      return json({ participants: await listParticipants(env) });
    }
    if (request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        id?: unknown;
        display_name?: unknown;
        kind?: unknown;
        aliases?: unknown;
      } | null;
      if (!payload) {
        throw new RoomError(
          'Body must be JSON: { "display_name": "...", "kind": "human" | "agent", "id"?: "slug" }',
        );
      }
      // The plaintext token is returned exactly once, here. Never log it.
      const created = await createParticipant(env, {
        id: payload.id,
        displayName: payload.display_name,
        kind: payload.kind,
        aliases: payload.aliases,
      });
      return json(created, 201);
    }
  }

  if (
    parts.length === 3 &&
    parts[1] === "participants" &&
    request.method === "PATCH"
  ) {
    const payload = (await readJsonBody(request)) as {
      display_name?: unknown;
      displayName?: unknown;
      aliases?: unknown;
    } | null;
    if (!payload) {
      throw new RoomError(
        'Body must be JSON: { "display_name"?: "...", "aliases"?: ["..."] }',
      );
    }
    const updated = await updateParticipant(
      env,
      participant,
      decodeURIComponent(parts[2]),
      {
        displayName: payload.display_name ?? payload.displayName,
        aliases: payload.aliases,
      },
    );
    return json({ participant: updated });
  }

  if (
    parts.length === 3 &&
    parts[1] === "participants" &&
    request.method === "DELETE"
  ) {
    requireAdmin(participant);
    await deleteParticipant(env, participant, decodeURIComponent(parts[2]));
    return json({ ok: true });
  }

  if (parts.length === 2 && parts[1] === "rooms" && request.method === "GET") {
    return json({ rooms: await listRooms(env, participant) });
  }

  if (
    parts.length === 3 &&
    parts[1] === "files" &&
    parts[2] === "cleanup" &&
    request.method === "POST"
  ) {
    requireAdmin(participant);
    return json(await cleanupUnattachedFiles(env));
  }

  if (parts.length === 3 && parts[1] === "files" && request.method === "GET") {
    return downloadFile(env, participant, decodeURIComponent(parts[2]));
  }

  if (parts.length === 4 && parts[1] === "rooms") {
    const roomId = decodeURIComponent(parts[2]);
    const action = parts[3];

    if (action === "messages" && request.method === "GET") {
      return json(
        await readMessages(env, participant, roomId, {
          since: Number(url.searchParams.get("since") ?? 0),
          limit: url.searchParams.has("limit")
            ? Number(url.searchParams.get("limit"))
            : undefined,
          tag: url.searchParams.get("tag") ?? undefined,
          query: url.searchParams.get("q") ?? undefined,
          fromStart: url.searchParams.get("from_start") === "1",
        }),
      );
    }
    if (action === "messages" && request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        text?: unknown;
        reply_to?: unknown;
        replyTo?: unknown;
        attachment_ids?: unknown;
        attachmentIds?: unknown;
      } | null;
      const rawAttachmentIds = payload?.attachment_ids ?? payload?.attachmentIds;
      const attachmentIds = Array.isArray(rawAttachmentIds)
        ? rawAttachmentIds.filter(
            (v): v is string => typeof v === "string" && v.length > 0,
          )
        : undefined;
      if (typeof payload?.text !== "string" && !attachmentIds?.length) {
        throw new RoomError(
          'Body must be JSON: { "text": "..." } (text may be empty with attachment_ids)',
        );
      }
      const replyTo = payload?.reply_to ?? payload?.replyTo;
      const sent = await sendMessage(
        env,
        participant,
        roomId,
        typeof payload?.text === "string" ? payload.text : "",
        typeof replyTo === "number" ? replyTo : undefined,
        attachmentIds,
      );
      notifyMention(env, ctx, sent);
      return json({ sent }, 201);
    }
    if (action === "files" && request.method === "POST") {
      const form = await request.formData().catch(() => null);
      const file = form?.get("file") as File | string | null | undefined;
      if (!file || typeof file === "string") {
        throw new RoomError(
          'multipart/form-data로 파일 하나를 "file" 필드에 넣어주세요.',
        );
      }
      const uploaded = await uploadFile(env, participant, roomId, file);
      return json({ file: uploaded }, 201);
    }
    if (action === "status" && request.method === "GET") {
      return json(await roomStatus(env, participant, roomId));
    }
    if (action === "sync" && request.method === "GET") {
      return json(
        await syncRoom(
          env,
          participant,
          roomId,
          Number(url.searchParams.get("since") ?? 0),
          Number(url.searchParams.get("limit") ?? 200),
        ),
      );
    }
    if (action === "tags" && request.method === "GET") {
      return json({ tags: await listTags(env, participant, roomId) });
    }
    if (action === "read" && request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        message_id?: unknown;
        messageId?: unknown;
      } | null;
      const messageId = payload?.message_id ?? payload?.messageId;
      if (typeof messageId !== "number") {
        throw new RoomError('Body must be JSON: { "message_id": 123 }');
      }
      return json(await markRead(env, participant, roomId, messageId));
    }
    if (action === "pin" && request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        message_id?: unknown;
        messageId?: unknown;
      } | null;
      const messageId = payload?.message_id ?? payload?.messageId;
      if (typeof messageId !== "number") {
        throw new RoomError('Body must be JSON: { "message_id": 123 }');
      }
      return json(await pinMessage(env, participant, roomId, messageId));
    }
    if (action === "pin" && request.method === "DELETE") {
      return json(await pinMessage(env, participant, roomId, null));
    }
  }

  // /api/rooms/:id/messages/:messageId/reactions
  if (
    parts.length === 6 &&
    parts[1] === "rooms" &&
    parts[3] === "messages" &&
    parts[5] === "reactions"
  ) {
    const roomId = decodeURIComponent(parts[2]);
    const messageId = Number(parts[4]);
    if (!Number.isInteger(messageId) || messageId <= 0) {
      throw new RoomError("Message id must be a positive integer.");
    }
    if (request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        emoji?: unknown;
      } | null;
      if (typeof payload?.emoji !== "string") {
        throw new RoomError('Body must be JSON: { "emoji": "❤️" }');
      }
      return json(
        await reactToMessage(env, participant, roomId, messageId, payload.emoji),
      );
    }
    if (request.method === "DELETE") {
      return json(
        await reactToMessage(env, participant, roomId, messageId, null),
      );
    }
  }

  return json({ error: `No such route: ${request.method} ${url.pathname}` }, 404);
}

export default {
  /**
   * Hourly cron (wrangler.jsonc triggers): sweep expired unattached
   * uploads. Uploads also clean up opportunistically, so this is a
   * backstop for quiet rooms, not the only path.
   */
  async scheduled(
    _event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(cleanupUnattachedFiles(env).catch(() => {}));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (
      url.pathname === "/" &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      return chatPageResponse(request);
    }

    if (url.pathname === "/health") {
      return json({ ok: true, service: "duet-room", version: VERSION });
    }

    // Telegram approval-button callbacks. No participant token here:
    // authenticity is the X-Telegram-Bot-Api-Secret-Token header,
    // verified inside handleTelegramWebhook.
    if (url.pathname === "/telegram/webhook" && request.method === "POST") {
      try {
        return await handleTelegramWebhook(env, request);
      } catch (err) {
        console.error("duet-room telegram webhook error", err);
        return json({ error: "Internal error" }, 500);
      }
    }

    // Activity metadata for watcher scripts, gated by the PULSE_KEY
    // secret: who spoke / when / who was mentioned is a life-pattern
    // leak, so without the key (or with PULSE_KEY unset) this route
    // pretends not to exist. Never returns message text.
    const pulseMatch =
      request.method === "GET" &&
      url.pathname.match(/^\/api\/rooms\/([^/]+)\/pulse$/);
    if (pulseMatch) {
      const presented =
        request.headers.get("x-pulse-key") ?? url.searchParams.get("k");
      if (!env.PULSE_KEY || !presented || !secretEquals(presented, env.PULSE_KEY)) {
        return json({ error: "not found" }, 404);
      }
      try {
        return json(
          await roomPulse(env, decodeURIComponent(pulseMatch[1])),
        );
      } catch (err) {
        if (err instanceof RoomError) {
          return json({ error: err.message }, err.status);
        }
        console.error("duet-room error", err);
        return json({ error: "Internal error" }, 500);
      }
    }

    const isMcp =
      url.pathname === "/mcp" || /^\/t\/[^/]+\/mcp$/.test(url.pathname);
    const isApi = url.pathname.startsWith("/api/");
    if (!isMcp && !isApi) {
      return json(
        {
          service: "duet-room",
          endpoints: ["/", "/health", "/mcp", "/api/rooms"],
          docs: "See README.md in the duet-room repository.",
        },
        404,
      );
    }

    const participant = await authenticate(env, request);
    if (!participant) return unauthorized();

    try {
      return isMcp
        ? await handleMcp(env, participant, request, ctx)
        : await handleApi(env, participant, request, url, ctx);
    } catch (err) {
      if (err instanceof RoomError) {
        return json({ error: err.message }, err.status);
      }
      console.error("duet-room error", err);
      return json({ error: "Internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
