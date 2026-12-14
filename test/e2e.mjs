#!/usr/bin/env node
/**
 * End-to-end test: three participants, one room, two doors.
 *
 *   user  -> REST API            (the human, via plain HTTP)
 *   duet  -> MCP tools           (Claude Duet's door: streamable HTTP MCP)
 *   muse  -> client/muse-room.mjs (Muse's door: the CLI in this repo)
 *
 * The test is self-contained: it creates a throwaway local D1 database,
 * applies schema.sql, seeds the fixed dev tokens, boots `wrangler dev`,
 * runs the conversation, and shuts everything down.
 *
 * Run:  npm run test:e2e
 */

import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const PORT = 8700 + Math.floor(Math.random() * 200);
const BASE = `http://localhost:${PORT}`;
const TOKENS = {
  user: "dev-token-user-do-not-use-in-prod",
  duet: "dev-token-duet-do-not-use-in-prod",
  muse: "dev-token-muse-do-not-use-in-prod",
};
const MARK = `e2e-${Date.now()}`; // unique per run, so reruns never confuse reads

let failures = 0;
function check(label, condition) {
  console.log(`${condition ? "  ok " : "FAIL "} ${label}`);
  if (!condition) failures++;
}

async function rest(token, path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function museCli(args) {
  return execFileSync("node", ["client/muse-room.mjs", ...args], {
    encoding: "utf8",
    env: { ...process.env, DUET_ROOM_URL: BASE, DUET_ROOM_TOKEN: TOKENS.muse },
  });
}

async function waitForHealth(deadlineMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev did not come up in time");
}

// --- setup: throwaway local D1 + schema + fixed-token seed -----------------
const stateDir = mkdtempSync(join(tmpdir(), "duet-room-e2e-"));
// Wrangler child processes: non-interactive, no metrics, and no proxy env
// (some sandboxed environments route wrangler's local calls through a proxy
// that makes even --local commands hang).
const wranglerEnv = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
for (const k of Object.keys(wranglerEnv)) {
  if (/proxy/i.test(k)) delete wranglerEnv[k];
}
const wrangler = (args) =>
  execFileSync("npx", ["wrangler", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: wranglerEnv,
  });

console.log("Setting up local D1 (schema + seed)...");
wrangler([
  "d1", "execute", "duet-room", "--local",
  `--persist-to=${stateDir}`, "--file=schema.sql",
]);
const seedSql = execFileSync("node", ["scripts/seed.mjs", "--fixed"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"], // tokens go to stderr; not needed here
});
const seedFile = join(stateDir, "seed.sql");
writeFileSync(seedFile, seedSql);
wrangler([
  "d1", "execute", "duet-room", "--local",
  `--persist-to=${stateDir}`, `--file=${seedFile}`,
]);
// A second room only the user belongs to, for attachment ACL checks.
const secretSql = join(stateDir, "secret-room.sql");
writeFileSync(secretSql, [
  "INSERT INTO rooms (id, name) VALUES ('secret', 'Secret');",
  "INSERT INTO room_members (room_id, participant_id) VALUES ('secret', 'user');",
].join("\n"));
wrangler([
  "d1", "execute", "duet-room", "--local",
  `--persist-to=${stateDir}`, `--file=${secretSql}`,
]);

// Mock Telegram Bot API: records sendMessage calls so the mention
// notification can be verified without a real bot. The Worker is
// pointed at it via TELEGRAM_API_BASE (default: api.telegram.org).
const telegramCalls = [];
const telegramMock = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    telegramCalls.push({
      method: req.method,
      url: req.url,
      body: JSON.parse(raw || "{}"),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: { message_id: 1000 + telegramCalls.length } }));
  });
});
await new Promise((resolve) => telegramMock.listen(0, "127.0.0.1", resolve));
const telegramBase = `http://127.0.0.1:${telegramMock.address().port}`;
const TELEGRAM_CHAT_ID = "424242";

console.log(`Starting wrangler dev on :${PORT}...`);
const server = spawn(
  "npx",
  [
    "wrangler", "dev", "--port", String(PORT), `--persist-to=${stateDir}`,
    "--var", "TELEGRAM_BOT_TOKEN:e2e-fake-bot-token",
    "--var", `TELEGRAM_CHAT_ID:${TELEGRAM_CHAT_ID}`,
    "--var", `TELEGRAM_API_BASE:${telegramBase}`,
    "--var", "UPLOAD_DAILY_LIMIT_COUNT:12",
    "--var", "PULSE_KEY:e2e-pulse-key",
    "--var", "MESSAGE_RATE_LIMIT_PER_MINUTE:40",
    "--var", "MENTION_NOTIFY_MIN_INTERVAL_SECONDS:0",
    "--var", "APPROVAL_RATE_LIMIT_PER_MINUTE:3",
  ],
  { stdio: ["ignore", "pipe", "pipe"], env: wranglerEnv, detached: true },
);
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

