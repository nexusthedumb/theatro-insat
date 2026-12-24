// THEATRO INSAT — public booking API (no code needed)
//
// POST {action:"hold", event, seats:[ids], name, email, phone}
//      → takes the seats for HOLD_MINUTES while the spectator pays, returns {ref, token}
// GET  ?action=get&ref=&t=            → the spectator's reservation (payment page)
// GET  ?action=numbers&amount=        → D17 numbers that are « Disponible » AND can still receive this amount today
// POST {action:"submit", ref, t, numberId, proof:{name, type, data(base64)}}
//      → payment proof sent: reservation « En attente de validation », seats stay blocked
// POST {action:"cancel", ref, t}      → the spectator gives up before paying: seats back on sale

const C = require("./_lib/core");
const { configured } = require("./_lib/redis");

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!configured()) return res.status(503).json({ error: "not_configured" });

  try {
    await C.sweepExpiredHolds();

    if (req.method === "GET") {
      const q = req.query || {};
      if (q.action === "get") {
        const r = await C.getReservation(String(q.ref || ""));
        if (!r || !C.safeEqual(String(q.t || ""), r.token)) return res.status(404).json({ error: "not_found" });
        return res.status(200).json({ reservation: C.publicReservation(r) });
      }
      if (q.action === "numbers") {
        const amount = Math.max(0, Number(q.amount) || 0);
        const list = (await C.getNumbers())
          .filter(n => n.available && n.remaining >= amount)
          .map(n => ({ id: n.id, phone: n.phone, holder: n.holder || "", label: n.label || "" }));
        return res.status(200).json({ numbers: list, serverNow: Date.now() });
      }
      return res.status(400).json({ error: "bad_action" });
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ error: "method_not_allowed" });
    }

    const body = C.readBody(req);

    /* ------------------------------------------------------------ hold */
    if (body.action === "hold") {
      const ev = await C.getEvent(String(body.event || ""));
      if (!ev) return res.status(400).json({ error: "bad_event" });
      const ids = Array.isArray(body.seats) ? body.seats : [];
      if (!ids.length || ids.length > C.V.MAX_SEATS_PER_BOOKING) return res.status(400).json({ error: "bad_seats" });
      const seats = C.seatsForBooking(ids);
      if (!seats) return res.status(400).json({ error: "bad_seats" });

      const name = C.cleanText(body.name, 80);
      const email = C.cleanText(body.email, 120).toLowerCase();
      const phone = C.cleanPhone(body.phone);
      if (name.length < 3) return res.status(400).json({ error: "bad_name" });
      if (!C.EMAIL_RE.test(email)) return res.status(400).json({ error: "bad_email" });
      if (phone && phone.replace(/\D/g, "").length < 8) return res.status(400).json({ error: "bad_phone" });

      // generous: everybody on the campus Wi-Fi shares the same address
      if (!(await C.rateLimit(req, "hold", 30, 600))) return res.status(429).json({ error: "too_many" });

      // unique reference
      let ref = null;
      for (let i = 0; i < 5 && !ref; i++) {
        const cand = C.newRef();
        if (await C.redis(["SET", C.K.res(cand), "{}", "NX"])) ref = cand;
      }
      if (!ref) return res.status(500).json({ error: "server_error" });

      const now = Date.now();
      const holdExpiresAt = now + C.HOLD_MINUTES * 60 * 1000;
      const conflicts = await C.claimSeats(ev.id, ref, `hold:${ref}:${holdExpiresAt}`, seats.map(s => s.id), now);
      if (conflicts && conflicts.length) {
        await C.redis(["DEL", C.K.res(ref)]);
        return res.status(409).json({ error: "seats_taken", seats: conflicts });
      }

      const r = {
        ref, token: C.newToken(),
        event: { id: ev.id, title: ev.title, date: ev.date || "", day: ev.day || "", time: ev.time || "" },
        seats, amount: C.round3(seats.reduce((t, s) => t + s.price, 0)),
        name, email, phone, createdAt: now, holdExpiresAt
      };
      await C.saveReservation(r);
      await C.pipeline([
        ["HSET", C.K.status, ref, "awaiting_payment"],
        ["ZADD", C.K.index, String(now), ref],
        ["ZADD", C.K.holds, String(holdExpiresAt), `${ev.id}|${ref}`],
        ["INCR", C.K.resVer]
      ]);
      return res.status(200).json({ ref, token: r.token, amount: r.amount, holdExpiresAt });
    }

    /* ------------------------------------------------------------ submit proof */
    if (body.action === "submit") {
      const r = await C.getReservation(String(body.ref || ""));
      if (!r || !C.safeEqual(String(body.t || ""), r.token)) return res.status(404).json({ error: "not_found" });
      if (r.status === "pending" || r.status === "confirmed") return res.status(409).json({ error: "already_submitted", reservation: C.publicReservation(r) });
      if (r.status !== "awaiting_payment" && r.status !== "expired") return res.status(409).json({ error: "closed", reservation: C.publicReservation(r) });
      if (!(await C.rateLimit(req, "submit", 60, 600))) return res.status(429).json({ error: "too_many" });

      // the number the spectator paid on
      // (accepted even if it became unavailable meanwhile: the transfer may already be done)
      const numbers = await C.getNumbers({ archived: true });
      const num = numbers.find(n => n.id === String(body.numberId || ""));
      if (!num) return res.status(400).json({ error: "bad_number" });

      // the proof (image or PDF)
      const p = body.proof || {};
      const type = String(p.type || "").toLowerCase();
      const data = String(p.data || "").replace(/^data:[^;]+;base64,/, "");
      if (!C.PROOF_TYPES.has(type) || !/^[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ error: "bad_proof" });
      const size = Math.floor(data.length * 3 / 4);
      if (size < 200 || size > C.PROOF_MAX_BYTES) return res.status(400).json({ error: "bad_proof_size" });

      // stored first: if this fails nothing has changed and the spectator can simply retry
      const proofName = C.cleanText(p.name, 120) || "preuve";
      await C.redis(["SET", C.K.proof(r.ref), JSON.stringify({ type, name: proofName, data }), "EX", String(180 * 86400)]);

      // the seats: still held by this reservation (or free again if the hold just ran out)
      const now = Date.now();
      const conflicts = await C.claimSeats(r.event.id, r.ref, `pending:${r.ref}`, r.seats.map(s => s.id), now);
      if (conflicts && conflicts.length) {
        await C.casStatus(r.ref, "expired", "awaiting_payment");
        return res.status(409).json({ error: "seats_lost", seats: conflicts });
      }
      const prev = await C.casStatus(r.ref, "pending", "awaiting_payment", "expired");
      if (!prev) {
        await C.releaseSeats(r.event.id, r.ref, "", r.seats.map(s => s.id));
        return res.status(409).json({ error: "closed" });
      }

      // count the amount on the number for today (resets by itself at midnight, Tunis time)
      const day = C.today(now);
      await C.pipeline([
        ["HINCRBYFLOAT", C.K.used(day), num.id, String(r.amount)],
        ["EXPIRE", C.K.used(day), String(120 * 86400)],
        ["ZADD", C.K.tx(num.id), String(now), r.ref],
        ["ZREM", C.K.holds, `${r.event.id}|${r.ref}`]
      ]);

      Object.assign(r, {
        submittedAt: now, numberId: num.id, numberPhone: num.phone, numberHolder: num.holder || "",
        txDay: day, txCounted: true,
        overLimit: num.usedToday + r.amount > num.limit || !num.available,
        proof: { name: proofName, type, size }
      });
      r.status = "pending";
      await C.saveReservation(r);
      return res.status(200).json({ reservation: C.publicReservation(r) });
    }

    /* ------------------------------------------------------------ cancel before paying */
    if (body.action === "cancel") {
      const r = await C.getReservation(String(body.ref || ""));
      if (!r || !C.safeEqual(String(body.t || ""), r.token)) return res.status(404).json({ error: "not_found" });
      const prev = await C.casStatus(r.ref, "cancelled", "awaiting_payment", "expired");
      if (!prev) return res.status(409).json({ error: "closed" });
      await C.releaseSeats(r.event.id, r.ref, "", r.seats.map(s => s.id));
      await C.redis(["ZREM", C.K.holds, `${r.event.id}|${r.ref}`]);
      r.status = "cancelled";
      return res.status(200).json({ reservation: C.publicReservation(r) });
    }

    return res.status(400).json({ error: "bad_action" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error" });
  }
};
