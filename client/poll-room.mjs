#!/usr/bin/env node
/**
 * poll-room: check a duet-room once and exit 10 when an agent should wake.
 *
 * Configuration (environment):
 *   DUET_ROOM_URL        base URL (default http://localhost:8787)
 *   DUET_ROOM_PULSE_KEY  Worker PULSE_KEY (required)
 *   DUET_ROOM_TOKEN      optional participant token to read new messages
 *   DUET_ROOM_SELF_ID    optional participant id to skip own posts
 *
 * Usage:
 *   poll-room [room] [--state <file>] [--self <participantId>]
 *   ./client/poll-room.mjs lobby --state "$HOME/.duet-room-poll-state.json" --self muse
 *
 * Defaults: lobby and .duet-room-poll-state.json in the working directory.
 * Exit 0 on initialization or no wake, 1 on failure, 2 on bad configuration.
 */

import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { parseArgs, stripVTControlCharacters } from "node:util";

const KEY = process.env.DUET_ROOM_PULSE_KEY?.trim();
const TOKEN = process.env.DUET_ROOM_TOKEN?.trim();

if (!KEY) {
  console.error("Set DUET_ROOM_PULSE_KEY to the Worker's pulse key.");
  process.exit(2);
}

let room, file, self, base;
try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { state: { type: "string" }, self: { type: "string" } },
  });
  room = positionals[0] ?? "lobby";
  file = values.state ?? ".duet-room-poll-state.json";
  self = values.self ?? process.env.DUET_ROOM_SELF_ID;
  const url = new URL(process.env.DUET_ROOM_URL ?? "http://localhost:8787");
  const localHttp = url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (positionals.length > 1 || !room || !file || values.self === "" ||
      (url.protocol !== "https:" && !localHttp) || url.username ||
      url.password || url.search || url.hash) {
    throw new Error();
  }
  base = url.href.replace(/\/$/, "") + `/api/rooms/${encodeURIComponent(room)}`;
} catch {
  console.error("Check DUET_ROOM_URL and usage: poll-room [room] [--state <file>] [--self <participantId>]");
  process.exit(2);
}

async function get(path, headers) {
  const res = await fetch(base + path, { headers, redirect: "error" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const lock = file + ".lock";
const busy = new Error("another poll holds the state lock");
const symlink = new Error("state file is a symlink");

function sameLock(stat) {
  const current = lstatSync(lock, { throwIfNoEntry: false });
  return current?.dev === stat.dev && current.ino === stat.ino;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== "ESRCH";
  }
}

function acquireLock() {
  let fd;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const stat = lstatSync(lock);
    if (!stat.isFile()) throw busy;
    const pid = Number(readFileSync(lock, "utf8"));
    // A new owner may still be writing its PID.
    if (!Number.isSafeInteger(pid) || pid <= 0 || pidAlive(pid)) throw busy;
    if (!sameLock(stat)) throw busy;
    unlinkSync(lock);
    fd = openSync(lock, "wx", 0o600);
  }

  const owner = fstatSync(fd);
  process.once("exit", () => {
    if (sameLock(owner)) unlinkSync(lock);
    closeSync(fd);
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => process.exit(1));
  }
  writeFileSync(fd, String(process.pid));
  return owner;
}

function clean(text) {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

// Author names and ids share the message's first line; a line break in
// either could forge a message from someone else, so collapse them.
function cleanLine(text) {
  return clean(text).replace(/[\n\u2028\u2029]+/g, " ");
}

function readState() {
  try {
    if (lstatSync(file).isSymbolicLink()) throw symlink;
    const state = JSON.parse(readFileSync(file, {
      encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    }));
    if (!state || typeof state !== "object" || Array.isArray(state) ||
        !Object.values(state).every((id) => Number.isSafeInteger(id) && id >= 0)) {
      throw new Error();
    }
    return state;
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
}

function save(state, id, owner) {
  if (!sameLock(owner)) throw busy;
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ ...state, [room]: id }) + "\n", { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Wait for stdout before committing the cursor, including when piped.
function print(text) {
  return new Promise((resolve, reject) => {
    process.stdout.once("error", reject);
    process.stdout.write(text + "\n", (err) => err ? reject(err) : resolve());
  });
}

async function poll() {
  const owner = acquireLock();
  const state = readState();
  const pulse = await get("/pulse", { "x-pulse-key": KEY });
  const id = pulse.lastMessageId;
  if (!Number.isSafeInteger(id) || id < 0) throw new Error();
  if (!Object.hasOwn(state, room)) {
    await print(`initialized at ${id}`);
    save(state, id, owner);
    return 0;
  }
  let since = state[room];
  if (id <= since) {
    await print("no new activity");
    return 0;
  }
  // A pulse alone cannot account for other senders across ID gaps.
  let onlyOwn = Boolean(self);
  if (!TOKEN) onlyOwn = onlyOwn && id === since + 1 && pulse.lastSenderId === self;
  const lines = [JSON.stringify(pulse)];
  // Reads mark the whole page read, including posts newer than the pulse.
  // Bound work if writers continuously fill pages. Resume at the saved ID.
  const limit = 50;
  for (let page = 0; TOKEN && page < 100; page++) {
    const path = `/messages?since=${since}&limit=${limit}` +
      (since === 0 ? "&from_start=1" : "");
    const { messages } = await get(path, { authorization: `Bearer ${TOKEN}` });
    if (!Array.isArray(messages)) throw new Error();
    const before = since;
    for (const m of messages) {
      if (!Number.isSafeInteger(m.id) || m.id <= 0 ||
          typeof m.authorName !== "string" || typeof m.authorId !== "string" ||
          typeof m.body !== "string") {
        throw new Error();
      }
      if (m.id <= before) continue;
      if (m.id <= since) throw new Error();
      if (m.authorId !== self) onlyOwn = false;
      const body = clean(m.body).replace(/[\n\u2028\u2029]/g, "$&  ");
      lines.push(`[${m.id}] ${cleanLine(m.authorName)} (${cleanLine(m.authorId)}): ${body}`);
      since = m.id;
    }
    // An empty page is normal after a full page that reached the pulse.
    if (since === before && since < id) throw new Error();
    if (messages.length < limit || since === before) break;
  }
  const cursor = TOKEN ? since : id;
  if (onlyOwn) {
    await print("only own activity");
    save(state, cursor, owner);
    return 0;
  }
  let output = lines.join("\n");
  for (const secret of [KEY, TOKEN]) {
    if (secret) output = output.replaceAll(secret, "[redacted]");
  }
  await print(output);
  save(state, cursor, owner);
  return 10;
}

try {
  process.exitCode = await poll();
} catch (err) {
  // Never echo response bodies, headers or raw fetch errors.
  const status = /^HTTP \d{3}$/.test(err.message) ? ` (${err.message})` : "";
  const reason = err === busy || err === symlink ? err.message : `poll failed${status}`;
  console.error(`poll-room: ${reason}`);
  process.exitCode = 1;
}
