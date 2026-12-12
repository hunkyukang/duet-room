/**
 * Telegram approval flow (v0.8.0): an agent asks the human to approve
 * an action (e.g. posting a drafted Threads reply) and the human taps
 * [승인] / [재검토] / [거절] inline buttons in Telegram.
 *
 *   POST /api/approvals            agent/admin auth; creates a pending
 *                                  approval and sends the Telegram
 *                                  message with inline buttons
 *   GET  /api/approvals?status=..  list (requester or admin)
 *   GET  /api/approvals/:id        one approval (requester or admin)
 *   POST /telegram/webhook         Telegram callback_query receiver;
 *                                  verified with the webhook secret
 *   POST /api/telegram/setup-webhook
 *                                  admin only; the Worker calls
 *                                  setWebhook with its own bot token,
 *                                  so the human never re-enters it
 *
 * The webhook secret is derived from the bot token
 * (SHA-256 of "<bot token>:duet-room-webhook"), so no extra secret
 * has to be stored anywhere: setup-webhook computes it and hands it
 * to Telegram, and the webhook handler recomputes it to verify the
 * X-Telegram-Bot-Api-Secret-Token header. Rotating the bot token
 * rotates the webhook secret; just re-run setup-webhook.
 *
 * Decisions are one-shot: only a pending approval can be decided, so
 * double taps (or a replayed callback) never flip a decision.
 *
 * Creation is rate-limited per requester (APPROVAL_RATE_LIMIT_PER_MINUTE,
 * default 5 per rolling minute, 0 disables), counted in D1 like the
 * message guardrails: every request pings the human on Telegram, so a
 * runaway agent must not flood the button messages.
 */

import { hashToken } from "./auth.js";
import { RoomError } from "./rooms.js";
import type { Env, Participant } from "./types.js";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "review";

export interface Approval {
  id: string;
  kind: string;
  title: string;
  body: string;
  payload: unknown;
  status: ApprovalStatus;
  requestedBy: string;
  createdAt: string;
  decidedAt: string | null;
}

interface ApprovalRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  payload: string;
  status: ApprovalStatus;
  requested_by: string;
  telegram_message_id: number | null;
  created_at: string;
  decided_at: string | null;
}

/** Serialized payload cap; drafts belong in body, not megabytes of JSON. */
export const MAX_PAYLOAD_BYTES = 32 * 1024;

/** Default per-requester approval cap per rolling minute (0 disables). */
const DEFAULT_APPROVAL_RATE_LIMIT_PER_MINUTE = 5;

function envInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  // Only a plain nonnegative integer counts ("0" disables). Anything
  // else — empty, whitespace, fractions, junk — falls back to the
  // default instead of silently disabling the guardrail.
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  return Number(trimmed);
}

const DECISIONS: Record<string, { status: ApprovalStatus; label: string }> = {
  approve: { status: "approved", label: "✅ 승인됨" },
  review: { status: "review", label: "🔁 재검토 요청" },
  reject: { status: "rejected", label: "❌ 거절됨" },
};