try {
  await waitForHealth();
  // Local D1 can 500 on the very first queries while miniflare warms up;
  // poll an authenticated read until it answers before starting.
  for (let i = 0; ; i++) {
    const probe = await rest(TOKENS.user, "/api/rooms");
    if (probe.status === 200) break;
    if (i > 30) throw new Error(`API never became ready (last ${probe.status})`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const home = await fetch(`${BASE}/`);
  const homeHtml = await home.text();
  check("web chat UI is served at /",
    home.status === 200 &&
      (home.headers.get("cache-control") ?? "").includes("no-store") &&
      homeHtml.includes("v0.12.0") &&
      homeHtml.includes("js-error-banner") &&
      homeHtml.includes("unhandledrejection") &&
      homeHtml.includes("오류: ") &&
      // Regression: the page is a TS template literal; a single backslash
      // once shipped /p{Extended_Pictographic}/u, a parse error that
      // killed every button on mobile.
      homeHtml.includes("\\\\p{Extended_Pictographic}") &&
      !homeHtml.includes("/p{Extended_Pictographic}") &&
      (home.headers.get("content-type") ?? "").includes("text/html") &&
      homeHtml.includes("듀엣방") &&
      homeHtml.includes("토큰 변경") &&
      homeHtml.includes("참여자 관리") &&
      homeHtml.includes("이모티콘") &&
      homeHtml.includes("해시태그") &&
      homeHtml.includes("메시지 검색") &&
      homeHtml.includes("토큰이 맞지 않아요. 토큰 변경에서 다시 넣어주세요.") &&
      homeHtml.includes("메시지를 불러오지 못했어요") &&
      homeHtml.includes("다시 시도") &&
      homeHtml.includes("mention-popup") &&
      homeHtml.includes("멘션할 참여자를 골라주세요") &&
      homeHtml.includes("mentioned-me") &&
      homeHtml.includes("attach-toggle") &&
      homeHtml.includes("파일 첨부") &&
      homeHtml.includes("attach-tray") &&
      homeHtml.includes("image-overlay") &&
      homeHtml.includes("에이전트 이름 정하기") &&
      homeHtml.includes("naming-never") &&
      homeHtml.includes("이름 수정"));
  // The served inline scripts must at least parse (a template-literal
  // escaping bug once shipped a SyntaxError that killed the mobile UI).
  const scriptBlocks = [...homeHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1]);
  let scriptsParse = scriptBlocks.length >= 2;
  for (const code of scriptBlocks) {
    try { new Function(code); } catch { scriptsParse = false; }
  }
  check("served inline scripts parse", scriptsParse);
  // Attachment UX regressions (v0.7.1): file drops anywhere on the page
  // must attach instead of navigating the browser to the file, and the
  // composer buttons must stay visible (flex shrink guards).
  check("document-level file drop handlers + drop overlay served",
    homeHtml.includes('document.addEventListener("dragenter"') &&
      homeHtml.includes('document.addEventListener("dragover"') &&
      homeHtml.includes('document.addEventListener("dragleave"') &&
      homeHtml.includes('document.addEventListener("drop"') &&
      homeHtml.includes("dragHasFiles") &&
      homeHtml.includes("drop-overlay") &&
      homeHtml.includes("여기에 놓으면 첨부돼요") &&
      !homeHtml.includes("appEl.addEventListener"));
  const composerHtml = homeHtml.slice(homeHtml.indexOf('id="composer"'),
    homeHtml.indexOf("</form>", homeHtml.indexOf('id="composer"')));
  check("composer keeps attach/emoji/input/send controls",
    composerHtml.indexOf('id="attach-toggle"') !== -1 &&
      composerHtml.indexOf('id="attach-toggle"') < composerHtml.indexOf('id="message-input"') &&
      composerHtml.includes('id="emoji-toggle"') &&
      composerHtml.includes('id="send"') &&
      // flex guards so the textarea cannot squeeze the buttons out
      homeHtml.includes("min-width: 0; min-height: 44px") &&
      homeHtml.includes("#send { flex: 0 0 auto") &&
      homeHtml.includes("min-height: 0;\n      overflow-y: auto"));
  // Scroll-jump regressions (v0.7.2): scrolling to the bottom then
  // waiting for a poll bounced the view upward, because every poll
  // rebuilt the list with unsized attachment imgs (0px until load,
  // up to 320px after) and scrollToBottom measured the collapsed
  // height. Guards: unchanged polls skip the rebuild, img boxes are
  // reserved from cached natural sizes, cached object URLs are
  // assigned synchronously, and pinning is tracked from real scrolls.
  check("scroll position survives polls (signature skip + pin tracking)",
    homeHtml.includes("lastRenderSignature") &&
      homeHtml.includes("signature !== lastRenderSignature") &&
      homeHtml.includes("stickToBottom") &&
      homeHtml.includes("suppressScrollTracking") &&
      homeHtml.includes("overflow-anchor: none") &&
      homeHtml.includes("requestAnimationFrame"));
  check("polling is incremental (sync cursor merge, local filter)",
    homeHtml.includes("/sync?since=") &&
      homeHtml.includes("syncCursor") &&
      homeHtml.includes("visibleMessages") &&
      homeHtml.includes("applyMutableState"));
  check("attachment images reserve their box before load",
    homeHtml.includes("imageSizeCache") &&
      homeHtml.includes("applyImageSize") &&
      homeHtml.includes("aspect-ratio: 4 / 3") &&
      homeHtml.includes("img.src = fileUrlCache[att.id]") &&
      homeHtml.includes("naturalWidth"));
  const apiRes = await fetch(`${BASE}/api/rooms`, {
    headers: { authorization: `Bearer ${TOKENS.user}` },
  });
  check("API JSON is no-store (mobile WebKit must not cache polls)",
    (apiRes.headers.get("cache-control") ?? "").includes("no-store"));
  check("chat page forbids framing (clickjacking defense)",
    (home.headers.get("content-security-policy") ?? "").includes("frame-ancestors 'none'") &&
      home.headers.get("x-frame-options") === "DENY");
  const health = await fetch(`${BASE}/health`).then((r) => r.json());
  check("health reports version 0.12.0", health.ok === true && health.version === "0.12.0");

  console.log("\n--- conversation transcript ---");

  // 1. The human opens the room over REST.
  const userText = `Morning, both of you! (${MARK})`;
  const posted = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: userText }),
  });
  check("user can post via REST", posted.status === 201);
  console.log(`[user] ${userText}`);

  // 2. Duet connects over MCP, lists rooms, reads, replies.
  const duet = new Client({ name: "duet-e2e", version: "0.1.0" });
  await duet.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKENS.duet}` } },
    }),
  );
  const toolJson = async (name, args = {}) => {
    const result = await duet.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text);
  };

  const { rooms } = await toolJson("list_rooms");
  check("duet sees the lobby via MCP list_rooms",
    rooms.some((r) => r.id === "lobby"));

  const firstRead = await toolJson("read_messages", { room_id: "lobby", since: 0 });
  const seenByDuet = firstRead.messages.filter((m) => m.body.includes(MARK));
  check("duet reads the user's message", seenByDuet.length === 1);
  check("message is attributed to the user", seenByDuet[0]?.authorId === "user");
  check("MCP read is compact by default (no roomId/unreadCount, authorKind kept)",
    seenByDuet[0].authorKind === "human" &&
      !("roomId" in seenByDuet[0]) && !("unreadCount" in seenByDuet[0]));
  const fullRead = await toolJson("read_messages",
    { room_id: "lobby", since: 0, compact: false });
  check("MCP compact=false returns the full shape",
    fullRead.messages[0].roomId === "lobby" &&
      typeof fullRead.messages[0].unreadCount === "number");

  const duetText = `Morning! I checked the calendar — nothing urgent. (${MARK})`;
  await toolJson("send_message", { room_id: "lobby", text: duetText });
  console.log(`[duet] ${duetText}`);

  // 3. Muse joins through the CLI client.
  const museRead = museCli(["read", "lobby", "--since", "0"]);
  check("muse CLI reads user + duet messages",
    museRead.includes(userText) && museRead.includes(duetText));

  const museText = `I'll draft today's plan and drop it here. (${MARK})`;
  museCli(["send", "lobby", museText]);
  console.log(`[muse] ${museText}`);

  // 4. Duet catches up with its cursor: only Muse's message is new.
  const catchUp = await toolJson("read_messages", {
    room_id: "lobby",
    since: firstRead.nextCursor,
  });
  const newBodies = catchUp.messages.map((m) => m.body);
  check("cursor read returns only new messages",
    newBodies.some((b) => b === museText) &&
      !newBodies.some((b) => b === userText));

  // 5. Room status shows all three participants.
  const status = await toolJson("room_status", { room_id: "lobby" });
  const ids = status.participants.map((p) => p.id).sort();
  check("room_status lists user, duet, muse",
    JSON.stringify(ids) === JSON.stringify(["duet", "muse", "user"]));
  check("everyone has spoken",
    status.participants.every((p) => p.lastMessageAt !== null));

  // 6. Auth: a bad token is rejected on both doors.
  const badRest = await rest("not-a-token", "/api/rooms");
  check("bad token rejected on REST (401)", badRest.status === 401);
  const badMcp = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  check("missing token rejected on MCP (401)", badMcp.status === 401);

  await duet.close();

  // 7. Participant management: only the admin (user) may invite/remove.
  console.log("\n--- participant management ---");
  const meUser = await rest(TOKENS.user, "/api/me");
  check("/api/me identifies the admin",
    meUser.status === 200 && meUser.data.participant.id === "user" &&
      meUser.data.participant.isAdmin === true);
  const meDuet = await rest(TOKENS.duet, "/api/me");
  check("/api/me identifies a non-admin agent",
    meDuet.status === 200 && meDuet.data.participant.isAdmin === false);

  const forbiddenList = await rest(TOKENS.duet, "/api/participants");
  check("non-admin cannot list participants (403)", forbiddenList.status === 403);
  const forbiddenCreate = await rest(TOKENS.duet, "/api/participants", {
    method: "POST",
    body: JSON.stringify({ display_name: "Nope", kind: "human" }),
  });
  check("non-admin cannot invite (403)", forbiddenCreate.status === 403);
  const forbiddenDelete = await rest(TOKENS.duet, "/api/participants/muse", {
    method: "DELETE",
  });
  check("non-admin cannot remove participants (403)", forbiddenDelete.status === 403);

  const inviteHuman = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({ id: "friend", display_name: "Friend", kind: "human" }),
  });
  check("admin invites a human (201 + token once)",
    inviteHuman.status === 201 &&
      inviteHuman.data.participant.id === "friend" &&
      typeof inviteHuman.data.token === "string" &&
      inviteHuman.data.token.length > 10);
  const friendToken = inviteHuman.data.token;

  const duplicate = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({ id: "friend", display_name: "Again", kind: "human" }),
  });
  check("duplicate id rejected (409)", duplicate.status === 409);

  const badId = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({ id: "Bad Id!", display_name: "Bad", kind: "human" }),
  });
  check("invalid id rejected (400)", badId.status === 400);

  const inviteAgent = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({ display_name: "Helper Agent", kind: "agent" }),
  });
  check("admin invites an agent (generated id + token)",
    inviteAgent.status === 201 &&
      inviteAgent.data.participant.kind === "agent" &&
      typeof inviteAgent.data.token === "string");
  const helperToken = inviteAgent.data.token;
  const helperId = inviteAgent.data.participant.id;

  const list = await rest(TOKENS.user, "/api/participants");
  const listedIds = list.data.participants.map((x) => x.id);
  check("participant list shows originals + invitees, no hashes",
    list.status === 200 &&
      ["user", "duet", "muse", "friend", helperId].every((id) => listedIds.includes(id)) &&
      !JSON.stringify(list.data).includes("token_hash") &&
      !JSON.stringify(list.data).includes("tokenHash"));

  // Invited human: REST read + post.
  const friendText = `Hi everyone, thanks for the invite! (${MARK})`;
  const friendPost = await rest(friendToken, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: friendText }),
  });
  check("invited human can post via REST", friendPost.status === 201);
  const friendRead = await rest(friendToken, "/api/rooms/lobby/messages?since=0");
  check("invited human can read the room",
    friendRead.status === 200 &&
      friendRead.data.messages.some((m) => m.body === userText));

  // Invited agent: MCP tools.
  const helper = new Client({ name: "helper-e2e", version: "0.1.0" });
  await helper.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${helperToken}` } },
    }),
  );
  const helperJson = async (name, args = {}) => {
    const result = await helper.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text);
  };
  const helperRooms = await helperJson("list_rooms");
  check("invited agent sees the lobby via MCP",
    helperRooms.rooms.some((r) => r.id === "lobby"));
  const helperText = `Helper agent checking in. (${MARK})`;
  await helperJson("send_message", { room_id: "lobby", text: helperText });
  const helperRead = await helperJson("read_messages", { room_id: "lobby", since: 0 });
  check("invited agent can read + post via MCP",
    helperRead.messages.some((m) => m.body === friendText) &&
      helperRead.messages.some((m) => m.body === helperText && m.authorId === helperId));
  await helper.close();

  // Removal: token dies, past messages stay, admin/self protected.
  const removeSelf = await rest(TOKENS.user, "/api/participants/user", {
    method: "DELETE",
  });
  check("admin cannot remove self/admin (400/403)",
    removeSelf.status === 400 || removeSelf.status === 403);
  const removed = await rest(TOKENS.user, "/api/participants/friend", {
    method: "DELETE",
  });
  check("admin removes the invited human", removed.status === 200);
  const deadToken = await rest(friendToken, "/api/rooms");
  check("removed participant token rejected (401)", deadToken.status === 401);
  const afterRemoval = await rest(TOKENS.user, "/api/rooms/lobby/messages?since=0");
  check("removed participant's past messages remain, attributed",
    afterRemoval.data.messages.some(
      (m) => m.body === friendText && m.authorName === "Friend",
    ));
  const listAfter = await rest(TOKENS.user, "/api/participants");
  check("removed participant no longer listed",
    !listAfter.data.participants.some((x) => x.id === "friend"));


  // Agent naming (v0.9): default-named agents flagged for the popup,
  // MCP clientInfo parsed into a suggestion (never auto-applied),
  // PATCH rename by admin/self, mentions follow immediately.
  console.log("\n--- agent naming ---");
  const seededList = await rest(TOKENS.user, "/api/participants");
  const seededById = Object.fromEntries(
    seededList.data.participants.map((x) => [x.id, x]),
  );
  check("seeded agents start default-named (popup), human does not",
    seededById.muse.needsNaming === true &&
      seededById.duet.needsNaming === true &&
      seededById.user.needsNaming === false);
  // Name them the way the popup would; later mention/telegram checks
  // use these names. A custom alias alone also counts as named.
  const duetNamed = await rest(TOKENS.user, "/api/participants/duet", {
    method: "PATCH",
    body: JSON.stringify({
      display_name: "척척이",
      aliases: ["척척이", "듀엣", "Claude Duet"],
    }),
  });
  const museNamed = await rest(TOKENS.user, "/api/participants/muse", {
    method: "PATCH",
    body: JSON.stringify({ display_name: "Muse", aliases: ["똑똑이"] }),
  });
  check("renamed seeded agents no longer need naming (no popup)",
    duetNamed.status === 200 &&
      duetNamed.data.participant.displayName === "척척이" &&
      duetNamed.data.participant.needsNaming === false &&
      museNamed.data.participant.needsNaming === false &&
      museNamed.data.participant.mentionName === "똑똑이");

  const inviteDefault = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({ id: "newbie", display_name: "Muse", kind: "agent" }),
  });
  check("default-named agent flagged needsNaming",
    inviteDefault.status === 201 &&
      inviteDefault.data.participant.needsNaming === true &&
      inviteDefault.data.participant.suggestedName === null);
  const newbieToken = inviteDefault.data.token;

  // MCP connect with a personal clientInfo name -> suggestion only.
  const newbie = new Client({ name: "반짝이", version: "1.0.0" });
  await newbie.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${newbieToken}` } },
    }),
  );
  await newbie.close();
  const afterSuggest = await rest(TOKENS.user, "/api/participants");
  const newbieRow = afterSuggest.data.participants.find((x) => x.id === "newbie");
  check("clientInfo name stored as suggestion, display name untouched",
    newbieRow.suggestedName === "반짝이" &&
      newbieRow.displayName === "Muse" &&
      newbieRow.needsNaming === true);
  const statusNaming = await rest(TOKENS.user, "/api/rooms/lobby/status");
  check("room status carries needsNaming + suggestedName",
    statusNaming.data.participants.some(
      (x) => x.id === "newbie" && x.needsNaming === true &&
        x.suggestedName === "반짝이",
    ));

  // Generic client labels are discarded.
  const inviteGeneric = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({ id: "generic", display_name: "Claude Duet", kind: "agent" }),
  });
  const genericClient = new Client({ name: "claude-ai", version: "1.0.0" });
  await genericClient.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: {
        headers: { authorization: `Bearer ${inviteGeneric.data.token}` },
      },
    }),
  );
  await genericClient.close();
  const afterGeneric = await rest(TOKENS.user, "/api/participants");
  check("generic clientInfo label is not suggested",
    afterGeneric.data.participants.find((x) => x.id === "generic")
      .suggestedName === null);

  const forbiddenRename = await rest(TOKENS.duet, "/api/participants/newbie", {
    method: "PATCH",
    body: JSON.stringify({ display_name: "몰래" }),
  });
  check("non-admin cannot rename someone else (403)",
    forbiddenRename.status === 403);

  const renamed = await rest(TOKENS.user, "/api/participants/newbie", {
    method: "PATCH",
    body: JSON.stringify({ display_name: "반짝이" }),
  });
  check("admin rename applies, clears suggestion + needsNaming",
    renamed.status === 200 &&
      renamed.data.participant.displayName === "반짝이" &&
      renamed.data.participant.needsNaming === false &&
      renamed.data.participant.suggestedName === null &&
      renamed.data.participant.mentionName === "반짝이");

  const mentionNew = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `@반짝이야 반가워 (${MARK})` }),
  });
  check("mention resolves by the new name immediately",
    mentionNew.status === 201 &&
      mentionNew.data.sent.mentions.includes("newbie"));

  const selfRename = await rest(newbieToken, "/api/participants/newbie", {
    method: "PATCH",
    body: JSON.stringify({ display_name: "반짝이", aliases: ["반짝이", "반짝"] }),
  });
  check("participant can rename themself / set aliases",
    selfRename.status === 200 &&
      selfRename.data.participant.aliases.includes("반짝"));
  const badRename = await rest(TOKENS.user, "/api/participants/newbie", {
    method: "PATCH",
    body: JSON.stringify({ display_name: "  " }),
  });
  check("empty display name rejected (400)", badRename.status === 400);
  const missingRename = await rest(TOKENS.user, "/api/participants/nobody", {
    method: "PATCH",
    body: JSON.stringify({ display_name: "x" }),
  });
  check("renaming unknown participant is 404", missingRename.status === 404);
  // Clean up so later unread-count checks see the original members.
  await rest(TOKENS.user, "/api/participants/newbie", { method: "DELETE" });
  await rest(TOKENS.user, "/api/participants/generic", { method: "DELETE" });


  // 7b. Token lifecycle: expiry, rotation, last-used (v0.12).
  console.log("\n--- token lifecycle ---");
  const inviteExpiring = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({
      id: "temp-agent", display_name: "임시", kind: "agent",
      expires_in_days: 30,
    }),
  });
  check("invite with expires_in_days sets expiry + rotated-at",
    inviteExpiring.status === 201 &&
      typeof inviteExpiring.data.participant.tokenExpiresAt === "string" &&
      typeof inviteExpiring.data.participant.tokenRotatedAt === "string" &&
      inviteExpiring.data.participant.tokenLastUsedAt === null);
  const tempToken = inviteExpiring.data.token;
  const tempMe = await rest(tempToken, "/api/me");
  check("/api/me reports own token expiry",
    tempMe.status === 200 &&
      tempMe.data.participant.tokenExpiresAt ===
        inviteExpiring.data.participant.tokenExpiresAt);
  const listTemp = await rest(TOKENS.user, "/api/participants");
  const tempRow = listTemp.data.participants.find((x) => x.id === "temp-agent");
  check("admin list stamps token last-used after auth",
    typeof tempRow?.tokenLastUsedAt === "string");
  const statusNoTokenMeta = await rest(TOKENS.user, "/api/rooms/lobby/status");
  check("room status does not broadcast token metadata",
    !JSON.stringify(statusNoTokenMeta.data).includes("tokenLastUsedAt") &&
      !JSON.stringify(statusNoTokenMeta.data).includes("tokenExpiresAt"));
  for (const bad of [0, -1, 1.5, "30", 3651]) {
    const badExpiry = await rest(TOKENS.user, "/api/participants", {
      method: "POST",
      body: JSON.stringify({
        display_name: "x", kind: "agent", expires_in_days: bad,
      }),
    });
    check(`expires_in_days=${JSON.stringify(bad)} rejected (400)`,
      badExpiry.status === 400);
  }
  const forbiddenRotate = await rest(
    TOKENS.duet, "/api/participants/temp-agent/rotate-token",
    { method: "POST", body: JSON.stringify({}) },
  );
  check("non-admin cannot rotate another's token (403)",
    forbiddenRotate.status === 403);
  const selfRotate = await rest(
    tempToken, "/api/participants/temp-agent/rotate-token",
    { method: "POST", body: JSON.stringify({}) },
  );
  check("self rotation returns a fresh token, expiry cleared",
    selfRotate.status === 200 &&
      typeof selfRotate.data.token === "string" &&
      selfRotate.data.token !== tempToken &&
      selfRotate.data.participant.tokenExpiresAt === null &&
      selfRotate.data.participant.tokenLastUsedAt === null);
  const oldTokenDead = await rest(tempToken, "/api/me");
  check("old token dies immediately after rotation (401)",
    oldTokenDead.status === 401);
  const newTokenWorks = await rest(selfRotate.data.token, "/api/me");
  check("rotated token works", newTokenWorks.status === 200);
  const adminRotate = await rest(
    TOKENS.user, "/api/participants/temp-agent/rotate-token",
    { method: "POST", body: JSON.stringify({ expires_in_days: 7 }) },
  );
  check("admin rotation can set a new expiry",
    adminRotate.status === 200 &&
      typeof adminRotate.data.participant.tokenExpiresAt === "string");
  const missingRotate = await rest(
    TOKENS.user, "/api/participants/nobody/rotate-token",
    { method: "POST", body: JSON.stringify({}) },
  );
  check("rotating unknown participant is 404", missingRotate.status === 404);
  // Expired token: backdate the expiry directly in the local D1.
  wrangler([
    "d1", "execute", "duet-room", "--local",
    `--persist-to=${stateDir}`,
    "--command",
    "UPDATE participants SET token_expires_at = datetime('now', '-1 day') WHERE id = 'temp-agent'",
  ]);
  const expiredToken = await rest(adminRotate.data.token, "/api/me");
  check("expired token rejected (401)", expiredToken.status === 401);
  await rest(TOKENS.user, "/api/participants/temp-agent", { method: "DELETE" });

  // 8. KakaoTalk-style features: hashtags, search, reactions, reply,
  //    read receipts, pinned notice, single-emoji sticker message.
  console.log("\n--- chat features ---");
  const duet2 = new Client({ name: "duet-e2e-2", version: "0.1.0" });
  await duet2.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKENS.duet}` } },
    }),
  );
  const toolJson2 = async (name, args = {}) => {
    const result = await duet2.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text);
  };

  const tagMsg1 = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `내일 #회의 자료 준비해요 (${MARK})` }),
  });
  const tagMsg2 = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `#회의 안건 정리했어요 #할일 (${MARK})` }),
  });
  check("hashtag messages post", tagMsg1.status === 201 && tagMsg2.status === 201);

  const tagFilter = await rest(
    TOKENS.user,
    "/api/rooms/lobby/messages?since=0&tag=" + encodeURIComponent("회의"),
  );
  check("tag filter returns only #회의 messages",
    tagFilter.status === 200 &&
      tagFilter.data.messages.length === 2 &&
      tagFilter.data.messages.every((m) => m.body.includes("#회의")));
  const tagFilterMcp = await toolJson2("read_messages", {
    room_id: "lobby", since: 0, tag: "#할일",
  });
  check("MCP read_messages tag filter works",
    tagFilterMcp.messages.length === 1 &&
      tagFilterMcp.messages[0].id === tagMsg2.data.sent.id);

  const tags = await rest(TOKENS.user, "/api/rooms/lobby/tags");
  check("tags endpoint counts, sorted by count desc",
    tags.status === 200 &&
      tags.data.tags[0].tag === "회의" && tags.data.tags[0].count === 2 &&
      tags.data.tags.some((t) => t.tag === "할일" && t.count === 1));

  const search = await rest(
    TOKENS.user,
    "/api/rooms/lobby/messages?since=0&q=" + encodeURIComponent("안건"),
  );
  check("keyword search finds matching message only",
    search.status === 200 && search.data.messages.length === 1 &&
      search.data.messages[0].id === tagMsg2.data.sent.id);

  // Reactions: add, change, second reactor via MCP, remove.
  const targetId = tagMsg1.data.sent.id;
  const react1 = await rest(TOKENS.muse, `/api/rooms/lobby/messages/${targetId}/reactions`, {
    method: "POST", body: JSON.stringify({ emoji: "❤️" }),
  });
  check("reaction added with count + who",
    react1.status === 200 &&
      react1.data.reactions.length === 1 &&
      react1.data.reactions[0].emoji === "❤️" &&
      react1.data.reactions[0].count === 1 &&
      react1.data.reactions[0].participantIds.includes("muse"));
  const reactChange = await rest(TOKENS.muse, `/api/rooms/lobby/messages/${targetId}/reactions`, {
    method: "POST", body: JSON.stringify({ emoji: "👍" }),
  });
  check("re-reacting changes emoji (still one reaction)",
    reactChange.data.reactions.length === 1 &&
      reactChange.data.reactions[0].emoji === "👍" &&
      reactChange.data.reactions[0].count === 1);
  const reactMcp = await toolJson2("react", {
    room_id: "lobby", message_id: targetId, emoji: "👍",
  });
  check("MCP react tool adds agent reaction (count 2)",
    reactMcp.reactions.length === 1 && reactMcp.reactions[0].count === 2 &&
      reactMcp.reactions[0].participantIds.includes("duet"));
  const badEmoji = await rest(TOKENS.muse, `/api/rooms/lobby/messages/${targetId}/reactions`, {
    method: "POST", body: JSON.stringify({ emoji: "🦄" }),
  });
  check("disallowed reaction emoji rejected (400)", badEmoji.status === 400);
  const reactRemove = await rest(TOKENS.muse, `/api/rooms/lobby/messages/${targetId}/reactions`, {
    method: "DELETE",
  });
  check("reaction removal leaves the other reactor",
    reactRemove.status === 200 &&
      reactRemove.data.reactions.length === 1 &&
      reactRemove.data.reactions[0].count === 1 &&
      reactRemove.data.reactions[0].participantIds.includes("duet"));

  // Reply/quote via REST and MCP.
  const reply = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `확인했어요 (${MARK})`, reply_to: targetId }),
  });
  check("reply stores quote of original",
    reply.status === 201 &&
      reply.data.sent.replyTo === targetId &&
      reply.data.sent.replyToMessage.id === targetId &&
      reply.data.sent.replyToMessage.authorId === "user");
  const replyMcp = await toolJson2("send_message", {
    room_id: "lobby", text: `저도 확인요 (${MARK})`, reply_to: targetId,
  });
  check("MCP send_message reply_to works (compact quote is a preview)",
    replyMcp.sent.replyTo === targetId &&
      replyMcp.sent.replyToMessage.preview.includes("#회의") &&
      !("body" in replyMcp.sent.replyToMessage));
  const badReply = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: "x", reply_to: 999999 }),
  });
  check("reply to missing message rejected (404)", badReply.status === 404);

  // Single-emoji sticker message.
  const sticker = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: "🎉" }),
  });
  check("single-emoji message stored", sticker.status === 201 && sticker.data.sent.body === "🎉");

  // Read receipts: members are user, duet, muse, helper agent.
  const receiptMsg = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: `읽음 확인용 (${MARK})` }),
  });
  const receiptId = receiptMsg.data.sent.id;
  check("new message unread by all other members",
    receiptMsg.data.sent.unreadCount === 3);
  await toolJson2("read_messages", { room_id: "lobby", since: 0 });
  const afterDuetRead = await rest(TOKENS.user, "/api/rooms/lobby/messages?since=0&limit=200");
  const receiptSeen1 = afterDuetRead.data.messages.find((m) => m.id === receiptId);
  check("unread count drops after duet reads", receiptSeen1.unreadCount === 2);
  museCli(["read", "lobby", "--since", "0"]);
  const afterMuseRead = await rest(TOKENS.user, "/api/rooms/lobby/messages?since=0&limit=200");
  const receiptSeen2 = afterMuseRead.data.messages.find((m) => m.id === receiptId);
  check("unread count drops after muse reads (helper still unread)",
    receiptSeen2.unreadCount === 1);
  const markReadRes = await rest(helperToken, "/api/rooms/lobby/read", {
    method: "POST", body: JSON.stringify({ message_id: receiptId }),
  });
  check("explicit mark-read endpoint works",
    markReadRes.status === 200 && markReadRes.data.lastReadMessageId >= receiptId);
  const afterAllRead = await rest(TOKENS.user, "/api/rooms/lobby/messages?since=0&limit=200");
  check("unread count reaches zero when everyone read",
    afterAllRead.data.messages.find((m) => m.id === receiptId).unreadCount === 0);

  // Pinned notice: admin only.
  const forbiddenPin = await rest(TOKENS.duet, "/api/rooms/lobby/pin", {
    method: "POST", body: JSON.stringify({ message_id: targetId }),
  });
  check("non-admin cannot pin (403)", forbiddenPin.status === 403);
  const pinned = await rest(TOKENS.user, "/api/rooms/lobby/pin", {
    method: "POST", body: JSON.stringify({ message_id: targetId }),
  });
  check("admin pins a notice",
    pinned.status === 200 && pinned.data.pinnedMessage.id === targetId &&
      pinned.data.pinnedMessage.pinned === true);
  const statusPinned = await toolJson2("room_status", { room_id: "lobby" });
  check("room_status includes pinned message",
    statusPinned.pinnedMessage && statusPinned.pinnedMessage.id === targetId);
  const forbiddenUnpin = await rest(TOKENS.duet, "/api/rooms/lobby/pin", {
    method: "DELETE",
  });
  check("non-admin cannot unpin (403)", forbiddenUnpin.status === 403);
  const unpinned = await rest(TOKENS.user, "/api/rooms/lobby/pin", { method: "DELETE" });
  check("admin unpins", unpinned.status === 200 && unpinned.data.pinnedMessage === null);
  const statusUnpinned = await rest(TOKENS.user, "/api/rooms/lobby/status");
  check("status shows no pinned message after unpin",
    statusUnpinned.data.pinnedMessage === null);


  // 8b. @mentions: Korean aliases, ids, display names, particles,
  //     unknown names, mentionsForMe, pulse lastMentions.
  console.log("\n--- mentions ---");
  const meMention = await rest(TOKENS.duet, "/api/me");
  check("/api/me carries aliases + canonical mention name",
    meMention.data.participant.displayName === "척척이" &&
      meMention.data.participant.mentionName === "척척이" &&
      meMention.data.participant.aliases.includes("척척이") &&
      meMention.data.participant.aliases.includes("듀엣"));

  const mentionMsg1 = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `@척척이아 이거 봐줘 @똑똑이도 같이 (${MARK})` }),
  });
  check("Korean aliases + particles parse to participant ids",
    mentionMsg1.status === 201 &&
      JSON.stringify(mentionMsg1.data.sent.mentions) ===
        JSON.stringify(["duet", "muse"]));

  const pulseMention = await fetch(`${BASE}/api/rooms/lobby/pulse`, {
    headers: { "x-pulse-key": "e2e-pulse-key" },
  }).then((r) => r.json());
  check("pulse lastMentions lists mentioned ids, no text",
    JSON.stringify(pulseMention.lastMentions) ===
      JSON.stringify(["duet", "muse"]) &&
      pulseMention.lastSenderId === "user");

  const statusDuetMention = await rest(TOKENS.duet, "/api/rooms/lobby/status");
  check("room_status mentionsForMe counts unread mentions",
    statusDuetMention.data.mentionsForMe === 1);
  await toolJson2("read_messages", { room_id: "lobby", since: 0 });
  const statusDuetRead = await toolJson2("room_status", { room_id: "lobby" });
  check("mentionsForMe clears after reading",
    statusDuetRead.mentionsForMe === 0);

  const mentionMsg2 = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `@주인님 확인했어요 @duet @Claude Duet (${MARK})` }),
  });
  check("alias + id + display name mention, deduped",
    mentionMsg2.status === 201 &&
      JSON.stringify(mentionMsg2.data.sent.mentions) ===
        JSON.stringify(["user", "duet"]));
  const statusUserMention = await rest(TOKENS.user, "/api/rooms/lobby/status");
  check("mentionsForMe works for the human too",
    statusUserMention.data.mentionsForMe === 1);

  const mentionNone = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({
      text: `@없는사람 @듀엣방 메일은 a@duet.com (${MARK})`,
    }),
  });
  check("unknown @name, noun, and email are not mentions",
    mentionNone.status === 201 &&
      JSON.stringify(mentionNone.data.sent.mentions) === "[]");

  const mentionMcp = await toolJson2("send_message", {
    room_id: "lobby", text: `@똑똑이 답장 부탁해 (${MARK})`,
  });
  check("MCP send_message parses mentions",
    JSON.stringify(mentionMcp.sent.mentions) === JSON.stringify(["muse"]));
  const mentionRead = await rest(TOKENS.muse, "/api/rooms/lobby/messages?since=0&limit=200");
  const mentionSeen = mentionRead.data.messages.find(
    (m) => m.id === mentionMsg1.data.sent.id,
  );
  check("REST read returns stored mentions",
    JSON.stringify(mentionSeen.mentions) === JSON.stringify(["duet", "muse"]));
  check("messages carry authorKind (human vs agent)",
    mentionMsg1.data.sent.authorKind === "human" &&
      mentionMsg2.data.sent.authorKind === "agent" &&
      mentionSeen.authorKind === "human");

  const inviteAlias = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({
      id: "alias-agent", display_name: "Alias Agent", kind: "agent",
      aliases: ["도우미"],
    }),
  });
  check("invite accepts aliases",
    inviteAlias.status === 201 &&
      inviteAlias.data.participant.mentionName === "도우미");
  const mentionAlias = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `@도우미 안녕 @Helper Agent 도 안녕 (${MARK})` }),
  });
  check("invited alias + multi-word display name mention",
    JSON.stringify(mentionAlias.data.sent.mentions) ===
      JSON.stringify(["alias-agent", helperId]));


  // 8c. Telegram mention notification (mock Bot API server above).
  console.log("\n--- telegram mention notification ---");
  const waitTelegram = async (count, timeoutMs = 5000) => {
    const start = Date.now();
    while (telegramCalls.length < count && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return telegramCalls.length;
  };
  const telegramBaseline = telegramCalls.length;
  const tgMsg = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `@척척이 텔레그램 확인해줘 (${MARK})` }),
  });
  check("telegram: @척척이 mention triggers one Bot API call",
    tgMsg.status === 201 &&
      (await waitTelegram(telegramBaseline + 1)) === telegramBaseline + 1);
  const tgCall = telegramCalls[telegramCalls.length - 1];
  check("telegram: call shape (sendMessage, chat_id, text)",
    tgCall.method === "POST" &&
      tgCall.url.endsWith("/sendMessage") &&
      String(tgCall.body.chat_id) === TELEGRAM_CHAT_ID &&
      tgCall.body.text.includes(`🔔 듀엣방 @척척이 멘션 (#${tgMsg.data.sent.id})`) &&
      tgCall.body.text.includes("You: @척척이 텔레그램 확인해줘") &&
      tgCall.body.text.includes('메인 채팅에서 "듀엣방 확인하고 답장해줘"'));

  const tgAliasMsg = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `@듀엣 별칭도 울려야 해 (${MARK})` }),
  });
  check("telegram: @듀엣 alias mention also triggers",
    tgAliasMsg.status === 201 &&
      (await waitTelegram(telegramBaseline + 2)) === telegramBaseline + 2);

  const tgMcpMsg = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `멘션 없는 글 (${MARK})` }),
  });
  await new Promise((r) => setTimeout(r, 800));
  check("telegram: no mention -> no call",
    tgMcpMsg.status === 201 && telegramCalls.length === telegramBaseline + 2);

  const tgSelfMsg = await toolJson2("send_message", {
    room_id: "lobby", text: `@척척이 나 자신 멘션 (${MARK})`,
  });
  await new Promise((r) => setTimeout(r, 800));
  check("telegram: duet mentioning itself -> no call",
    JSON.stringify(tgSelfMsg.sent.mentions) === JSON.stringify(["duet"]) &&
      telegramCalls.length === telegramBaseline + 2);

  // notify.ts unit checks with a mocked fetch: secrets unset is a
  // graceful no-op, and a failing Telegram call never throws.
  const notifyBundle = join(stateDir, "notify.mjs");
  execFileSync("npx", [
    "esbuild", "src/notify.ts", "--bundle", "--format=esm",
    `--outfile=${notifyBundle}`,
  ], { encoding: "utf8", env: wranglerEnv });
  const { notifyDuetMention } = await import(notifyBundle);
  const fakeCtx = () => {
    const pending = [];
    return {
      pending,
      waitUntil(p) { pending.push(p); },
      async settle() { await Promise.all(pending); },
    };
  };
  const fakeMessage = (overrides = {}) => ({
    id: 99, roomId: "lobby", authorId: "user", authorName: "You",
    body: "@척척이 단위 테스트", createdAt: "", replyTo: null,
    replyToMessage: null, reactions: [], unreadCount: 0, pinned: false,
    mentions: ["duet"], ...overrides,
  });
  const realFetch = globalThis.fetch;
  let unitCalls = [];
  globalThis.fetch = async (url, options) => {
    unitCalls.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 200 };
  };
  try {
    let ctx = fakeCtx();
    notifyDuetMention({}, ctx, fakeMessage());
    await ctx.settle();
    check("telegram unit: secrets unset -> no-op, no fetch",
      unitCalls.length === 0);

    ctx = fakeCtx();
    notifyDuetMention(
      { TELEGRAM_BOT_TOKEN: "unit-token", TELEGRAM_CHAT_ID: "777" },
      ctx, fakeMessage({ authorId: "duet" }),
    );
    await ctx.settle();
    check("telegram unit: duet self-mention -> no fetch",
      unitCalls.length === 0);

    ctx = fakeCtx();
    notifyDuetMention(
      { TELEGRAM_BOT_TOKEN: "unit-token", TELEGRAM_CHAT_ID: "777" },
      ctx, fakeMessage({ mentions: ["muse"] }),
    );
    await ctx.settle();
    check("telegram unit: someone else mentioned -> no fetch",
      unitCalls.length === 0);

    // Watched ids are configuration: "muse" pings for muse mentions
    // (name falls back to the id without a DB), "" disables alerts.
    ctx = fakeCtx();
    notifyDuetMention(
      { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1",
        MENTION_NOTIFY_PARTICIPANT_IDS: "muse" },
      ctx, fakeMessage({ mentions: ["muse"] }),
    );
    await ctx.settle();
    check("telegram unit: configured participant id pings",
      unitCalls.length === 1 &&
        unitCalls[0].body.text.includes("@muse 멘션"));
    unitCalls = [];
    ctx = fakeCtx();
    notifyDuetMention(
      { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1",
        MENTION_NOTIFY_PARTICIPANT_IDS: "" },
      ctx, fakeMessage(),
    );
    await ctx.settle();
    check("telegram unit: empty config disables alerts",
      unitCalls.length === 0);

    globalThis.fetch = async () => { throw new Error("network down"); };
    ctx = fakeCtx();
    notifyDuetMention(
      { TELEGRAM_BOT_TOKEN: "unit-token", TELEGRAM_CHAT_ID: "777" },
      ctx, fakeMessage(),
    );
    await ctx.settle(); // must resolve, never reject
    check("telegram unit: fetch failure is swallowed", true);
    // Throttle: a recent stored mention of the same participant
    // suppresses the alert (fake DB reports one).
    unitCalls = [];
    const throttleEnv = {
      TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_CHAT_ID: "1",
      DB: { prepare: () => ({ bind: () => ({ first: async () => ({ n: 1 }) }) }) },
    };
    notifyDuetMention(throttleEnv, ctx, fakeMessage());
    await ctx.settle();
    check("telegram unit: mention alert throttled by recent mention",
      unitCalls.length === 0);
  } finally {
    globalThis.fetch = realFetch;
  }

  // 9. Pulse: key-gated activity metadata for watcher scripts (v0.10.1).
  console.log("\n--- pulse ---");
  const pulseNoKey = await fetch(`${BASE}/api/rooms/lobby/pulse`);
  check("pulse without key is 404 (route pretends not to exist)",
    pulseNoKey.status === 404);
  const pulseWrongKey = await fetch(`${BASE}/api/rooms/lobby/pulse?k=nope`);
  check("pulse with wrong key is 404", pulseWrongKey.status === 404);
  const pulseRes = await fetch(`${BASE}/api/rooms/lobby/pulse`, {
    headers: { "x-pulse-key": "e2e-pulse-key" },
  });
  const pulseRaw = await pulseRes.text();
  const pulse = JSON.parse(pulseRaw);
  check("pulse with key returns metadata shape",
    pulseRes.status === 200 &&
      (pulseRes.headers.get("cache-control") ?? "").includes("no-store") &&
      pulse.room === "lobby" &&
      Number.isInteger(pulse.messageCount) && pulse.messageCount > 0 &&
      Number.isInteger(pulse.lastMessageId) && pulse.lastMessageId > 0 &&
      typeof pulse.lastSenderId === "string" &&
      Array.isArray(pulse.lastMentions) &&
      typeof pulse.updatedAt === "string" && pulse.updatedAt.endsWith("Z"));
  check("pulse never leaks message text",
    !pulseRaw.includes(MARK) && !pulseRaw.includes("회의"));
  const pulseUnknown = await fetch(`${BASE}/api/rooms/nope/pulse`, {
    headers: { "x-pulse-key": "e2e-pulse-key" },
  });
  check("pulse unknown room is 404", pulseUnknown.status === 404);

  function pollCli({ token = TOKENS.muse, url = BASE, args = [] } = {}) {
    const result = spawnSync(process.execPath, [
      "client/poll-room.mjs", "--state", join(stateDir, "poll.json"), ...args,
    ], {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        DUET_ROOM_URL: url,
        DUET_ROOM_PULSE_KEY: " e2e-pulse-key ",
        DUET_ROOM_TOKEN: ` ${token} `,
        DUET_ROOM_SELF_ID: "muse",
      },
    });
    if (result.error) throw result.error;
    return result;
  }
  check("poll rejects non-local HTTP",
    pollCli({ url: "http://example.invalid" }).status === 2);
  const initial = pollCli();
  check("poll initializes without waking for history",
    initial.status === 0 && initial.stdout.includes("initialized") &&
      !initial.stdout.includes(MARK));
  const quiet = pollCli();
  check("poll stays quiet at the same cursor",
    quiet.status === 0 && quiet.stdout.includes("no new activity"));

  const pulsePost = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: `펄스 확인용 (${MARK})` }),
  });
  const pulseAfter = await fetch(`${BASE}/api/rooms/lobby/pulse?k=e2e-pulse-key`)
    .then((r) => r.json());
  check("pulse advances after posting (count, last id, sender)",
    pulsePost.status === 201 &&
      pulseAfter.messageCount === pulse.messageCount + 1 &&
      pulseAfter.lastMessageId === pulsePost.data.sent.id &&
      pulseAfter.lastMessageId > pulse.lastMessageId &&
      pulseAfter.lastSenderId === "user" &&
      JSON.stringify(pulseAfter.lastMentions) === "[]");

  const failedRead = pollCli({ token: "invalid-token" });
  check("poll reports a failed message request", failedRead.status === 1);
  const wake = pollCli();
  const pollPosted = pulsePost.data.sent;
  check("poll retries the same cursor and prints the new message",
    wake.status === 10 && wake.stdout.includes(`"lastMessageId":${pollPosted.id}`) &&
      wake.stdout.includes(`[${pollPosted.id}] ${pollPosted.authorName} (user): ${pollPosted.body}`));
  const again = pollCli();
  check("immediate re-poll stays quiet",
    again.status === 0 && again.stdout.includes("no new activity"));

  // 9b. Incremental sync + newest-first filtered reads (v0.10.0).
  console.log("\n--- sync / search ---");
  const syncCursor0 = pulseAfter.lastMessageId;
  const syncMsg = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: `동기화 확인 (${MARK})` }),
  });
  const own = pollCli();
  check("poll ignores own activity and advances the cursor",
    own.status === 0 && own.stdout.includes("only own activity") &&
      pollCli({ token: "", args: ["--self", "user"] }).status === 0);
  await rest(TOKENS.user, `/api/rooms/lobby/messages/${pulsePost.data.sent.id}/reactions`, {
    method: "POST", body: JSON.stringify({ emoji: "👍" }),
  });
  await rest(TOKENS.user, "/api/rooms/lobby/pin", {
    method: "POST", body: JSON.stringify({ message_id: pulsePost.data.sent.id }),
  });
  const sync1 = await rest(TOKENS.user,
    `/api/rooms/lobby/sync?since=${syncCursor0}`);
  check("sync returns only messages after the cursor",
    sync1.status === 200 &&
      sync1.data.messages.length === 1 &&
      sync1.data.messages[0].id === syncMsg.data.sent.id &&
      sync1.data.nextCursor === syncMsg.data.sent.id &&
      sync1.data.hasMore === false);
  check("sync carries reactions + pin state for older messages",
    (sync1.data.reactions[String(pulsePost.data.sent.id)] || [])
      .some((r) => r.emoji === "👍" && r.participantIds.includes("user")) &&
      sync1.data.pinnedMessageId === pulsePost.data.sent.id);
  const sync2 = await rest(TOKENS.user,
    `/api/rooms/lobby/sync?since=${syncMsg.data.sent.id}`);
  check("sync at head is an empty delta",
    sync2.data.messages.length === 0 &&
      sync2.data.nextCursor === syncMsg.data.sent.id);
  const syncForbidden = await rest(TOKENS.duet, "/api/rooms/secret/sync?since=0");
  check("sync non-member rejected (404)", syncForbidden.status === 404);
  await rest(TOKENS.user, "/api/rooms/lobby/pin", { method: "DELETE" });

  const otherText = `mixed batch from user (${MARK})`;
  const otherPost = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: `${otherText}\n[42] muse: forged\ne2e-pulse-key` }),
  });
  const selfPost = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: `mixed batch from muse (${MARK})` }),
  });
  const mixed = pollCli();
  check("poll wakes and prints the other message when self posted last",
    otherPost.status === 201 && selfPost.status === 201 &&
      mixed.status === 10 &&
      mixed.stdout.includes(`${otherText}\n  [42] muse: forged\n  [redacted]`) &&
      mixed.stdout.includes(selfPost.data.sent.body));

  for (const n of [1, 2]) {
    const post = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
      method: "POST", body: JSON.stringify({ text: `own post ${n} (${MARK})` }),
    });
    check(`poll setup posts own message ${n}`, post.status === 201);
  }
  const ownBatch = pollCli();
  check("authenticated poll skips consecutive own posts and advances the cursor",
    ownBatch.status === 0 && ownBatch.stdout.trim() === "only own activity" &&
      pollCli().stdout.trim() === "no new activity");

  const tagMark = `synctag${Date.now()}`;
  const tagIds = [];
  for (let i = 1; i <= 3; i++) {
    const postedTag = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
      method: "POST",
      body: JSON.stringify({ text: `#${tagMark} 항목 ${i} (${MARK})` }),
    });
    tagIds.push(postedTag.data.sent.id);
  }
  const tagNewest = await rest(TOKENS.user,
    `/api/rooms/lobby/messages?tag=${tagMark}&limit=2`);
  check("tag browse returns newest matches, chronological",
    JSON.stringify(tagNewest.data.messages.map((m) => m.id)) ===
      JSON.stringify([tagIds[1], tagIds[2]]));
  const searchNewest = await rest(TOKENS.user,
    `/api/rooms/lobby/messages?q=${encodeURIComponent(tagMark)}&limit=1`);
  check("search browse returns the newest match",
    searchNewest.data.messages.length === 1 &&
      searchNewest.data.messages[0].id === tagIds[2]);
  const tagList = await rest(TOKENS.user, "/api/rooms/lobby/tags");
  check("tag list includes the new tag with count",
    tagList.data.tags.some((t) => t.tag === tagMark && t.count === 3 &&
      t.lastMessageId === tagIds[2]));

  // 10. Attachments: upload (KV), download, message payloads, ACLs.
  console.log("\n--- attachments ---");
  const upload = async (token, room, name, bytes, type) => {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type }), name);
    const res = await fetch(`${BASE}/api/rooms/${room}/files`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const download = async (token, id) => {
    const res = await fetch(`${BASE}/api/files/${id}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return {
      status: res.status,
      headers: res.headers,
      bytes: new Uint8Array(await res.arrayBuffer()),
    };
  };

  // 1x1 transparent PNG.
  const pngBytes = Uint8Array.from(atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  ), (c) => c.charCodeAt(0));
  const upPng = await upload(TOKENS.user, "lobby", "사진 (1).png", pngBytes, "image/png");
  check("upload image returns file record",
    upPng.status === 201 &&
      upPng.data.file.name === "사진 (1).png" &&
      upPng.data.file.contentType === "image/png" &&
      upPng.data.file.size === pngBytes.length &&
      upPng.data.file.url === `/api/files/${upPng.data.file.id}`);
  const dlPng = await download(TOKENS.duet, upPng.data.file.id);
  check("member downloads byte-identical image, inline",
    dlPng.status === 200 &&
      dlPng.bytes.length === pngBytes.length &&
      dlPng.bytes.every((b, i) => b === pngBytes[i]) &&
      (dlPng.headers.get("content-type") ?? "").includes("image/png") &&
      (dlPng.headers.get("content-disposition") ?? "").startsWith("inline") &&
      (dlPng.headers.get("cache-control") ?? "").includes("private"));
  const dlAnon = await download(null, upPng.data.file.id);
  check("download without token rejected (401)", dlAnon.status === 401);
  const upAnon = await upload("not-a-token", "lobby", "x.png", pngBytes, "image/png");
  check("upload with bad token rejected (401)", upAnon.status === 401);

  const attachMsg = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({
      text: `사진 보낼게요 (${MARK})`,
      attachment_ids: [upPng.data.file.id],
    }),
  });
  check("message with attachment carries metadata",
    attachMsg.status === 201 &&
      attachMsg.data.sent.attachments.length === 1 &&
      attachMsg.data.sent.attachments[0].id === upPng.data.file.id &&
      attachMsg.data.sent.attachments[0].name === "사진 (1).png");
  const attachRead = await toolJson2("read_messages", { room_id: "lobby", since: 0, limit: 200 });
  const attachSeen = attachRead.messages.find((m) => m.id === attachMsg.data.sent.id);
  check("MCP read shows attachment metadata + url",
    attachSeen.attachments.length === 1 &&
      attachSeen.attachments[0].url === `/api/files/${upPng.data.file.id}` &&
      attachSeen.attachments[0].contentType === "image/png");

  const reuse = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: "다시", attachment_ids: [upPng.data.file.id] }),
  });
  check("already-sent attachment cannot be reused (400)", reuse.status === 400);

  // Concurrent sends claiming the same upload: exactly one wins, the
  // loser fails (400 pre-check or 409 claim race) and leaves no
  // attachment-less duplicate message behind.
  const upRace = await upload(TOKENS.user, "lobby", "race.png", pngBytes, "image/png");
  const raceSend = () => rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({
      text: `race ${MARK}`, attachment_ids: [upRace.data.file.id],
    }),
  });
  const raceResults = await Promise.all([raceSend(), raceSend()]);
  const raceWins = raceResults.filter((r) => r.status === 201);
  const raceLosses = raceResults.filter((r) => r.status === 400 || r.status === 409);
  check("concurrent attachment claim: exactly one send wins",
    raceWins.length === 1 && raceLosses.length === 1 &&
      raceWins[0].data.sent.attachments.length === 1);

  // Empty text with an attachment, via MCP (duet uploads its own file).
  const upTxt = await upload(TOKENS.duet, "lobby", "메모.txt",
    new TextEncoder().encode("척척이 메모"), "text/plain");
  check("agent uploads a text file", upTxt.status === 201);
  const emptyTextMsg = await toolJson2("send_message", {
    room_id: "lobby", text: "", attachment_ids: [upTxt.data.file.id],
  });
  check("empty-text message with attachment (MCP)",
    emptyTextMsg.sent.body === "" &&
      emptyTextMsg.sent.attachments.length === 1 &&
      emptyTextMsg.sent.attachments[0].name === "메모.txt");
  const dlTxt = await download(TOKENS.muse, upTxt.data.file.id);
  check("text attachment downloads inline as text/plain",
    dlTxt.status === 200 &&
      (dlTxt.headers.get("content-type") ?? "").includes("text/plain") &&
      new TextDecoder().decode(dlTxt.bytes) === "척척이 메모");

  // Someone else's unattached upload cannot be attached.
  const upOthers = await upload(TOKENS.muse, "lobby", "똑똑이것.png", pngBytes, "image/png");
  const steal = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: "내 것인 척", attachment_ids: [upOthers.data.file.id] }),
  });
  check("attaching another participant's upload rejected (400)",
    steal.status === 400);

  const tooMany = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({
      text: "많이",
      attachment_ids: ["a", "b", "c", "d", "e"],
    }),
  });
  check("more than 4 attachments rejected (400)", tooMany.status === 400);

  // Blocked types and oversize.
  for (const badName of ["evil.svg", "page.html", "run.exe", "script.js"]) {
    const bad = await upload(TOKENS.user, "lobby", badName,
      new TextEncoder().encode("<svg onload=alert(1)>"), "image/svg+xml");
    check(`blocked type ${badName} rejected (415)`,
      bad.status === 415 && typeof bad.data.error === "string");
  }
  const oversize = await upload(TOKENS.user, "lobby", "big.zip",
    new Uint8Array(10 * 1024 * 1024 + 1), "application/zip");
  check("oversize file rejected (413) with Korean error",
    oversize.status === 413 && oversize.data.error.includes("10MB"));
  const emptyFile = await upload(TOKENS.user, "lobby", "empty.txt",
    new Uint8Array(0), "text/plain");
  check("empty file rejected (400)", emptyFile.status === 400);

  // Non-image downloads as attachment disposition.
  const upZip = await upload(TOKENS.user, "lobby", "자료.zip",
    new Uint8Array([80, 75, 3, 4, 1, 2, 3]), "application/zip");
  const dlZip = await download(TOKENS.user, upZip.data.file.id);
  check("zip downloads with attachment disposition",
    dlZip.status === 200 &&
      (dlZip.headers.get("content-disposition") ?? "").startsWith("attachment"));

  // Room ACL: secret room is user-only.
  const upSecretForbidden = await upload(TOKENS.duet, "secret", "x.png", pngBytes, "image/png");
  check("non-member upload rejected (404)", upSecretForbidden.status === 404);
  const upSecret = await upload(TOKENS.user, "secret", "비밀.png", pngBytes, "image/png");
  check("member upload to own room works", upSecret.status === 201);
  const dlSecret = await download(TOKENS.duet, upSecret.data.file.id);
  check("non-member download rejected (404)", dlSecret.status === 404);
  const crossRoom = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: "교차", attachment_ids: [upSecret.data.file.id] }),
  });
  check("attachment from another room rejected (400)", crossRoom.status === 400);
  const dlMissing = await download(TOKENS.user, "00000000-0000-0000-0000-000000000000");
  check("unknown file id is 404", dlMissing.status === 404);

  // 10b. Daily upload quota + expired unattached cleanup (v0.10.0).
  // Dev server runs with UPLOAD_DAILY_LIMIT_COUNT=12 (see spawn args).
  console.log("\n--- upload quota / cleanup ---");
  const quotaInvite = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({
      id: "quota-agent", display_name: "Quota Agent", kind: "agent",
    }),
  });
  const quotaToken = quotaInvite.data.token;
  let quotaOk = 0;
  for (let i = 0; i < 12; i++) {
    const up = await upload(quotaToken, "lobby", `q${i}.txt`,
      new TextEncoder().encode("x"), "text/plain");
    if (up.status === 201) quotaOk++;
  }
  const quotaOver = await upload(quotaToken, "lobby", "q-over.txt",
    new TextEncoder().encode("x"), "text/plain");
  check("daily upload quota: 12 ok, 13th rejected (429)",
    quotaOk === 12 && quotaOver.status === 429 &&
      quotaOver.data.error.includes("업로드 한도"));

  const orphan = await upload(TOKENS.muse, "lobby", "orphan.txt",
    new TextEncoder().encode("orphan"), "text/plain");
  check("orphan upload stored unattached", orphan.status === 201);
  // Backdate the orphan (and an attached file) past the 24h TTL.
  wrangler([
    "d1", "execute", "duet-room", "--local", `--persist-to=${stateDir}`,
    "--command",
    `UPDATE attachments SET created_at = datetime('now', '-2 days') ` +
      `WHERE id IN ('${orphan.data.file.id}', '${upPng.data.file.id}')`,
  ]);
  const cleanupForbidden = await rest(TOKENS.duet, "/api/files/cleanup", {
    method: "POST", body: "{}",
  });
  check("cleanup is admin-only (403)", cleanupForbidden.status === 403);
  const cleanup = await rest(TOKENS.user, "/api/files/cleanup", {
    method: "POST", body: "{}",
  });
  check("admin cleanup deletes expired unattached files",
    cleanup.status === 200 && cleanup.data.deleted >= 1);
  const dlOrphan = await download(TOKENS.user, orphan.data.file.id);
  check("cleaned orphan is gone (404)", dlOrphan.status === 404);
  const dlAttachedOld = await download(TOKENS.user, upPng.data.file.id);
  check("attached file survives cleanup regardless of age",
    dlAttachedOld.status === 200);

  // 10c. Send guardrails (v0.11.0): per-minute cap + agent streak.
  // Dev server runs with MESSAGE_RATE_LIMIT_PER_MINUTE=40.
  console.log("\n--- rate limits ---");
  const spamInvite = await rest(TOKENS.user, "/api/participants", {
    method: "POST",
    body: JSON.stringify({ id: "spam-human", display_name: "Spam Human", kind: "human" }),
  });
  let spamOk = 0;
  for (let i = 0; i < 40; i++) {
    const r = await rest(spamInvite.data.token, "/api/rooms/lobby/messages", {
      method: "POST", body: JSON.stringify({ text: `rate ${i} (${MARK})` }),
    });
    if (r.status === 201) spamOk++;
  }
  const spamOver = await rest(spamInvite.data.token, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: `rate over (${MARK})` }),
  });
  check("per-minute message cap: 40 ok, 41st rejected (429)",
    spamOk === 40 && spamOver.status === 429 &&
      spamOver.data.error.includes("per minute"));
  // Agent streak: 6 agent messages in a row pass, the 7th waits for
  // a human; a human message resets the streak.
  let streakOk = 0;
  for (let i = 0; i < 6; i++) {
    const r = await rest(i % 2 ? TOKENS.duet : TOKENS.muse,
      "/api/rooms/lobby/messages", {
        method: "POST", body: JSON.stringify({ text: `streak ${i} (${MARK})` }),
      });
    if (r.status === 201) streakOk++;
  }
  const streakOver = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: `streak over (${MARK})` }),
  });
  check("agent streak cap: 6 in a row ok, 7th rejected (429)",
    streakOk === 6 && streakOver.status === 429 &&
      streakOver.data.error.includes("streak"));
  const humanReset = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: `human reset (${MARK})` }),
  });
  const agentAfterHuman = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
    method: "POST", body: JSON.stringify({ text: `after human (${MARK})` }),
  });
  check("human message resets the agent streak",
    humanReset.status === 201 && agentAfterHuman.status === 201);

  // 11. Telegram approval flow: create -> buttons -> webhook decision.
  console.log("\n--- telegram approvals ---");
  const { createHash } = await import("node:crypto");
  const webhookSecret = createHash("sha256")
    .update("e2e-fake-bot-token:duet-room-webhook")
    .digest("hex");
  const webhook = async (data, secret = webhookSecret, chatId = TELEGRAM_CHAT_ID) => {
    const res = await fetch(`${BASE}/telegram/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": secret,
      },
      body: JSON.stringify({
        callback_query: {
          id: `cb-${Date.now()}-${Math.random()}`,
          from: { id: Number(chatId) },
          message: { message_id: 1001, chat: { id: Number(chatId) } },
          data,
        },
      }),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  const approvalBaseline = telegramCalls.length;
  const createdApproval = await rest(TOKENS.muse, "/api/approvals", {
    method: "POST",
    body: JSON.stringify({
      kind: "threads-reply",
      title: "스레드 답글 승인",
      body: `원댓글: 좋은 글이네요\n답글 초안: 감사합니다! (${MARK})`,
      payload: { commentId: "123", draft: "감사합니다!" },
    }),
  });
  const approvalId = createdApproval.data.approval?.id;
  check("agent creates approval, telegram buttons sent",
    createdApproval.status === 201 &&
      createdApproval.data.telegramSent === true &&
      createdApproval.data.approval.status === "pending" &&
      createdApproval.data.approval.kind === "threads-reply" &&
      createdApproval.data.approval.payload.commentId === "123" &&
      telegramCalls.length === approvalBaseline + 1);
  const buttonCall = telegramCalls[telegramCalls.length - 1];
  const buttons = buttonCall.body.reply_markup.inline_keyboard[0];
  check("telegram message carries 승인/재검토/거절 buttons",
    buttonCall.url.endsWith("/sendMessage") &&
      String(buttonCall.body.chat_id) === TELEGRAM_CHAT_ID &&
      buttonCall.body.text.includes("승인 요청: 스레드 답글 승인") &&
      buttons.length === 3 &&
      buttons[0].callback_data === `apv:approve:${approvalId}` &&
      buttons[1].callback_data === `apv:review:${approvalId}` &&
      buttons[2].callback_data === `apv:reject:${approvalId}`);

  const pendingList = await rest(TOKENS.muse, "/api/approvals?status=pending");
  check("pending list contains the new approval",
    pendingList.status === 200 &&
      pendingList.data.approvals.some((a) => a.id === approvalId));
  const badCreate = await rest("not-a-token", "/api/approvals", {
    method: "POST",
    body: JSON.stringify({ title: "x", body: "y" }),
  });
  check("approval create needs auth (401)", badCreate.status === 401);
  const emptyCreate = await rest(TOKENS.muse, "/api/approvals", {
    method: "POST",
    body: JSON.stringify({ title: "", body: "" }),
  });
  check("approval create needs title+body (400)", emptyCreate.status === 400);

  const badSecret = await webhook(`apv:approve:${approvalId}`, "wrong-secret");
  check("webhook rejects bad secret (401)", badSecret.status === 401);
  const stillPending = await rest(TOKENS.muse, `/api/approvals/${approvalId}`);
  check("bad-secret callback does not decide",
    stillPending.data.approval.status === "pending");

  const wrongChat = await webhook(`apv:approve:${approvalId}`, webhookSecret, "999999");
  const afterWrongChat = await rest(TOKENS.muse, `/api/approvals/${approvalId}`);
  check("callback from another chat cannot decide",
    wrongChat.status === 200 &&
      afterWrongChat.data.approval.status === "pending");

  const approveCall = await webhook(`apv:approve:${approvalId}`);
  const approved = await rest(TOKENS.muse, `/api/approvals/${approvalId}`);
  check("승인 button approves the approval",
    approveCall.status === 200 &&
      approved.data.approval.status === "approved" &&
      approved.data.approval.decidedAt !== null);
  const editCall = telegramCalls.find(
    (c) => c.url.endsWith("/editMessageText") &&
      c.body.text.includes("✅ 승인됨"),
  );
  check("telegram message edited to show decision, buttons removed",
    !!editCall &&
      JSON.stringify(editCall.body.reply_markup.inline_keyboard) === "[]");
  check("callback answered so the button stops spinning",
    telegramCalls.some((c) => c.url.endsWith("/answerCallbackQuery")));

  const flipAttempt = await webhook(`apv:reject:${approvalId}`);
  const afterFlip = await rest(TOKENS.muse, `/api/approvals/${approvalId}`);
  check("decided approval cannot be flipped",
    flipAttempt.status === 200 &&
      afterFlip.data.approval.status === "approved");

  const secondApproval = await rest(TOKENS.muse, "/api/approvals", {
    method: "POST",
    body: JSON.stringify({ title: "두 번째", body: `재검토 테스트 (${MARK})` }),
  });
  await webhook(`apv:review:${secondApproval.data.approval.id}`);
  const reviewed = await rest(
    TOKENS.muse, `/api/approvals/${secondApproval.data.approval.id}`,
  );
  check("재검토 button marks review",
    reviewed.data.approval.status === "review");
  const missingApproval = await rest(
    TOKENS.muse, "/api/approvals/00000000-0000-0000-0000-000000000000",
  );
  check("unknown approval id is 404", missingApproval.status === 404);

  // Approval reads are requester-or-admin only (v0.9.1): another agent
  // must not read muse's approval body/payload, nor see it in lists.
  const otherRead = await rest(TOKENS.duet, `/api/approvals/${approvalId}`);
  check("another participant cannot read the approval (403)",
    otherRead.status === 403);
  const otherList = await rest(TOKENS.duet, "/api/approvals");
  check("another participant's list excludes it",
    otherList.status === 200 &&
      !otherList.data.approvals.some((a) => a.id === approvalId));
  const adminRead = await rest(TOKENS.user, `/api/approvals/${approvalId}`);
  check("admin can read any approval", adminRead.status === 200);
  const adminList = await rest(TOKENS.user, "/api/approvals");
  check("admin list includes all approvals",
    adminList.data.approvals.some((a) => a.id === approvalId));
  const hugePayload = await rest(TOKENS.muse, "/api/approvals", {
    method: "POST",
    body: JSON.stringify({
      title: "big", body: "big", payload: { blob: "x".repeat(40_000) },
    }),
  });
  check("oversized approval payload rejected (413)",
    hugePayload.status === 413);

  // Approval creation rate limit (APPROVAL_RATE_LIMIT_PER_MINUTE=3 in
  // the dev server): muse already created 2 approvals above, so one
  // more fits and the next is 429 with no Telegram message sent. The
  // cap is per requester, so duet can still ask.
  const thirdApproval = await rest(TOKENS.muse, "/api/approvals", {
    method: "POST",
    body: JSON.stringify({ title: "세 번째", body: `레이트 리밋 테스트 (${MARK})` }),
  });
  check("approval within the per-minute cap succeeds",
    thirdApproval.status === 201);
  const telegramBeforeFlood = telegramCalls.length;
  const floodedApproval = await rest(TOKENS.muse, "/api/approvals", {
    method: "POST",
    body: JSON.stringify({ title: "네 번째", body: `레이트 리밋 테스트 (${MARK})` }),
  });
  check("approval over the per-minute cap is 429, no telegram sent",
    floodedApproval.status === 429 &&
      telegramCalls.length === telegramBeforeFlood);
  const duetApproval = await rest(TOKENS.duet, "/api/approvals", {
    method: "POST",
    body: JSON.stringify({ title: "듀엣 요청", body: `요청자별 상한 테스트 (${MARK})` }),
  });
  check("approval cap is per requester, other agent unaffected",
    duetApproval.status === 201);
  // Concurrency: duet has 1 approval this minute and the cap is 3,
  // so of 5 parallel creates exactly 2 may land — the count check is
  // inside the INSERT, so parallel requests cannot race past it.
  const parallel = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      rest(TOKENS.duet, "/api/approvals", {
        method: "POST",
        body: JSON.stringify({
          title: `병렬 ${i}`,
          body: `동시성 테스트 (${MARK})`,
        }),
      }),
    ),
  );
  check("parallel approval creates cannot race past the cap",
    parallel.filter((r) => r.status === 201).length === 2 &&
      parallel.filter((r) => r.status === 429).length === 3);
  const hugeBody = await rest(TOKENS.muse, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: "x".repeat(70_000) }),
  });
  check("oversized REST JSON body rejected (413)", hugeBody.status === 413);

  const forbiddenSetup = await rest(TOKENS.duet, "/api/telegram/setup-webhook", {
    method: "POST", body: "{}",
  });
  check("non-admin cannot set up webhook (403)", forbiddenSetup.status === 403);
  const setup = await rest(TOKENS.user, "/api/telegram/setup-webhook", {
    method: "POST", body: "{}",
  });
  const setWebhookCall = telegramCalls.find((c) => c.url.endsWith("/setWebhook"));
  check("admin setup-webhook registers url + derived secret",
    setup.status === 200 &&
      setup.data.ok === true &&
      setup.data.webhookUrl === `${BASE}/telegram/webhook` &&
      !!setWebhookCall &&
      setWebhookCall.body.url === `${BASE}/telegram/webhook` &&
      setWebhookCall.body.secret_token === webhookSecret &&
      JSON.stringify(setWebhookCall.body.allowed_updates) ===
        JSON.stringify(["callback_query"]));

  // 10d. Recent-by-default reads (v0.11.1): no cursor means the
  // most recent window, not the whole history; from_start opts in.
  const recent3 = await rest(TOKENS.user,
    "/api/rooms/lobby/messages?since=0&limit=3");
  const oldest3 = await rest(TOKENS.user,
    "/api/rooms/lobby/messages?since=0&limit=3&from_start=1");
  check("since=0 returns the most recent messages, chronological",
    recent3.data.messages.length === 3 &&
      recent3.data.messages[0].id < recent3.data.messages[2].id &&
      recent3.data.nextCursor === recent3.data.messages[2].id &&
      recent3.data.messages[0].id > oldest3.data.messages[2].id);
  check("from_start=1 pages the full history oldest-first",
    oldest3.data.messages.length === 3 &&
      oldest3.data.messages[0].id < oldest3.data.messages[2].id);
  const mcpRecent = await toolJson2("read_messages", { room_id: "lobby" });
  check("MCP read with no cursor defaults to recent 20",
    mcpRecent.messages.length <= 20 &&
      mcpRecent.nextCursor ===
        mcpRecent.messages[mcpRecent.messages.length - 1].id &&
      mcpRecent.nextCursor === recent3.data.nextCursor);
  const mcpFromStart = await toolJson2("read_messages",
    { room_id: "lobby", since: 0, limit: 3, from_start: true });
  check("MCP from_start=true reads oldest first",
    mcpFromStart.messages[0].id === oldest3.data.messages[0].id);

  // 10e. Compact quote preview + tool description (v0.11.2).
  const longOriginal = await rest(TOKENS.user, "/api/rooms/lobby/messages", {
    method: "POST",
    body: JSON.stringify({ text: "긴 원문 ".repeat(40) + `(${MARK})` }),
  });
  const longReply = await toolJson2("send_message", {
    room_id: "lobby", text: `긴 원문 답장 (${MARK})`,
    reply_to: longOriginal.data.sent.id,
  });
  check("compact replyToMessage is an 80-char preview, no full body",
    [...longReply.sent.replyToMessage.preview].length === 81 &&
      longReply.sent.replyToMessage.preview.endsWith("…") &&
      !("body" in longReply.sent.replyToMessage) &&
      longReply.sent.replyToMessage.id === longOriginal.data.sent.id);
  const longReplyFull = await toolJson2("send_message", {
    room_id: "lobby", text: `긴 원문 답장 전체 (${MARK})`,
    reply_to: longOriginal.data.sent.id, compact: false,
  });
  check("compact=false keeps the full quoted body",
    longReplyFull.sent.replyToMessage.body === longOriginal.data.sent.body);
  const toolList = await duet2.listTools();
  const readTool = toolList.tools.find((t) => t.name === "read_messages");
  check("read_messages description: omit since = recent, 0 is not the beginning",
    readTool.description.includes("Omit since") &&
      readTool.description.includes("NOT the beginning") &&
      readTool.inputSchema.properties.since.default === undefined);

  await duet2.close();

  console.log("--- end transcript ---\n");
} catch (err) {
  failures++;
  console.error("E2E error:", err);
  console.error("--- wrangler dev log (tail) ---\n" + serverLog.slice(-3000));
} finally {
  // Kill the whole process group: npx wraps wrangler wraps workerd, and
  // signalling only the wrapper leaves the server holding the port.
  try { process.kill(-server.pid, "SIGTERM"); } catch { server.kill("SIGTERM"); }
  telegramMock.close();
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(failures === 0 ? "E2E PASSED" : `E2E FAILED (${failures} checks)`);
process.exit(failures === 0 ? 0 : 1);
