// THEATRO INSAT — shared server logic: seats, reservations, D17 numbers, auth.
//
// Redis keys
//   theatro:events / theatro:events:ver         shows created from the staff plan
//   theatro:seats:<show>  (hash seat → value)   value = "unavailable"          blocked by the staff
//                                                       "hold:<ref>:<expiry ms>" being paid (temporary)
//                                                       "pending:<ref>"          proof sent, awaiting validation
//                                                       "confirmed:<ref>"        validated
//   theatro:ver:<show>                          changes counter of that show's seats
//   theatro:holds (zset "<show>|<ref>" → expiry) holds to release when they expire
//   theatro:res:<ref>          reservation (JSON)
//   theatro:res:status         hash ref → awaiting_payment | pending | confirmed | refused | expired | cancelled
//   theatro:res:index          zset ref → creation time
//   theatro:res:ver            changes counter (lets the admin page poll cheaply)
//   theatro:proof:<ref>        payment proof (JSON: type, name, base64 data)
//   theatro:d17:numbers        hash id → number (JSON)
//   theatro:d17:used:<day>     hash id → DT received that day (Tunis time). A new day = a new key,
//                              so every counter is back to 0 at midnight without any scheduled job.
//   theatro:d17:tx:<id>        zset ref → time: every reservation paid on that number (history)

const crypto = require("crypto");
const { redis, pipeline, toObject } = require("./redis");
const V = require("../../js/venue.js");

// Test deployments set THEATRO_NS so they never touch the real reservations
const NS = (process.env.THEATRO_NS || "theatro").trim();

const K = {
  events: `${NS}:events`,
  eventsVer: `${NS}:events:ver`,
  seats: (ev) => `${NS}:seats:${ev}`,
  ver: (ev) => `${NS}:ver:${ev}`,
  holds: `${NS}:holds`,
  res: (ref) => `${NS}:res:${ref}`,
  status: `${NS}:res:status`,
  index: `${NS}:res:index`,
  resVer: `${NS}:res:ver`,
  proof: (ref) => `${NS}:proof:${ref}`,
  numbers: `${NS}:d17:numbers`,
  used: (day) => `${NS}:d17:used:${day}`,
  tx: (id) => `${NS}:d17:tx:${id}`,
  rl: (kind, ip) => `${NS}:rl:${kind}:${ip}`
};

const EVENT_ID_RE = /^[a-z0-9-]{1,80}$/;
const REF_RE = /^TI-[A-Z0-9]{6}$/;
const NUMBER_ID_RE = /^n[a-z0-9]{6,20}$/;
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/;

const HOLD_MINUTES = 20;            // time to pay once the seats are chosen
const DAILY_LIMIT = 500;            // DT a D17 number can receive per day
const PROOF_MAX_BYTES = 2.5 * 1024 * 1024;
const PROOF_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"]);
const TZ = "Africa/Tunis";

const STATUS_FR = {
  awaiting_payment: "Paiement en cours",
  pending: "En attente de validation",
  confirmed: "Confirmée",
  refused: "Refusée",
  expired: "Expirée",
  cancelled: "Annulée"
};

/* ---------------------------------------------------------------- helpers */
function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  try { return JSON.parse(req.body || "{}"); } catch (_) { return {}; }
}

function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (fwd || req.socket?.remoteAddress || "unknown").replace(/[^0-9a-fA-F:.]/g, "").slice(0, 45) || "unknown";
}

