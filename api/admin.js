// THEATRO INSAT — admin API. Every call needs the header X-Theatro-Pin = THEATRO_ADMIN_PIN
// (or THEATRO_PIN if THEATRO_ADMIN_PIN is not set).
//
// GET  ?action=overview[&since=N]       reservations (left out if nothing changed since version N) 
//                                       + D17 numbers with today's totals
// GET  ?action=proof&ref=               the payment proof of a reservation
// GET  ?action=history&numberId=        every reservation paid on a number
// GET  ?action=usage                    what a reset would free, show by show
// POST {action:"resetSeats", event}     → every seat of the show (or "all") available, reservations « Annulée »
// POST {action:"accept", ref}           → « Confirmée », seats validated, confirmation e-mail sent
// POST {action:"refuse", ref, reason}   → « Refusée », seats freed, the number's daily total corrected
// POST {action:"resendEmail", ref}
// POST {action:"addNumber", phone, holder}
// POST {action:"updateNumber", id, phone, holder}
// POST {action:"setEnabled", id, enabled}
// POST {action:"deleteNumber", id}

const crypto = require("crypto");
const C = require("./_lib/core");
const { configured } = require("./_lib/redis");
const { sendConfirmation, mailConfigured } = require("./_lib/mail");

function stripReservation(r) {
  const out = { ...r };
  delete out.token;
  out.statusLabel = C.STATUS_FR[out.status] || out.status;
  return out;
}

async function overview(since) {
  const now = Date.now();
  // read before the list: a change in between is simply sent again next time
  const version = Number(await C.redis(["GET", C.K.resVer])) || 0;
  const out = {
    version,
    numbers: await C.getNumbers({ archived: true }),
    day: C.today(now),
    dailyLimit: C.DAILY_LIMIT,
    mailConfigured: mailConfigured(),
    serverNow: now
  };
  if (since !== undefined && Number(since) === version) return out;
  const refs = await C.redis(["ZREVRANGE", C.K.index, "0", "1499"]);
  const all = await C.getReservations(refs || []);
  // a "paiement en cours" reservation whose time is up is shown as expired even before the sweep runs
  for (const r of all) if (r.status === "awaiting_payment" && r.holdExpiresAt < now) r.status = "expired";
  out.reservations = all.filter(r => r.ref).map(stripReservation);
  return out;
}

async function mailAndRecord(r) {
  const result = await sendConfirmation(r);
  r.mail = { ok: result.ok, at: Date.now(), error: result.ok ? "" : result.error };
  await C.saveReservation(r);
  return r.mail;
}

function numberFields(body, existing) {
  const phone = C.cleanPhone(body.phone != null ? body.phone : existing && existing.phone);
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return { error: "bad_phone" };
  return {
    phone,
    holder: C.cleanText(body.holder != null ? body.holder : existing && existing.holder, 60)
  };
}

