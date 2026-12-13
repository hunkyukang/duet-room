/**
 * Core room logic, shared by the MCP tools (src/mcp.ts) and the REST API
 * (src/index.ts). Everything here takes the already-authenticated
 * participant; identity always comes from the token, never from arguments.
 */

import {
  mentionNameFor,
  parseAliases,
  parseMentions,
  type MentionCandidate,
} from "./mentions.js";
import { needsNaming } from "./names.js";
import {
  attachmentFromRow,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "./files.js";
import type {
  Attachment,
  Env,
  Message,
  Participant,
  QuotedMessage,
  ReactionSummary,
  Room,
  RoomPulse,
  RoomSync,
  RoomStatus,
  TagCount,
} from "./types.js";

export class RoomError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

const MAX_MESSAGE_CHARS = 8_000;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 20;
const DEFAULT_AGENT_STREAK_LIMIT = 6;

function envInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Abuse/loop guardrails, checked before a message is stored:
 *  - per-participant rolling-minute cap (MESSAGE_RATE_LIMIT_PER_MINUTE,
 *    default 20, 0 disables), counted from the messages table;
 *  - agent streak cap (AGENT_MESSAGE_STREAK_LIMIT, default 6,
 *    0 disables): after that many consecutive agent-authored messages
 *    in the room, agents must wait for a human to speak. This is the
 *    backstop that keeps two agents @mentioning each other (and the
 *    Telegram alerts that follow) from running forever.
 * Throws RoomError 429 when a cap is hit.
 */
async function checkSendLimits(
  env: Env,
  participant: Participant,
  roomId: string,
): Promise<void> {
  const perMinute = envInt(
    env.MESSAGE_RATE_LIMIT_PER_MINUTE,
    DEFAULT_RATE_LIMIT_PER_MINUTE,
  );
  if (perMinute > 0) {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM messages
        WHERE author_id = ?
          AND created_at > datetime('now', '-60 seconds')`,
    )
      .bind(participant.id)
      .first<{ n: number }>();
    if ((row?.n ?? 0) >= perMinute) {
      throw new RoomError(
        `Too many messages: limit is ${perMinute} per minute. Slow down.`,
        429,
      );
    }
  }

  if (participant.kind === "agent") {
    const streakLimit = envInt(
      env.AGENT_MESSAGE_STREAK_LIMIT,
      DEFAULT_AGENT_STREAK_LIMIT,
    );
    if (streakLimit > 0) {
      const { results } = await env.DB.prepare(
        `SELECT p.kind AS kind
           FROM messages msg
           JOIN participants p ON p.id = msg.author_id
          WHERE msg.room_id = ?
          ORDER BY msg.id DESC
          LIMIT ?`,
      )
        .bind(roomId, streakLimit)
        .all<{ kind: string }>();
      if (
        results.length >= streakLimit &&
        results.every((r) => r.kind === "agent")
      ) {
        throw new RoomError(
          `Agent streak limit: ${streakLimit} agent messages in a row. ` +
            "Wait for a human to speak before posting again.",
          429,
        );
      }
    }
  }
}
const MAX_READ_LIMIT = 200;
/** Default page when a read starts with no cursor: most recent only. */
const DEFAULT_RECENT_LIMIT = 20;
/** Candidate cap when filtering by hashtag/search in JS. Rooms are small. */
const MAX_FILTER_CANDIDATES = 2_000;

/** Emojis allowed as message reactions (KakaoTalk-style set). */
export const REACTION_EMOJIS = ["❤️", "👍", "😂", "😮", "😢"] as const;

interface MessageRow {
  id: number;
  room_id: string;
  author_id: string;
  author_name: string;
  author_kind: "human" | "agent";
  body: string;
  reply_to: number | null;
  created_at: string;
}

const MESSAGE_COLUMNS = `msg.id, msg.room_id, msg.author_id,
  p.display_name AS author_name, p.kind AS author_kind,
  msg.body, msg.reply_to, msg.created_at`;

/**
 * Hashtags in a message body, e.g. "#회의 #todo" -> ["회의", "todo"].
 * A tag starts at the beginning or after whitespace and runs over
 * letters/numbers/underscore (Korean included). Deduped, lowercased.
 */
export function extractHashtags(body: string): string[] {
  const tags = new Set<string>();
  for (const match of body.matchAll(/(?:^|\s)#([\p{L}\p{N}_]+)/gu)) {
    tags.add(match[1].toLowerCase());
  }
  return [...tags];
}

/** Normalize a user-supplied tag filter ("#회의" or "회의"). */
export function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, "").toLowerCase();
}

export async function requireMembership(
  env: Env,
  participant: Participant,
  roomId: string,
): Promise<Room> {
  const room = await env.DB.prepare(
    `SELECT r.id, r.name, r.created_at, r.pinned_message_id
       FROM rooms r
       JOIN room_members m ON m.room_id = r.id
      WHERE r.id = ? AND m.participant_id = ?`,
  )
    .bind(roomId, participant.id)
    .first<{
      id: string;
      name: string;
      created_at: string;
      pinned_message_id: number | null;
    }>();

  if (!room) {
    throw new RoomError(
      `Room '${roomId}' not found, or ${participant.id} is not a member.`,
      404,
    );
  }
  return {
    id: room.id,
    name: room.name,
    createdAt: room.created_at,
    pinnedMessageId: room.pinned_message_id,
  };
}

/** Rooms the caller is a member of, with a one-line activity summary. */
export async function listRooms(
  env: Env,
  participant: Participant,
): Promise<Array<Room & { messageCount: number; lastActivityAt: string | null }>> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.name, r.created_at, r.pinned_message_id,
            COUNT(msg.id) AS message_count,
            MAX(msg.created_at) AS last_activity_at
       FROM rooms r
       JOIN room_members m ON m.room_id = r.id
       LEFT JOIN messages msg ON msg.room_id = r.id
      WHERE m.participant_id = ?
      GROUP BY r.id
      ORDER BY r.id`,
  )
    .bind(participant.id)
    .all<{
      id: string;
      name: string;
      created_at: string;
      pinned_message_id: number | null;
      message_count: number;
      last_activity_at: string | null;
    }>();

  return results.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    pinnedMessageId: r.pinned_message_id,
    messageCount: r.message_count,
    lastActivityAt: r.last_activity_at,
  }));
}