function toApproval(row: ApprovalRow): Approval {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = null;
  }
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    payload,
    status: row.status,
    requestedBy: row.requested_by,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function telegramBase(env: Env): string {
  return (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(
    /\/+$/,
    "",
  );
}

/**
 * One Bot API call. Returns the parsed envelope, or null on failure.
 * Never logs the URL (it contains the bot token) or the raw error.
 */
async function telegramCall(
  env: Env,
  method: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; result?: Record<string, unknown> } | null> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  try {
    const res = await fetch(`${telegramBase(env)}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.error(
        `duet-room: Telegram ${method} failed with status ${res.status}.`,
      );
      return null;
    }
    return (await res.json().catch(() => null)) as {
      ok: boolean;
      result?: Record<string, unknown>;
    } | null;
  } catch {
    console.error(`duet-room: Telegram ${method} request failed.`);
    return null;
  }
}

/** Webhook secret derived from the bot token; never stored or logged. */
async function webhookSecret(env: Env): Promise<string | null> {
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  return hashToken(`${env.TELEGRAM_BOT_TOKEN}:duet-room-webhook`);
}

function approvalText(title: string, body: string): string {
  // Telegram caps message text at 4096 chars; keep headroom for the
  // decision line appended after a tap.
  const text = `🛎 승인 요청: ${title}\n\n${body}`;
  const chars = [...text];
  return chars.length <= 3800 ? text : chars.slice(0, 3800).join("") + "…";
}

/**
 * Create a pending approval and send the Telegram button message.
 * Agents and the admin may request; other humans may not (the buttons
 * go to the admin's Telegram, so requests are agent work product).
 */
export async function createApproval(
  env: Env,
  participant: Participant,
  input: { kind?: unknown; title?: unknown; body?: unknown; payload?: unknown },
): Promise<{ approval: Approval; telegramSent: boolean }> {
  if (participant.kind !== "agent" && !participant.isAdmin) {
    throw new RoomError("승인 요청은 에이전트나 관리자만 만들 수 있어요.", 403);
  }
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!title || !body) {
    throw new RoomError(
      'Body must be JSON: { "title": "...", "body": "...", "kind"?: "...", "payload"?: {...} }',
    );
  }
  const kind =
    typeof input.kind === "string" && input.kind.trim()
      ? input.kind.trim().slice(0, 64)
      : "general";
  const payloadJson = JSON.stringify(input.payload ?? null);
  if (new TextEncoder().encode(payloadJson).length > MAX_PAYLOAD_BYTES) {
    throw new RoomError(
      `Approval payload exceeds ${MAX_PAYLOAD_BYTES} bytes.`,
      413,
    );
  }

  // Rolling-minute cap per requester, counted from stored approvals
  // (same guardrail shape as the message limits in rooms.ts). The
  // count check rides inside the INSERT so concurrent requests
  // cannot race past the cap: either the row lands (and the Telegram
  // message below is sent) or nothing is stored and the caller gets
  // 429. Validation above runs first, so malformed requests never
  // consume the budget.
  const perMinute = envInt(
    env.APPROVAL_RATE_LIMIT_PER_MINUTE,
    DEFAULT_APPROVAL_RATE_LIMIT_PER_MINUTE,
  );
  const id = crypto.randomUUID();
  const inserted =
    perMinute > 0
      ? await env.DB.prepare(
          `INSERT INTO approvals (id, kind, title, body, payload, status, requested_by)
           SELECT ?, ?, ?, ?, ?, 'pending', ?
            WHERE (SELECT COUNT(*) FROM approvals
                    WHERE requested_by = ?
                      AND created_at > datetime('now', '-60 seconds')) < ?`,
        )
          .bind(
            id,
            kind,
            title.slice(0, 200),
            body.slice(0, 8000),
            payloadJson,
            participant.id,
            participant.id,
            perMinute,
          )
          .run()
      : await env.DB.prepare(
          `INSERT INTO approvals (id, kind, title, body, payload, status, requested_by)
           VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        )
          .bind(
            id,
            kind,
            title.slice(0, 200),
            body.slice(0, 8000),
            payloadJson,
            participant.id,
          )
          .run();
  if (!inserted.meta.changes) {
    throw new RoomError(
      `승인 요청이 너무 잦아요. 분당 최대 ${perMinute}건까지 보낼 수 있어요. ` +
        "잠시 뒤에 다시 시도해주세요.",
      429,
    );
  }

  let telegramSent = false;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (env.TELEGRAM_BOT_TOKEN && chatId) {
    const sent = await telegramCall(env, "sendMessage", {
      chat_id: chatId,
      text: approvalText(title, body),
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ 승인", callback_data: `apv:approve:${id}` },
            { text: "🔁 재검토", callback_data: `apv:review:${id}` },
            { text: "❌ 거절", callback_data: `apv:reject:${id}` },
          ],
        ],
      },
    });
    const messageId = sent?.result?.message_id;
    if (sent?.ok && typeof messageId === "number") {
      telegramSent = true;
      await env.DB.prepare(
        `UPDATE approvals SET telegram_message_id = ? WHERE id = ?`,
      )
        .bind(messageId, id)
        .run();
    }
  }

  const approval = await getApproval(env, id);
  return { approval: approval!, telegramSent };
}

/**
 * Read one approval. With a viewer, only the requester or an admin may
 * read it — payloads hold work product (drafts, ids), so an invited
 * participant must not browse other agents' requests. Internal callers
 * (createApproval) omit the viewer.
 */
export async function getApproval(
  env: Env,
  id: string,
  viewer?: Participant,
): Promise<Approval | null> {
  const row = await env.DB.prepare(`SELECT * FROM approvals WHERE id = ?`)
    .bind(id)
    .first<ApprovalRow>();
  if (!row) return null;
  if (viewer && !viewer.isAdmin && row.requested_by !== viewer.id) {
    throw new RoomError("다른 참여자의 승인 요청은 볼 수 없어요.", 403);
  }
  return toApproval(row);
}