// "+216 20 123 456", "0021620123456" and "20123456" are the same phone
function samePhone(numbers, phone, exceptId) {
  const key = (p) => p.replace(/\D/g, "").replace(/^(00)?216(?=\d{8}$)/, "");
  return numbers.find(n => n.id !== exceptId && key(n.phone) === key(phone));
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!configured()) return res.status(503).json({ error: "not_configured" });

  try {
    if (!(await C.requireAdmin(req, res))) return;
    await C.sweepExpiredHolds();

    if (req.method === "GET") {
      const q = req.query || {};
      if (q.action === "overview") return res.status(200).json(await overview(q.since));

      if (q.action === "usage") return res.status(200).json({ events: await C.seatUsage() });

      if (q.action === "proof") {
        const ref = String(q.ref || "");
        if (!C.REF_RE.test(ref)) return res.status(400).json({ error: "bad_ref" });
        const raw = await C.redis(["GET", C.K.proof(ref)]);
        if (!raw) return res.status(404).json({ error: "not_found" });
        return res.status(200).json(JSON.parse(raw));
      }

      if (q.action === "history") {
        const id = String(q.numberId || "");
        if (!C.NUMBER_ID_RE.test(id)) return res.status(400).json({ error: "bad_number" });
        const refs = await C.redis(["ZREVRANGE", C.K.tx(id), "0", "-1"]);
        const list = (await C.getReservations(refs || [])).map(r => ({
          ref: r.ref, name: r.name, email: r.email, amount: r.amount, status: r.status,
          statusLabel: C.STATUS_FR[r.status] || r.status, submittedAt: r.submittedAt, txDay: r.txDay,
          counted: !!r.txCounted, event: r.event, seats: r.seats.map(s => s.label)
        }));
        const number = (await C.getNumbers({ archived: true })).find(n => n.id === id) || null;
        return res.status(200).json({ number, transactions: list });
      }
      return res.status(400).json({ error: "bad_action" });
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ error: "method_not_allowed" });
    }

    const body = C.readBody(req);

    /* ------------------------------------------------------------ reservations */
    if (body.action === "accept") {
      const r = await C.getReservation(String(body.ref || ""));
      if (!r) return res.status(404).json({ error: "not_found" });
      const prev = await C.casStatus(r.ref, "confirmed", "pending");
      if (!prev) return res.status(409).json({ error: "bad_status", status: r.status });
      await C.releaseSeats(r.event.id, r.ref, `confirmed:${r.ref}`, r.seats.map(s => s.id));
      r.status = "confirmed";
      r.decidedAt = Date.now();
      const mail = await mailAndRecord(r);
      return res.status(200).json({ ok: true, mail, reservation: stripReservation(r) });
    }

    if (body.action === "refuse") {
      const r = await C.getReservation(String(body.ref || ""));
      if (!r) return res.status(404).json({ error: "not_found" });
      const prev = await C.casStatus(r.ref, "refused", "pending", "confirmed");
      if (!prev) return res.status(409).json({ error: "bad_status", status: r.status });
      await C.releaseSeats(r.event.id, r.ref, "", r.seats.map(s => s.id));
      // the amount no longer counts against the number's limit for the day it was paid
      if (r.txCounted && r.numberId && r.txDay) {
        await C.redis(["HINCRBYFLOAT", C.K.used(r.txDay), r.numberId, String(-r.amount)]);
        r.txCounted = false;
      }
      r.status = "refused";
      r.decidedAt = Date.now();
      r.refuseReason = C.cleanText(body.reason, 300);
      await C.saveReservation(r);
      return res.status(200).json({ ok: true, reservation: stripReservation(r) });
    }

    if (body.action === "resendEmail") {
      const r = await C.getReservation(String(body.ref || ""));
      if (!r) return res.status(404).json({ error: "not_found" });
      if (r.status !== "confirmed") return res.status(409).json({ error: "bad_status" });
      const mail = await mailAndRecord(r);
      return res.status(200).json({ ok: mail.ok, mail, reservation: stripReservation(r) });
    }

    if (body.action === "resetSeats") {
      const events = (await C.allEvents()).filter(e => body.event === "all" || e.id === body.event);
      if (!events.length) return res.status(400).json({ error: "bad_event" });
      const total = { seats: 0, cancelled: 0 };
      for (const e of events) {
        const r = await C.resetEvent(e.id);
        total.seats += r.seats;
        total.cancelled += r.cancelled;
      }
      return res.status(200).json({ ok: true, ...total });
    }

    /* ------------------------------------------------------------ D17 numbers */
    if (body.action === "addNumber") {
      const f = numberFields(body);
      if (f.error) return res.status(400).json({ error: f.error });
      const same = samePhone(await C.getNumbers({ archived: true }), f.phone);
      if (same && !same.archived) return res.status(409).json({ error: "duplicate_phone" });
      const now = Date.now();
      const id = same ? same.id : "n" + crypto.randomBytes(6).toString("hex");
      await C.redis(["HSET", C.K.numbers, id, JSON.stringify({ id, ...f, enabled: true, createdAt: same ? same.createdAt : now, updatedAt: now })]);
      return res.status(200).json(await overview());
    }

    if (body.action === "updateNumber" || body.action === "setEnabled" || body.action === "deleteNumber") {
      const id = String(body.id || "");
      if (!C.NUMBER_ID_RE.test(id)) return res.status(400).json({ error: "bad_number" });
      const raw = await C.redis(["HGET", C.K.numbers, id]);
      if (!raw) return res.status(404).json({ error: "not_found" });
      const n = JSON.parse(raw);

      if (body.action === "deleteNumber") {
        n.archived = true;                 // kept for its history, never shown to spectators
      } else if (body.action === "setEnabled") {
        n.enabled = !!body.enabled;
      } else {
        const f = numberFields(body, n);
        if (f.error) return res.status(400).json({ error: f.error });
        if (samePhone(await C.getNumbers({ archived: true }), f.phone, id)) return res.status(409).json({ error: "duplicate_phone" });
        Object.assign(n, f);
      }
      n.updatedAt = Date.now();
      await C.redis(["HSET", C.K.numbers, id, JSON.stringify(n)]);
      return res.status(200).json(await overview());
    }

    return res.status(400).json({ error: "bad_action" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error" });
  }
};