/**
 * Attach reactions, quoted originals, unread counts, the pinned flag,
 * and @mentions to raw message rows. A few small queries regardless of
 * batch size.
 */
async function enrichMessages(
  env: Env,
  room: Room,
  rows: MessageRow[],
): Promise<Message[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => "?").join(",");

  const [reactionRows, memberRows, quoteRows, mentionRows, attachmentRows] =
    await Promise.all([
    env.DB.prepare(
      `SELECT r.message_id, r.emoji, r.participant_id, p.display_name
         FROM reactions r
         JOIN participants p ON p.id = r.participant_id
        WHERE r.message_id IN (${placeholders})
        ORDER BY r.created_at, r.participant_id`,
    )
      .bind(...ids)
      .all<{
        message_id: number;
        emoji: string;
        participant_id: string;
        display_name: string;
      }>(),
    env.DB.prepare(
      `SELECT participant_id, last_read_message_id
         FROM room_members WHERE room_id = ?`,
    )
      .bind(room.id)
      .all<{ participant_id: string; last_read_message_id: number }>(),
    (async () => {
      const quoteIds = [
        ...new Set(rows.map((r) => r.reply_to).filter((v): v is number => v !== null)),
      ];
      if (!quoteIds.length) return { results: [] as Array<{
        id: number; author_id: string; author_name: string;
        author_kind: "human" | "agent"; body: string;
      }> };
      return env.DB.prepare(
        `SELECT msg.id, msg.author_id, p.display_name AS author_name,
                p.kind AS author_kind, msg.body
           FROM messages msg
           JOIN participants p ON p.id = msg.author_id
          WHERE msg.id IN (${quoteIds.map(() => "?").join(",")})`,
      )
        .bind(...quoteIds)
        .all<{
          id: number; author_id: string; author_name: string;
          author_kind: "human" | "agent"; body: string;
        }>();
    })(),
    env.DB.prepare(
      `SELECT message_id, participant_id FROM message_mentions
        WHERE message_id IN (${placeholders})
        ORDER BY message_id, rowid`,
    )
      .bind(...ids)
      .all<{ message_id: number; participant_id: string }>(),
    env.DB.prepare(
      `SELECT id, message_id, name, content_type, size FROM attachments
        WHERE message_id IN (${placeholders})
        ORDER BY message_id, created_at, id`,
    )
      .bind(...ids)
      .all<{
        id: string;
        message_id: number;
        name: string;
        content_type: string;
        size: number;
      }>(),
    ]);

  const attachmentsByMessage = new Map<number, Attachment[]>();
  for (const a of attachmentRows.results) {
    const list = attachmentsByMessage.get(a.message_id) ?? [];
    list.push(attachmentFromRow(a));
    attachmentsByMessage.set(a.message_id, list);
  }

  const mentionsByMessage = new Map<number, string[]>();
  for (const m of mentionRows.results) {
    const list = mentionsByMessage.get(m.message_id) ?? [];
    list.push(m.participant_id);
    mentionsByMessage.set(m.message_id, list);
  }

  const reactionsByMessage = new Map<number, Map<string, ReactionSummary>>();
  for (const r of reactionRows.results) {
    let byEmoji = reactionsByMessage.get(r.message_id);
    if (!byEmoji) reactionsByMessage.set(r.message_id, (byEmoji = new Map()));
    let summary = byEmoji.get(r.emoji);
    if (!summary) {
      byEmoji.set(
        r.emoji,
        (summary = { emoji: r.emoji, count: 0, participantIds: [], participantNames: [] }),
      );
    }
    summary.count++;
    summary.participantIds.push(r.participant_id);
    summary.participantNames.push(r.display_name);
  }

  const quotes = new Map<number, QuotedMessage>(
    quoteRows.results.map((q) => [
      q.id,
      {
        id: q.id, authorId: q.author_id, authorName: q.author_name,
        authorKind: q.author_kind, body: q.body,
      },
    ]),
  );

  return rows.map((r) => ({
    id: r.id,
    roomId: r.room_id,
    authorId: r.author_id,
    authorName: r.author_name,
    authorKind: r.author_kind,
    body: r.body,
    createdAt: r.created_at,
    replyTo: r.reply_to,
    replyToMessage: r.reply_to !== null ? (quotes.get(r.reply_to) ?? null) : null,
    reactions: [...(reactionsByMessage.get(r.id)?.values() ?? [])],
    unreadCount: memberRows.results.filter(
      (m) => m.participant_id !== r.author_id && m.last_read_message_id < r.id,
    ).length,
    pinned: room.pinnedMessageId === r.id,
    mentions: mentionsByMessage.get(r.id) ?? [],
    attachments: attachmentsByMessage.get(r.id) ?? [],
  }));
}

