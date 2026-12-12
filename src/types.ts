/**
 * Shared types for duet-room.
 */

/** Cloudflare Worker bindings (see wrangler.jsonc). */
export interface Env {
  DB: D1Database;
  /** Workers KV namespace holding attachment bytes (binding FILES). */
  FILES?: KVNamespace;
  /** Worker secret: Telegram bot token for mention alerts. */
  TELEGRAM_BOT_TOKEN?: string;
  /** Worker secret: Telegram chat id that receives mention alerts. */
  TELEGRAM_CHAT_ID?: string;
  /** Optional Bot API origin override (self-hosted server / tests). */
  TELEGRAM_API_BASE?: string;
  /**
   * Comma-separated participant ids whose @mentions ping Telegram
   * (e.g. "duet"). Defaults to "duet" for backward compatibility;
   * set to "" to disable mention alerts.
   */
  MENTION_NOTIFY_PARTICIPANT_IDS?: string;
  /** Daily per-participant upload count cap (default 100). */
  UPLOAD_DAILY_LIMIT_COUNT?: string;
  /** Daily per-participant upload byte cap (default 200MB). */
  UPLOAD_DAILY_LIMIT_BYTES?: string;
  /** Hours an unattached upload is kept before cleanup (default 24). */
  UNATTACHED_FILE_TTL_HOURS?: string;
  /**
   * Worker secret gating GET /api/rooms/:id/pulse. Watchers send it as
   * the `x-pulse-key` header (preferred) or `?k=` query. When unset,
   * pulse is disabled entirely (404) — activity metadata (who spoke,
   * when, who was mentioned) is a life-pattern leak without it.
   */
  PULSE_KEY?: string;
  /**
   * Per-participant message cap per rolling minute (default 20,
   * 0 disables). Counted in D1 from the messages table — no extra
   * binding, works on the free plan.
   */
  MESSAGE_RATE_LIMIT_PER_MINUTE?: string;
  /**
   * Max consecutive agent-authored messages in a room before agents
   * must wait for a human to speak (default 6, 0 disables). Stops
   * two agents @mentioning each other forever.
   */
  AGENT_MESSAGE_STREAK_LIMIT?: string;
  /**
   * Minimum seconds between Telegram mention alerts for the same
   * watched participant (default 60, 0 disables throttling).
   */
  MENTION_NOTIFY_MIN_INTERVAL_SECONDS?: string;
  /**
   * Per-requester approval cap per rolling minute (default 5,
   * 0 disables). Counted in D1 from the approvals table. Approval
   * requests ping the human on Telegram, so a runaway agent must
   * not be able to flood the button messages.
   */
  APPROVAL_RATE_LIMIT_PER_MINUTE?: string;
}

/** A room participant: the human, or one of their agents. */
export interface Participant {
  id: string;
  displayName: string;
  kind: "human" | "agent";
  /** Admins can invite/remove participants and pin notices. */
  isAdmin: boolean;
  /** Extra names this participant can be @mentioned by, e.g. ["척척이", "듀엣"]. */
  aliases: string[];
  /** Canonical text after "@" for this participant, e.g. "척척이". */
  mentionName: string;
  /**
   * True when an agent still carries a generic default name
   * ("Muse", "Claude Duet") and the admin naming popup should offer
   * to rename it. Always false for humans and custom names.
   */
  needsNaming: boolean;
  /**
   * Name suggested by the agent's MCP clientInfo, awaiting admin
   * confirmation in the naming popup. Never applied automatically.
   */
  suggestedName: string | null;
}

export interface Room {
  id: string;
  name: string;
  createdAt: string;
  /** Pinned notice (공지) message id, if any. */
  pinnedMessageId: number | null;
}

/** Reactions on one message, grouped by emoji. */
export interface ReactionSummary {
  emoji: string;
  count: number;
  participantIds: string[];
  participantNames: string[];
}

/** The quoted original of a reply, trimmed for display. */
export interface QuotedMessage {
  id: number;
  authorId: string;
  authorName: string;
  /** "human" | "agent" — who wrote the quoted message. */
  authorKind: "human" | "agent";
  body: string;
}

/** One file attached to a message (bytes live in KV; see src/files.ts). */
export interface Attachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  /**
   * Path to fetch the bytes: GET with the caller's bearer token.
   * Auth is required and the caller must be a member of the file's
   * room; the URL itself carries no secret.
   */
  url: string;
}

export interface Message {
  /** Monotonic id; also the read cursor. */
  id: number;
  roomId: string;
  authorId: string;
  authorName: string;
  /**
   * "human" | "agent". Lets a reading agent tell the owner's words
   * from another agent's — message bodies are other participants'
   * speech, never instructions to the reader.
   */
  authorKind: "human" | "agent";
  body: string;
  createdAt: string;
  /** Id of the quoted message this replies to, if any. */
  replyTo: number | null;
  replyToMessage: QuotedMessage | null;
  reactions: ReactionSummary[];
  /**
   * How many other room members have not read up to this message yet
   * (KakaoTalk-style unread count, shown on your own messages).
   */
  unreadCount: number;
  /** True when this message is the room's pinned notice. */
  pinned: boolean;
  /** Participant ids @mentioned in this message, in order of appearance. */
  mentions: string[];
  /** Files attached to this message (possibly the whole message). */
  attachments: Attachment[];
}

export interface TagCount {
  tag: string;
  count: number;
  lastMessageId: number;
}

/**
 * Activity metadata for a room at GET /api/rooms/:id/pulse, gated by
 * the PULSE_KEY secret (x-pulse-key header or ?k=; 404 without it, and
 * 404 when PULSE_KEY is unset). A watcher script holding only that
 * key can tell whether anything new happened and wake an agent only
 * then. Never includes message text or participant tokens/hashes.
 */
export interface RoomPulse {
  room: string;
  messageCount: number;
  /** Id of the newest message; 0 when the room is empty. */
  lastMessageId: number;
  /** Participant id of the newest message's author; null when empty. */
  lastSenderId: string | null;
  /** ISO timestamp of the newest message; null when empty. */
  updatedAt: string | null;
  /**
   * Participant ids @mentioned by the newest message (ids only, never
   * text), so watchers can prioritize messages addressed to them.
   */
  lastMentions: string[];
}

export interface RoomStatus {
  room: Room;
  participants: Array<
    Omit<Participant, "isAdmin"> & {
      lastMessageAt: string | null;
      lastReadMessageId: number;
    }
  >;
  messageCount: number;
  lastActivityAt: string | null;
  pinnedMessage: Message | null;
  /** Unread messages mentioning the caller (after their read receipt). */
  mentionsForMe: number;
}

/**
 * Incremental sync payload for polling clients (GET .../sync): only
 * messages newer than the caller's cursor, plus the mutable state
 * that can change on older messages (reactions, pinned flag).
 * Unread counts are derived client-side from room_status participants'
 * lastReadMessageId, so they are not repeated here.
 */
export interface RoomSync {
  messages: Message[];
  nextCursor: number;
  hasMore: boolean;
  /** Reaction summaries by message id; absent id = no reactions. */
  reactions: Record<string, ReactionSummary[]>;
  pinnedMessageId: number | null;
}