function today(now = Date.now()) {
  // YYYY-MM-DD in Tunis time
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

function round3(n) { return Math.round(Number(n || 0) * 1000) / 1000; }

function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanPhone(v) {
  return String(v == null ? "" : v).replace(/[^\d+]/g, "").slice(0, 16);
}

function newRef() {
  const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(6);
  let s = "";
  for (const b of bytes) s += A[b % A.length];
  return "TI-" + s;
}

function newToken() { return crypto.randomBytes(18).toString("base64url"); }

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Admin code: THEATRO_ADMIN_PIN (or THEATRO_PIN, the code the staff PCs already use).
const ADMIN_PIN = (process.env.THEATRO_ADMIN_PIN || process.env.THEATRO_PIN || "").trim();

// Answers the request itself and returns false when the code is missing or wrong.
// After 20 wrong codes in 10 minutes an address is refused, so the code can't be guessed.
async function requireAdmin(req, res) {
  if (!ADMIN_PIN) { res.status(503).json({ error: "admin_pin_not_configured" }); return false; }
  const given = String(req.headers["x-theatro-pin"] || "").trim();
  if (!given) { res.status(401).json({ error: "pin_required" }); return false; }
  const key = K.rl("pin", clientIp(req));
  if (Number(await redis(["GET", key])) >= 20) { res.status(429).json({ error: "too_many" }); return false; }
  if (safeEqual(given, ADMIN_PIN)) return true;
  await rateLimit(req, "pin", 20, 600);
  res.status(401).json({ error: "pin_required" });
  return false;
}

// At most `max` calls per IP per `windowSec` for this kind of action
async function rateLimit(req, kind, max, windowSec) {
  const key = K.rl(kind, clientIp(req));
  const n = Number(await redis(["INCR", key]));
  if (n === 1) await redis(["EXPIRE", key, String(windowSec)]);
  return n <= max;
}

/* ---------------------------------------------------------------- shows */
function parseEvents(raw) {
  const obj = toObject(raw);
  const list = [];
  for (const id in obj) {
    try { list.push(JSON.parse(obj[id])); } catch (_) {}
  }
  return list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

async function getEvent(id) {
  const builtIn = V.DEFAULT_EVENTS.find(e => e.id === id);
  if (builtIn) return { ...builtIn };
  if (!EVENT_ID_RE.test(id)) return null;
  const raw = await redis(["HGET", K.events, id]);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

/* ---------------------------------------------------------------- seats (atomic Lua) */
const LUA_PARSE = `
local function parse(v)
  if not v then return nil, nil, nil end
  local kind, rest = string.match(v, "^(%a+):(.+)$")
  if not kind then return "blocked", nil, nil end
  if kind == "hold" then
    local r, exp = string.match(rest, "^(.+):(%d+)$")
    return "hold", r, tonumber(exp)
  end
  return kind, rest, nil
end
`;

// Takes seats for a reservation, all or nothing. A seat is takeable if it is free,
// if its hold has expired, or if it is already held by this same reservation.
// KEYS: seats, ver   ARGV: now, ref, value, ids...   → "ok", or "taken:<id>,<id>..." (seats that were not free)
const CLAIM_LUA = LUA_PARSE + `
local now = tonumber(ARGV[1])
local ref = ARGV[2]
local conflicts = {}
for i = 4, #ARGV do
  local v = redis.call("HGET", KEYS[1], ARGV[i])
  if v then
    local kind, r, exp = parse(v)
    if not (kind == "hold" and (r == ref or exp < now)) then table.insert(conflicts, ARGV[i]) end
  end
end
if #conflicts > 0 then return "taken:" .. table.concat(conflicts, ",") end
for i = 4, #ARGV do redis.call("HSET", KEYS[1], ARGV[i], ARGV[3]) end
redis.call("INCR", KEYS[2])
return "ok"
`;

// Moves / frees the seats that belong to a reservation (seats taken by someone
// else in the meantime are left alone). ARGV: ref, value ("" = free), onlyExpiredBefore (0 = any), ids...
const RELEASE_LUA = LUA_PARSE + `
local ref = ARGV[1]
local val = ARGV[2]
local before = tonumber(ARGV[3])
local n = 0
for i = 4, #ARGV do
  local v = redis.call("HGET", KEYS[1], ARGV[i])
  local kind, r, exp = parse(v)
  if r == ref and (before == 0 or (kind == "hold" and exp < before)) then
    if val == "" then redis.call("HDEL", KEYS[1], ARGV[i]) else redis.call("HSET", KEYS[1], ARGV[i], val) end
    n = n + 1
  end
end
if n > 0 then redis.call("INCR", KEYS[2]) end
return n
`;

// Status change only if the reservation is still in one of the expected states.
// KEYS: status hash, reservations version   ARGV: ref, to, from1, from2...   → previous status, or false
const STATUS_CAS_LUA = `
local cur = redis.call("HGET", KEYS[1], ARGV[1])
for i = 3, #ARGV do
  if cur == ARGV[i] then
    redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
    redis.call("INCR", KEYS[2])
    return cur
  end
end
return false
`;

// Returns the seats that could not be taken ([] = all taken for this reservation).
// Anything but an explicit "ok" is a failure: never sell a seat on an unclear answer.
async function claimSeats(ev, ref, value, ids, now = Date.now()) {
  const out = await redis(["EVAL", CLAIM_LUA, "2", K.seats(ev), K.ver(ev), String(now), ref, value, ...ids]);
  if (out === "ok") return [];
  if (typeof out === "string" && out.startsWith("taken:")) return out.slice(6).split(",");
  throw new Error("claim_failed: " + JSON.stringify(out));
}

function releaseSeats(ev, ref, value, ids, onlyExpiredBefore = 0) {
  return redis(["EVAL", RELEASE_LUA, "2", K.seats(ev), K.ver(ev), ref, value, String(onlyExpiredBefore), ...ids]);
}

async function casStatus(ref, to, ...from) {
  const prev = await redis(["EVAL", STATUS_CAS_LUA, "2", K.status, K.resVer, ref, to, ...from]);
  return prev || null;
}

// Seat map as the pages see it: "unavailable" (blocked by the staff) or "reserved"
// (held / awaiting validation / confirmed). Free seats are not listed.
function publicSeatMap(raw, now = Date.now()) {
  const obj = toObject(raw);
  const out = {};
  for (const id in obj) {
    const v = obj[id];
    if (v === "unavailable") { out[id] = "unavailable"; continue; }
    const m = /^hold:.+:(\d+)$/.exec(v);
    if (m && Number(m[1]) < now) continue;          // expired hold = free
    out[id] = "reserved";
  }
  return out;
}

// The seat plan is polled by every visitor: at most one sweep per 10 s and per server instance.
let lastSweep = 0;
async function sweepNowAndThen(now = Date.now()) {
  if (now - lastSweep < 10000) return;
  lastSweep = now;
  await sweepExpiredHolds(now);
}

// Releases the holds whose time is up (seats back on sale, reservation "expirée").
async function sweepExpiredHolds(now = Date.now()) {
  const due = await redis(["ZRANGEBYSCORE", K.holds, "-inf", String(now), "LIMIT", "0", "25"]);
  if (!due || !due.length) return 0;
  for (const member of due) {
    const [ev, ref] = String(member).split("|");
    try {
      const res = await getReservation(ref);
      if (res && EVENT_ID_RE.test(ev)) {
        await releaseSeats(ev, ref, "", res.seats.map(s => s.id), now);
        await casStatus(ref, "expired", "awaiting_payment");
      }
    } catch (e) { console.error("sweep", member, e); }
    await redis(["ZREM", K.holds, member]);
  }
  return due.length;
}

/* ---------------------------------------------------------------- reservations */
async function getReservation(ref) {
  if (!REF_RE.test(String(ref || ""))) return null;
  const [raw, status] = await pipeline([["GET", K.res(ref)], ["HGET", K.status, ref]]);
  if (!raw) return null;
  try {
    const r = JSON.parse(raw);
    if (!r.ref) return null;                       // reference taken, reservation not written yet
    r.status = status || r.status || "awaiting_payment";
    return r;
  } catch (_) { return null; }
}

async function saveReservation(r) {
  const copy = { ...r };
  delete copy.status;                              // the status hash is the source of truth
  await pipeline([["SET", K.res(r.ref), JSON.stringify(copy)], ["INCR", K.resVer]]);
}

async function getReservations(refs) {
  if (!refs.length) return [];
  const out = [];
  for (let i = 0; i < refs.length; i += 100) {
    const chunk = refs.slice(i, i + 100);
    const [raws, statuses] = await pipeline([["MGET", ...chunk.map(K.res)], ["HMGET", K.status, ...chunk]]);
    raws.forEach((raw, j) => {
      if (!raw) return;
      try {
        const r = JSON.parse(raw);
        r.status = statuses[j] || "awaiting_payment";
        out.push(r);
      } catch (_) {}
    });
  }
  return out;
}

// What the spectator's own page may see (no token, no proof data)
function publicReservation(r) {
  return {
    ref: r.ref, status: r.status, statusLabel: STATUS_FR[r.status] || r.status,
    event: r.event, venue: V.VENUE_INFO, seats: r.seats, amount: r.amount,
    name: r.name, email: r.email, phone: r.phone,
    createdAt: r.createdAt, holdExpiresAt: r.holdExpiresAt, submittedAt: r.submittedAt || null,
    numberPhone: r.numberPhone || null, reset: !!r.resetAt, refuseReason: r.status === "refused" ? (r.refuseReason || "") : "",
    serverNow: Date.now()
  };
}

function seatsForBooking(ids) {
  const seen = new Set();
  const seats = [];
  for (const raw of ids) {
    const id = String(raw || "");
    const s = V.SEAT_META[id];
    if (!s || seen.has(id)) return null;
    seen.add(id);
    seats.push({
      id, label: V.seatLabel(s), row: s.row, number: s.number, section: s.section, price: s.price
    });
  }
  return seats.sort((a, b) => a.row.localeCompare(b.row) || V.SEAT_META[a.id].x - V.SEAT_META[b.id].x);
}

/* ---------------------------------------------------------------- global reset (admin) */
async function allEvents() {
  const list = V.DEFAULT_EVENTS.map(e => ({ ...e }));
  for (const e of parseEvents(await redis(["HGETALL", K.events]))) if (!list.some(x => x.id === e.id)) list.push(e);
  return list;
}

// What a reset would free, show by show
async function seatUsage() {
  const events = await allEvents();
  const maps = await pipeline(events.map(e => ["HGETALL", K.seats(e.id)]));
  return events.map((e, i) => {
    const u = { id: e.id, title: e.title, date: e.date || "", blocked: 0, hold: 0, pending: 0, confirmed: 0 };
    const refs = { hold: new Set(), pending: new Set(), confirmed: new Set() };
    for (const v of Object.values(toObject(maps[i]))) {
      const m = /^(hold|pending|confirmed):(TI-[A-Z0-9]{6})/.exec(v);
      if (!m) u.blocked++;
      else if (m[1] !== "hold" || Number(v.split(":")[2]) >= Date.now()) refs[m[1]].add(m[2]);
    }
    for (const k in refs) u[k] = refs[k].size;     // reservations, not seats
    return u;
  });
}

const refsIn = (raw) => [...new Set(Object.values(toObject(raw)).map(v => (/:(TI-[A-Z0-9]{6})/.exec(v) || [])[1]).filter(Boolean))];

// Marks reservations « Annulée », so nobody keeps a valid ticket for a seat that is on sale again.
// The D17 totals are left as they are: that money did arrive on the numbers today.
async function cancelForReset(refs, now) {
  let n = 0;
  for (let i = 0; i < refs.length; i += 50) {
    const list = await getReservations(refs.slice(i, i + 50));
    if (!list.length) continue;
    const prev = await pipeline(list.map(r => ["EVAL", STATUS_CAS_LUA, "2", K.status, K.resVer, r.ref, "cancelled", "awaiting_payment", "pending", "confirmed"]));
    const done = list.filter((_, j) => prev[j]);
    if (done.length) await pipeline(done.map(r => {
      const copy = { ...r, resetAt: now };
      delete copy.status;
      return ["SET", K.res(r.ref), JSON.stringify(copy)];
    }).concat([["INCR", K.resVer]]));
    n += done.length;
  }
  return n;
}

const CLEAR_LUA = `
local all = redis.call("HGETALL", KEYS[1])
redis.call("DEL", KEYS[1])
redis.call("INCR", KEYS[2])
return all
`;

// Every seat of the show back to « Disponible ». The reservations are cancelled BEFORE the seats are
// freed: if something fails half-way, running it again finds and finishes the rest.
async function resetEvent(ev, now = Date.now()) {
  const refs = refsIn(await redis(["HGETALL", K.seats(ev)]));
  let cancelled = await cancelForReset(refs, now);
  const removed = await redis(["EVAL", CLEAR_LUA, "2", K.seats(ev), K.ver(ev)]);
  // reservations made during these few milliseconds
  const late = refsIn(removed).filter(r => !refs.includes(r));
  if (late.length) {
    cancelled += await cancelForReset(late, now);
    for (const r of await getReservations(late)) await releaseSeats(ev, r.ref, "", r.seats.map(s => s.id));
  }
  return { seats: Object.keys(toObject(removed)).length, cancelled };
}

/* ---------------------------------------------------------------- D17 numbers */
// A deleted number is only archived, so its history and today's total survive
// (adding the same phone again brings it back with both).
async function getNumbers({ archived = false, day = today() } = {}) {
  const [raw, used] = await pipeline([["HGETALL", K.numbers], ["HGETALL", K.used(day)]]);
  const usedObj = toObject(used);
  const list = [];
  const obj = toObject(raw);
  for (const id in obj) {
    try {
      const n = JSON.parse(obj[id]);
      if (n.archived && !archived) continue;
      const limit = DAILY_LIMIT;
      const usedToday = round3(Math.max(0, Number(usedObj[id]) || 0));
      const remaining = round3(Math.max(0, limit - usedToday));
      const reachedLimit = usedToday >= limit;
      n.limit = limit;
      n.usedToday = usedToday;
      n.remaining = remaining;
      n.available = !n.archived && n.enabled !== false && !reachedLimit;
      n.statusLabel = n.enabled === false ? "Indisponible (désactivé)"
                    : reachedLimit ? "Indisponible (plafond atteint)" : "Disponible";
      list.push(n);
    } catch (_) {}
  }
  return list.sort((a, b) => (a.order ?? a.createdAt ?? 0) - (b.order ?? b.createdAt ?? 0));
}

module.exports = {
  V, K, redis, pipeline, toObject,
  EVENT_ID_RE, REF_RE, NUMBER_ID_RE, EMAIL_RE, HOLD_MINUTES, DAILY_LIMIT, PROOF_MAX_BYTES, PROOF_TYPES, STATUS_FR,
  readBody, clientIp, today, round3, cleanText, cleanPhone, newRef, newToken, safeEqual,
  requireAdmin, rateLimit, parseEvents, getEvent,
  claimSeats, releaseSeats, casStatus, publicSeatMap, sweepExpiredHolds, sweepNowAndThen,
  getReservation, saveReservation, getReservations, publicReservation, seatsForBooking,
  getNumbers, allEvents, seatUsage, resetEvent
};