async function fetchMessageRow(
  env: Env,
  roomId: string,
  messageId: number,
): Promise<MessageRow | null> {
  return env.DB.prepare(
    `SELECT ${MESSAGE_COLUMNS}
       FROM messages msg
       JOIN participants p ON p.id = msg.author_id
      WHERE msg.room_id = ? AND msg.id = ?`,
  )
    .bind(roomId, messageId)
    .first<MessageRow>();
}

/** Advance the caller's read receipt (never backwards). */
export async function markRead(
  env: Env,
  participant: Participant,
  roomId: string,
  messageId: number,
): Promise<{ lastReadMessageId: number }> {
  await requireMembership(env, participant, roomId);
  if (!Number.isInteger(messageId) || messageId < 0) {
    throw new RoomError("message_id must be a non-negative integer.");
  }
  await env.DB.prepare(
    `UPDATE room_members
        SET last_read_message_id = MAX(last_read_message_id, ?)
      WHERE room_id = ? AND participant_id = ?`,
  )
    .bind(messageId, roomId, participant.id)
    .run();
  const row = await env.DB.prepare(
    `SELECT last_read_message_id FROM room_members
      WHERE room_id = ? AND participant_id = ?`,
  )
    .bind(roomId, participant.id)
    .first<{ last_read_message_id: number }>();
  return { lastReadMessageId: row?.last_read_message_id ?? messageId };
}