/** List approvals visible to the viewer: own requests, or all for admin. */
export async function listApprovals(
  env: Env,
  viewer: Participant,
  status?: string,
): Promise<Approval[]> {
  const valid: ApprovalStatus[] = ["pending", "approved", "rejected", "review"];
  const filter = valid.includes(status as ApprovalStatus) ? status : null;
  const scope = viewer.isAdmin ? "" : "requested_by = ?";
  const where = [scope, filter ? "status = ?" : ""].filter(Boolean).join(" AND ");
  const binds = [
    ...(viewer.isAdmin ? [] : [viewer.id]),
    ...(filter ? [filter] : []),
  ];
  const { results } = await env.DB.prepare(
    `SELECT * FROM approvals${where ? ` WHERE ${where}` : ""}
      ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(...binds)
    .all<ApprovalRow>();
  return results.map(toApproval);
}

/**
 * Register this Worker's /telegram/webhook with Telegram, using the
 * bot token the Worker already holds. Admin only (checked by caller
 * via requireAdmin, and again here for safety).
 */
export async function setupTelegramWebhook(
  env: Env,
  participant: Participant,
  origin: string,
): Promise<{ ok: boolean; webhookUrl: string }> {
  if (!participant.isAdmin) {
    throw new RoomError("관리자만 웹훅을 설정할 수 있어요.", 403);
  }
  const secret = await webhookSecret(env);
  if (!secret || !env.TELEGRAM_CHAT_ID) {
    throw new RoomError(
      "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID가 설정되지 않았어요.",
      503,
    );
  }
  const webhookUrl = `${origin}/telegram/webhook`;
  const res = await telegramCall(env, "setWebhook", {
    url: webhookUrl,
    secret_token: secret,
    allowed_updates: ["callback_query"],
  });
  if (!res?.ok) {
    throw new RoomError("텔레그램 setWebhook 호출이 실패했어요.", 502);
  }
  return { ok: true, webhookUrl };
}

/** Constant-time string compare (Workers crypto.subtle extension). */
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  return (
    crypto.subtle as SubtleCrypto & {
      timingSafeEqual(x: ArrayBufferView, y: ArrayBufferView): boolean;
    }
  ).timingSafeEqual(aBytes, bBytes);
}

interface TelegramUpdate {
  callback_query?: {
    id: string;
    from?: { id?: number };
    message?: {
      message_id?: number;
      chat?: { id?: number };
      text?: string;
    };
    data?: string;
  };
}

/**
 * POST /telegram/webhook. Verifies the secret header, applies the
 * button decision (pending only), edits the Telegram message to show
 * the outcome with buttons removed, and answers the callback so the
 * button stops spinning. Always 200 for well-formed updates Telegram
 * should not retry; 401 only for a bad secret.
 */
export async function handleTelegramWebhook(
  env: Env,
  request: Request,
): Promise<Response> {
  const secret = await webhookSecret(env);
  const given = request.headers.get("x-telegram-bot-api-secret-token");
  if (!secret || !given || !timingSafeEqual(given, secret)) {
    return new Response(JSON.stringify({ error: "bad webhook secret" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const raw = await request.text().catch(() => "");
  if (new TextEncoder().encode(raw).length > 64 * 1024) {
    return new Response(JSON.stringify({ error: "update too large" }), {
      status: 413,
      headers: { "content-type": "application/json" },
    });
  }
  let update: TelegramUpdate | null = null;
  try {
    update = JSON.parse(raw) as TelegramUpdate;
  } catch {
    update = null;
  }
  const callback = update?.callback_query;
  const ok = () =>
    new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json" },
    });
  if (!callback) return ok(); // other update kinds: ack and ignore

  const answer = (text: string) =>
    telegramCall(env, "answerCallbackQuery", {
      callback_query_id: callback.id,
      text,
    });

  // Only the configured chat may decide. In a private chat the chat id
  // is the human's user id; check both the chat and the tapper.
  const chatId = String(callback.message?.chat?.id ?? "");
  const fromId = String(callback.from?.id ?? "");
  if (
    !env.TELEGRAM_CHAT_ID ||
    (chatId !== env.TELEGRAM_CHAT_ID && fromId !== env.TELEGRAM_CHAT_ID)
  ) {
    await answer("권한이 없어요.");
    return ok();
  }

  const match = /^apv:(approve|review|reject):([0-9a-f-]{36})$/.exec(
    callback.data ?? "",
  );
  if (!match) {
    await answer("알 수 없는 버튼이에요.");
    return ok();
  }
  const decision = DECISIONS[match[1]];
  const id = match[2];

  const row = await env.DB.prepare(`SELECT * FROM approvals WHERE id = ?`)
    .bind(id)
    .first<ApprovalRow>();
  if (!row) {
    await answer("승인 요청을 찾을 수 없어요.");
    return ok();
  }
  if (row.status !== "pending") {
    await answer("이미 처리된 요청이에요.");
    return ok();
  }

  const updated = await env.DB.prepare(
    `UPDATE approvals SET status = ?, decided_at = datetime('now')
      WHERE id = ? AND status = 'pending'`,
  )
    .bind(decision.status, id)
    .run();
  if (!updated.meta.changes) {
    await answer("이미 처리된 요청이에요.");
    return ok();
  }

  const messageId = callback.message?.message_id ?? row.telegram_message_id;
  if (messageId) {
    await telegramCall(env, "editMessageText", {
      chat_id: env.TELEGRAM_CHAT_ID,
      message_id: messageId,
      text: `${approvalText(row.title, row.body)}\n\n— ${decision.label}`,
      reply_markup: { inline_keyboard: [] },
    });
  }
  await answer(decision.label);
  return ok();
}
