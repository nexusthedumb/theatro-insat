// THEATRO INSAT — seat plan (Vercel serverless function)
//
// GET  /api/state?event=ID[&since=N][&eventsSince=M]   → public: seats that are taken + shows
//        seats = { G14: "unavailable" (blocked by the staff) | "reserved" (being paid, awaiting
//        validation or confirmed) }. Free seats are not listed.
// The two calls below need the staff code (header X-Theatro-Pin, see api/_lib/core.js):
// POST /api/state {action:"apply", event, force, changes:[{id, from, to}]}
//        Blocks / frees seats. Each change is applied ONLY if the seat is still in state "from"
//        on the server (one atomic Lua script). A spectator's reservation is never touched here,
//        even with force: it is accepted / refused in admin.html.
// POST /api/state {action:"createEvent", event:{id, title, date}}

const C = require("./_lib/core");
const { configured } = require("./_lib/redis");

const STATUSES = new Set(["available", "unavailable"]);

// ARGV: now, force, then (id, from, to) triples.
// Returns { version, applied[], conflicts[], flat HGETALL }.
const APPLY_LUA = `
local hk = KEYS[1]
local vk = KEYS[2]
local now = tonumber(ARGV[1])
local force = ARGV[2] == "1"
local applied = {}
local conflicts = {}
for i = 3, #ARGV, 3 do
  local id = ARGV[i]
  local from = ARGV[i + 1]
  local to = ARGV[i + 2]
  local raw = redis.call("HGET", hk, id)
  local cur = "available"
  if raw == "unavailable" then
    cur = "unavailable"
  elseif raw then
    local exp = string.match(raw, "^hold:.+:(%d+)$")
    if not (exp and tonumber(exp) < now) then cur = "reserved" end
  end
  if cur == "reserved" then
    table.insert(conflicts, id)
  elseif cur == to then
    if from ~= to then table.insert(conflicts, id) end
  elseif force or cur == from then
    if to == "available" then redis.call("HDEL", hk, id) else redis.call("HSET", hk, id, to) end
    table.insert(applied, id)
  else
    table.insert(conflicts, id)
  end
end
local ver
if #applied > 0 then ver = redis.call("INCR", vk) else ver = tonumber(redis.call("GET", vk) or "0") end
return { ver, applied, conflicts, redis.call("HGETALL", hk) }
`;

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!configured()) return res.status(503).json({ error: "not_configured" });

  try {
    if (req.method === "GET") {
      const q = req.query || {};
      const ev = String(q.event || "");
      if (!C.EVENT_ID_RE.test(ev)) return res.status(400).json({ error: "bad_event" });

      await C.sweepNowAndThen();
      const [ver, evVer] = await C.redis(["MGET", C.K.ver(ev), C.K.eventsVer]);
      const out = { version: Number(ver) || 0, eventsVersion: Number(evVer) || 0 };

      if (q.since === undefined || Number(q.since) !== out.version) {
        out.seats = C.publicSeatMap(await C.redis(["HGETALL", C.K.seats(ev)]));
      }
      if (q.eventsSince === undefined || Number(q.eventsSince) !== out.eventsVersion) {
        out.events = C.parseEvents(await C.redis(["HGETALL", C.K.events]));
      }
      return res.status(200).json(out);
    }

    if (req.method === "POST") {
      if (!(await C.requireAdmin(req, res))) return;
      const body = C.readBody(req);

      if (body.action === "apply") {
        const ev = String(body.event || "");
        const changes = Array.isArray(body.changes) ? body.changes : [];
        if (!C.EVENT_ID_RE.test(ev)) return res.status(400).json({ error: "bad_event" });
        if (!changes.length || changes.length > 800) return res.status(400).json({ error: "bad_changes" });

        const args = [String(Date.now()), body.force ? "1" : "0"];
        for (const c of changes) {
          if (!c || !Object.hasOwn(C.V.SEAT_META, String(c.id)) || !STATUSES.has(c.from) || !STATUSES.has(c.to)) {
            return res.status(400).json({ error: "bad_change" });
          }
          args.push(c.id, c.from, c.to);
        }

        const [version, applied, conflicts, flat] =
          await C.redis(["EVAL", APPLY_LUA, "2", C.K.seats(ev), C.K.ver(ev), ...args]);
        return res.status(200).json({
          version: Number(version) || 0,
          applied: applied || [],
          conflicts: conflicts || [],
          seats: C.publicSeatMap(flat)
        });
      }

      if (body.action === "createEvent") {
        const e = body.event || {};
        const id = String(e.id || "");
        const title = C.cleanText(e.title, 120);
        const date = C.cleanText(e.date, 80);
        if (!C.EVENT_ID_RE.test(id) || !title) return res.status(400).json({ error: "bad_event" });

        await C.redis(["HSET", C.K.events, id, JSON.stringify({ id, title, date, createdAt: Date.now() })]);
        const eventsVersion = await C.redis(["INCR", C.K.eventsVer]);
        const events = C.parseEvents(await C.redis(["HGETALL", C.K.events]));
        return res.status(200).json({ eventsVersion: Number(eventsVersion) || 0, events });
      }

      return res.status(400).json({ error: "bad_action" });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "method_not_allowed" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error" });
  }
};