export interface ReadOptions {
  since?: number;
  limit?: number;
  /** Only messages containing this hashtag (with or without '#'). */
  tag?: string;
  /** Only messages containing this keyword (case-insensitive substring). */
  query?: string;
  /**
   * Read from the very beginning (oldest first) instead of the
   * recent-messages default when `since` is 0. Full history is
   * opt-in: agents that re-read the whole room on every wake-up
   * drag stale context (and other agents' old words) into every
   * turn. Cursor reads (`since` > 0) are unaffected.
   */
  fromStart?: boolean;
}

/**
 * Read messages after `since` (a message id cursor), optionally
 * filtered by hashtag or keyword. Returns the messages plus
 * `nextCursor` to pass on the following read.
 *
 * With no cursor (`since` = 0) an unfiltered read returns only the
 * most recent messages (default 20, chronological order) — a
 * catch-up, not the whole history. Pass `fromStart` to page through
 * the full history oldest-first, or an explicit larger `limit` for a
 * bigger recent window.
 *
 * An unfiltered read also advances the caller's read receipt — checking
 * in IS reading. Filtered reads (tag/search) do not, so browsing a tag
 * never marks the whole room read.
 */
export async function readMessages(
  env: Env,
  participant: Participant,
  roomId: string,
  options: ReadOptions = {},
): Promise<{ messages: Message[]; nextCursor: number }> {
  const room = await requireMembership(env, participant, roomId);
  const since = options.since ?? 0;
  const recentOnly = since === 0 && !options.fromStart;
  const limit = Math.min(
    Math.max(options.limit ?? (recentOnly ? DEFAULT_RECENT_LIMIT : 50), 1),
    MAX_READ_LIMIT,
  );
  const tag = options.tag ? normalizeTag(options.tag) : "";
  const query = options.query?.trim() ?? "";
  const filtered = Boolean(tag || query);

  let rows: MessageRow[];
  if (!filtered) {
    // No cursor: newest `limit` messages, flipped back to
    // chronological order. With a cursor (or fromStart): oldest
    // first so paging never skips.
    const { results } = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS}
         FROM messages msg
         JOIN participants p ON p.id = msg.author_id
        WHERE msg.room_id = ? AND msg.id > ?
        ORDER BY msg.id ${recentOnly ? "DESC" : "ASC"}
        LIMIT ?`,
    )
      .bind(roomId, since, limit)
      .all<MessageRow>();
    rows = recentOnly ? results.reverse() : results;
  } else {
    // Narrow with LIKE in SQL, then match exactly in JS (hashtag parsing
    // and substring search share one code path). Rooms are small; the
    // candidate cap keeps this bounded.
    const conditions = ["msg.room_id = ?", "msg.id > ?"];
    const binds: unknown[] = [roomId, since];
    if (tag) {
      conditions.push("msg.body LIKE ? ESCAPE '\\'");
      binds.push(`%#${tag.replace(/[%_\\]/g, "\\$&")}%`);
    }
    if (query) {
      conditions.push("msg.body LIKE ? ESCAPE '\\'");
      binds.push(`%${query.replace(/[%_\\]/g, "\\$&")}%`);
    }
    // Browsing from scratch (since=0) scans newest-first so the
    // candidate cap can only hide *old* matches, never recent ones;
    // the newest `limit` matches come back in chronological order.
    // Cursor paging (since>0) stays oldest-first so pages never skip.
    const newestFirst = since === 0;
    const { results } = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS}
         FROM messages msg
         JOIN participants p ON p.id = msg.author_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY msg.id ${newestFirst ? "DESC" : "ASC"}
        LIMIT ?`,
    )
      .bind(...binds, MAX_FILTER_CANDIDATES)
      .all<MessageRow>();
    const needle = query.toLowerCase();
    rows = results
      .filter(
        (r) =>
          (!tag || extractHashtags(r.body).includes(tag)) &&
          (!query || r.body.toLowerCase().includes(needle)),
      )
      .slice(0, limit);
    if (newestFirst) rows.reverse();
  }

  const messages = await enrichMessages(env, room, rows);
  const nextCursor = messages.length ? messages[messages.length - 1].id : since;

  if (!filtered && nextCursor > since) {
    await markRead(env, participant, roomId, nextCursor);
  }

  return { messages, nextCursor };
}

/** All hashtags used in the room, most-used first, then most recent. */
export async function listTags(
  env: Env,
  participant: Participant,
  roomId: string,
): Promise<TagCount[]> {
  await requireMembership(env, participant, roomId);
  // Newest-first under the candidate cap: in a room with more than
  // MAX_FILTER_CANDIDATES hashtagged messages, counts cover the most
  // recent ones (documented in README) instead of freezing at the
  // oldest 2,000 and hiding every new tag.
  const { results } = await env.DB.prepare(
    `SELECT id, body FROM messages
      WHERE room_id = ? AND body LIKE '%#%'
      ORDER BY id DESC
      LIMIT ?`,
  )
    .bind(roomId, MAX_FILTER_CANDIDATES)
    .all<{ id: number; body: string }>();

  const byTag = new Map<string, TagCount>();
  for (const row of results) {
    for (const tag of extractHashtags(row.body)) {
      const entry = byTag.get(tag) ?? { tag, count: 0, lastMessageId: 0 };
      entry.count++;
      entry.lastMessageId = Math.max(entry.lastMessageId, row.id);
      byTag.set(tag, entry);
    }
  }
  return [...byTag.values()].sort(
    (a, b) => b.count - a.count || b.lastMessageId - a.lastMessageId,
  );
}

/**
 * Post a message as the authenticated participant, optionally quoting
 * one and/or attaching previously uploaded files (attachment_ids from
 * POST /api/rooms/:id/files). Text may be empty when files are attached.
 */
export async function sendMessage(
  env: Env,
  participant: Participant,
  roomId: string,
  text: string,
  replyTo?: number | null,
  attachmentIds?: string[],
): Promise<Message> {
  const room = await requireMembership(env, participant, roomId);

  const attachIds = [...new Set(attachmentIds ?? [])];
  if (attachIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new RoomError(
      `첨부 파일은 한 번에 최대 ${MAX_ATTACHMENTS_PER_MESSAGE}개까지 보낼 수 있어요.`,
    );
  }
  if (attachIds.length) {
    // Only the sender's own, still-unattached uploads in this room.
    const { results } = await env.DB.prepare(
      `SELECT id FROM attachments
        WHERE id IN (${attachIds.map(() => "?").join(",")})
          AND room_id = ? AND uploader_id = ? AND message_id IS NULL`,
    )
      .bind(...attachIds, roomId, participant.id)
      .all<{ id: string }>();
    if (results.length !== attachIds.length) {
      throw new RoomError(
        "첨부할 수 없는 파일이 있어요. 본인이 이 방에 올린, 아직 보내지 않은 파일만 첨부할 수 있어요.",
        400,
      );
    }
  }

  await checkSendLimits(env, participant, roomId);

  const body = text.trim();
  if (!body && !attachIds.length) {
    throw new RoomError("Message text must not be empty.");
  }
  if (body.length > MAX_MESSAGE_CHARS) {
    throw new RoomError(
      `Message is ${body.length} chars; limit is ${MAX_MESSAGE_CHARS}.`,
    );
  }

  let replyToId: number | null = null;
  if (replyTo !== undefined && replyTo !== null) {
    if (!Number.isInteger(replyTo) || replyTo <= 0) {
      throw new RoomError("reply_to must be a positive message id.");
    }
    const target = await fetchMessageRow(env, roomId, replyTo);
    if (!target) {
      throw new RoomError(`Message ${replyTo} not found in room '${roomId}'.`, 404);
    }
    replyToId = replyTo;
  }

  const row = await env.DB.prepare(
    `INSERT INTO messages (room_id, author_id, body, reply_to)
     VALUES (?, ?, ?, ?)
     RETURNING id, created_at`,
  )
    .bind(roomId, participant.id, body, replyToId)
    .first<{ id: number; created_at: string }>();

  if (!row) throw new RoomError("Failed to store message.", 500);

  if (attachIds.length) {
    // Claim atomically: the pre-check above can race a concurrent send
    // with the same attachment_ids, so verify every row actually moved.
    // On a lost race, remove the just-inserted message instead of
    // leaving an attachment-less copy behind.
    const claimed = await env.DB.prepare(
      `UPDATE attachments SET message_id = ?
        WHERE id IN (${attachIds.map(() => "?").join(",")})
          AND message_id IS NULL`,
    )
      .bind(row.id, ...attachIds)
      .run();
    if (claimed.meta.changes !== attachIds.length) {
      await env.DB.prepare(`DELETE FROM messages WHERE id = ?`)
        .bind(row.id)
        .run();
      throw new RoomError(
        "첨부 파일이 이미 다른 메시지에 사용됐어요. 다시 시도해 주세요.",
        409,
      );
    }
  }

  // @mentions resolve against current room members (id, display name,
  // aliases). Unknown @names are ignored.
  const { results: memberRows } = await env.DB.prepare(
    `SELECT p.id, p.display_name, p.aliases
       FROM room_members m
       JOIN participants p ON p.id = m.participant_id
      WHERE m.room_id = ? AND p.deleted_at IS NULL`,
  )
    .bind(roomId)
    .all<{ id: string; display_name: string; aliases: string }>();
  const candidates: MentionCandidate[] = memberRows.map((m) => ({
    id: m.id,
    displayName: m.display_name,
    aliases: parseAliases(m.aliases),
  }));
  const mentioned = parseMentions(body, candidates);
  if (mentioned.length) {
    await env.DB.batch(
      mentioned.map((participantId) =>
        env.DB.prepare(
          `INSERT OR IGNORE INTO message_mentions (message_id, participant_id)
           VALUES (?, ?)`,
        ).bind(row.id, participantId),
      ),
    );
  }

  // The sender has obviously read up to their own message.
  await markRead(env, participant, roomId, row.id);

  const stored = await fetchMessageRow(env, roomId, row.id);
  const [message] = await enrichMessages(env, room, stored ? [stored] : []);
  return message;
}

/**
 * Add/change the caller's reaction on a message, or remove it when
 * `emoji` is null. One reaction per participant per message.
 */
export async function reactToMessage(
  env: Env,
  participant: Participant,
  roomId: string,
  messageId: number,
  emoji: string | null,
): Promise<{ messageId: number; reactions: ReactionSummary[] }> {
  const room = await requireMembership(env, participant, roomId);
  const target = await fetchMessageRow(env, roomId, messageId);
  if (!target) {
    throw new RoomError(`Message ${messageId} not found in room '${roomId}'.`, 404);
  }

  if (emoji === null) {
    await env.DB.prepare(
      `DELETE FROM reactions WHERE message_id = ? AND participant_id = ?`,
    )
      .bind(messageId, participant.id)
      .run();
  } else {
    if (!(REACTION_EMOJIS as readonly string[]).includes(emoji)) {
      throw new RoomError(
        `Reaction must be one of: ${REACTION_EMOJIS.join(" ")}`,
      );
    }
    await env.DB.prepare(
      `INSERT INTO reactions (message_id, participant_id, emoji)
       VALUES (?, ?, ?)
       ON CONFLICT(message_id, participant_id)
       DO UPDATE SET emoji = excluded.emoji, created_at = datetime('now')`,
    )
      .bind(messageId, participant.id, emoji)
      .run();
  }

  const [message] = await enrichMessages(env, room, [target]);
  return { messageId, reactions: message.reactions };
}

/** Pin a message as the room notice (공지), or unpin with null. Admin only. */
export async function pinMessage(
  env: Env,
  participant: Participant,
  roomId: string,
  messageId: number | null,
): Promise<{ pinnedMessage: Message | null }> {
  const room = await requireMembership(env, participant, roomId);
  if (!participant.isAdmin) {
    throw new RoomError("Only an admin can pin a notice.", 403);
  }
  if (messageId !== null) {
    const target = await fetchMessageRow(env, roomId, messageId);
    if (!target) {
      throw new RoomError(`Message ${messageId} not found in room '${roomId}'.`, 404);
    }
  }
  await env.DB.prepare(`UPDATE rooms SET pinned_message_id = ? WHERE id = ?`)
    .bind(messageId, roomId)
    .run();

  if (messageId === null) return { pinnedMessage: null };
  const updatedRoom = { ...room, pinnedMessageId: messageId };
  const row = await fetchMessageRow(env, roomId, messageId);
  const [pinnedMessage] = await enrichMessages(env, updatedRoom, row ? [row] : []);
  return { pinnedMessage: pinnedMessage ?? null };
}

/** Who is in the room, when each last spoke/read, and the pinned notice. */
export async function roomStatus(
  env: Env,
  participant: Participant,
  roomId: string,
): Promise<RoomStatus> {
  const room = await requireMembership(env, participant, roomId);

  const { results } = await env.DB.prepare(
    `SELECT p.id, p.display_name, p.kind, p.aliases, p.suggested_name, m.last_read_message_id,
            (SELECT MAX(created_at) FROM messages
              WHERE room_id = ? AND author_id = p.id) AS last_message_at
       FROM room_members m
       JOIN participants p ON p.id = m.participant_id
      WHERE m.room_id = ?
      ORDER BY p.kind DESC, p.id`, // humans first, then agents by id
  )
    .bind(roomId, roomId)
    .all<{
      id: string;
      display_name: string;
      kind: "human" | "agent";
      aliases: string;
      suggested_name: string | null;
      last_read_message_id: number;
      last_message_at: string | null;
    }>();

  const totals = await env.DB.prepare(
    `SELECT COUNT(*) AS message_count, MAX(created_at) AS last_activity_at
       FROM messages WHERE room_id = ?`,
  )
    .bind(roomId)
    .first<{ message_count: number; last_activity_at: string | null }>();

  let pinnedMessage: Message | null = null;
  if (room.pinnedMessageId !== null) {
    const row = await fetchMessageRow(env, roomId, room.pinnedMessageId);
    if (row) {
      [pinnedMessage] = await enrichMessages(env, room, [row]);
    }
  }

  const myReceipt =
    results.find((r) => r.id === participant.id)?.last_read_message_id ?? 0;
  const mentionTotals = await env.DB.prepare(
    `SELECT COUNT(*) AS mention_count
       FROM message_mentions mm
       JOIN messages msg ON msg.id = mm.message_id
      WHERE msg.room_id = ? AND mm.participant_id = ?
        AND mm.message_id > ? AND msg.author_id != ?`,
  )
    .bind(roomId, participant.id, myReceipt, participant.id)
    .first<{ mention_count: number }>();

  return {
    room,
    participants: results.map((r) => {
      const aliases = parseAliases(r.aliases);
      return {
        id: r.id,
        displayName: r.display_name,
        kind: r.kind,
        aliases,
        mentionName: mentionNameFor({
          id: r.id,
          displayName: r.display_name,
          aliases,
        }),
        needsNaming: needsNaming({
          id: r.id,
          displayName: r.display_name,
          kind: r.kind,
          aliases,
        }),
        suggestedName: r.suggested_name,
        lastMessageAt: r.last_message_at,
        lastReadMessageId: r.last_read_message_id,
      };
    }),
    messageCount: totals?.message_count ?? 0,
    lastActivityAt: totals?.last_activity_at ?? null,
    pinnedMessage,
    mentionsForMe: mentionTotals?.mention_count ?? 0,
  };
}

/**
 * Activity metadata for one room (see RoomPulse), served only to a
 * caller holding the PULSE_KEY secret (checked in src/index.ts).
 * Deliberately metadata-only: counts, the newest message id, its
 * author's participant id, who it @mentions, and its timestamp. A
 * watcher polls this and wakes an agent only when lastMessageId
 * advances past the value it last saw. 404 for an unknown room.
 */
export async function roomPulse(
  env: Env,
  roomId: string,
): Promise<RoomPulse> {
  const room = await env.DB.prepare(`SELECT id FROM rooms WHERE id = ?`)
    .bind(roomId)
    .first<{ id: string }>();
  if (!room) {
    throw new RoomError(`Room '${roomId}' not found.`, 404);
  }

  const [totals, last] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS message_count FROM messages WHERE room_id = ?`,
    )
      .bind(roomId)
      .first<{ message_count: number }>(),
    env.DB.prepare(
      `SELECT id, author_id, created_at FROM messages
        WHERE room_id = ?
        ORDER BY id DESC
        LIMIT 1`,
    )
      .bind(roomId)
      .first<{ id: number; author_id: string; created_at: string }>(),
  ]);

  let lastMentions: string[] = [];
  if (last) {
    const { results: mentionRows } = await env.DB.prepare(
      `SELECT participant_id FROM message_mentions
        WHERE message_id = ? ORDER BY rowid`,
    )
      .bind(last.id)
      .all<{ participant_id: string }>();
    lastMentions = mentionRows.map((m) => m.participant_id);
  }

  return {
    room: roomId,
    messageCount: totals?.message_count ?? 0,
    lastMessageId: last?.id ?? 0,
    lastSenderId: last?.author_id ?? null,
    lastMentions,
    // SQLite datetime('now') is "YYYY-MM-DD HH:MM:SS" in UTC; emit ISO.
    updatedAt: last
      ? `${last.created_at.replace(" ", "T")}Z`
      : null,
  };
}

/**
 * Incremental sync for polling clients: messages newer than `since`
 * (same cursor semantics as readMessages, including advancing the
 * caller's read receipt), plus the mutable state of older messages —
 * every reaction summary in the room (proportional to reactions, not
 * messages) and the pinned message id. Clients merge this into their
 * cached history instead of refetching the whole room every poll.
 * Unread counts are derived from room_status participants.
 */
export async function syncRoom(
  env: Env,
  participant: Participant,
  roomId: string,
  since = 0,
  limit = 200,
): Promise<RoomSync> {
  const room = await requireMembership(env, participant, roomId);
  const cappedLimit = Math.min(Math.max(limit, 1), MAX_READ_LIMIT);
  const { messages, nextCursor } = await readMessages(
    env,
    participant,
    roomId,
    { since, limit: cappedLimit, fromStart: true },
  );

  const { results: reactionRows } = await env.DB.prepare(
    `SELECT r.message_id, r.emoji, r.participant_id, p.display_name
       FROM reactions r
       JOIN messages msg ON msg.id = r.message_id
       JOIN participants p ON p.id = r.participant_id
      WHERE msg.room_id = ?
      ORDER BY r.message_id, r.created_at, r.participant_id`,
  )
    .bind(roomId)
    .all<{
      message_id: number;
      emoji: string;
      participant_id: string;
      display_name: string;
    }>();

  const reactions: Record<string, ReactionSummary[]> = {};
  for (const r of reactionRows) {
    const list = (reactions[String(r.message_id)] ??= []);
    let summary = list.find((entry) => entry.emoji === r.emoji);
    if (!summary) {
      summary = { emoji: r.emoji, count: 0, participantIds: [], participantNames: [] };
      list.push(summary);
    }
    summary.count++;
    summary.participantIds.push(r.participant_id);
    summary.participantNames.push(r.display_name);
  }

  return {
    messages,
    nextCursor,
    hasMore: messages.length === cappedLimit,
    reactions,
    pinnedMessageId: room.pinnedMessageId,
  };
}
