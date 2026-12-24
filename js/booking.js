/* =============================================================================
   THEATRO INSAT — index.html: the spectator's selection, summary and form.
   Uses the seat plan engine (js/plan.js). On submit the server takes the seats
   for 20 minutes (api/booking) and the spectator goes on to paiement.html.
============================================================================= */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const MAX = window.TheatroVenue.MAX_SEATS_PER_BOOKING;
  const BOOKING_KEY = "theatro_booking";   // reservation being paid: {ref, token}
  const DRAFT_KEY = "theatro_draft";       // seats + details, to come back from the payment page

  const chosen = new Set();
  const form = $("bookForm");
  const money = (n) => `${String(Math.round(n * 1000) / 1000).replace(".", ",")} DT`;
  let sending = false;
  let draft = null;

  const readJson = (store, key) => { try { return JSON.parse(store.getItem(key)); } catch (_) { return null; } };
  const isFree = (id) => (workingStatuses[id] || "available") === "available";

  /* ------------------------------------------------------------ selection */
  function toggle(id) {
    if (sending) return;
    const seat = SEAT_META[id];
    if (chosen.has(id)) chosen.delete(id);
    else {
      if (syncMode !== "shared") { showToast("Connexion au plan en cours, réessayez dans un instant"); return; }
      if (!isFree(id)) { showToast(`La place ${seatLabel(seat)} n’est plus disponible`); return; }
      if (chosen.size >= MAX) { showToast(`${MAX} places maximum par réservation`); return; }
      chosen.add(id);
    }
    updateSingleSeatVisual(id);
    render();
  }

  function clear() {
    const ids = [...chosen];
    chosen.clear();
    ids.forEach(updateSingleSeatVisual);
    render();
  }

  // Called each time the plan is refreshed: someone else may have taken a chosen seat
  function onPlanChanged() {
    if (syncMode === "local") $("closedBox").hidden = false;
    if (syncMode === "shared" && serverStatuses) {
      $("closedBox").hidden = true;
      if (draft) restoreDraft();
      if (!sending) {
        const lost = [...chosen].filter(id => !isFree(id));
        if (lost.length) dropSeats(lost);
      }
    }
    render();
  }

  function dropSeats(ids) {
    ids.forEach(id => chosen.delete(id));
    ids.forEach(updateSingleSeatVisual);
    const names = ids.map(id => seatLabel(SEAT_META[id])).join(", ");
    showToast(ids.length > 1 ? `Les places ${names} viennent d’être réservées` : `La place ${names} vient d’être réservée`);
    render();
  }

  /* ------------------------------------------------------------ summary */
  let lastRender = "";
  function render() {
    const ev = appData.events.find(e => e.id === currentEventId);
    const key = [currentEventId, ev && ev.title, ev && ev.date, sending, syncMode, ...chosen].join("|");
    if (key === lastRender) return;
    lastRender = key;

    const seats = [...chosen].map(id => SEAT_META[id]);
    const total = seats.reduce((t, s) => t + s.price, 0);
    // two lines: Arabic and French on one line would be shown in the wrong order
    $("sumShow").replaceChildren(...(ev ? [ev.title, ev.date] : []).filter(Boolean).map(t => {
      const line = document.createElement("span");
      line.textContent = t;
      return line;
    }));
    $("sumEmpty").hidden = seats.length > 0;
    $("sumTotal").textContent = money(total);

    $("sumSeats").innerHTML = "";
    for (const s of seats) {
      const li = document.createElement("li");
      li.innerHTML = `<span><b>${seatLabel(s)}</b><small>Rangée ${s.row}, place ${s.number}, ${s.section}</small></span>
        <span class="price">${money(s.price)}</span>
        <button type="button" class="icon-btn" data-view aria-label="Vue 3D depuis la place ${seatLabel(s)}" title="Vue 3D">👁</button>
        <button type="button" class="icon-btn" data-remove aria-label="Retirer la place ${seatLabel(s)}" title="Retirer">✕</button>`;
      li.querySelector("[data-view]").addEventListener("click", () => openPov(s.id));
      li.querySelector("[data-remove]").addEventListener("click", () => toggle(s.id));
      $("sumSeats").appendChild(li);
    }

    const btn = $("bookBtn");
    btn.disabled = sending || !seats.length || syncMode !== "shared";
    btn.textContent = sending ? "Réservation des places…"
      : seats.length ? `Continuer vers le paiement (${money(total)})` : "Choisissez une place";
    $("buybar").hidden = !seats.length;
    $("buybarText").innerHTML = `<b>${seats.length} place${seats.length > 1 ? "s" : ""}</b> · ${money(total)}`;
  }

  $("buybarBtn").addEventListener("click", () => {
    $("summary").scrollIntoView({ behavior: "smooth", block: "start" });
    form.elements.name.focus({ preventScroll: true });
  });

  /* ------------------------------------------------------------ form */
  const ERRORS = {
    bad_name: ["name", "Indiquez votre nom et votre prénom."],
    bad_email: ["email", "Indiquez une adresse e-mail valide, par exemple prenom@gmail.com."],
    bad_phone: ["phone", "Ce numéro est trop court (8 chiffres)."]
  };
  const errorSlot = { name: "errName", email: "errEmail", phone: "errPhone" };
  function fieldError(field, msg) {
    $(errorSlot[field]).textContent = msg || "";
    form.elements[field].setAttribute("aria-invalid", msg ? "true" : "false");
  }
  function formError(msg) { $("bookError").textContent = msg || ""; $("bookError").hidden = !msg; }

  function details() {
    return { name: form.elements.name.value.trim(), email: form.elements.email.value.trim(), phone: form.elements.phone.value.trim() };
  }
  function check(d) {
    const bad = [];
    if (d.name.length < 3) bad.push("bad_name");
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(d.email)) bad.push("bad_email");
    if (d.phone && d.phone.replace(/\D/g, "").length < 8) bad.push("bad_phone");
    Object.keys(errorSlot).forEach(f => fieldError(f, ""));
    bad.forEach(code => fieldError(...ERRORS[code]));
    if (bad.length) form.elements[ERRORS[bad[0]][0]].focus();
    return !bad.length;
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (sending || !chosen.size) return;
    formError("");
    const d = details();
    if (!check(d)) return;
    sending = true;
    render();
    const seats = [...chosen];
    try {
      const res = await fetch("api/booking", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "hold", event: currentEventId, seats, ...d })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ event: currentEventId, seats, ...d }));
        localStorage.setItem(BOOKING_KEY, JSON.stringify({ ref: data.ref, token: data.token }));
        location.href = `paiement.html#ref=${data.ref}&t=${data.token}`;
        return;                                     // stay in "sending" while the page changes
      }
      sending = false;
      if (data.error === "seats_taken") {
        dropSeats(data.seats.filter(id => chosen.has(id)));
        formError("Certaines places viennent d’être réservées par quelqu’un d’autre. Vérifiez votre sélection puis continuez.");
        refreshFromServer(true);
      } else if (ERRORS[data.error]) {
        fieldError(...ERRORS[data.error]);
        form.elements[ERRORS[data.error][0]].focus();
      } else if (data.error === "too_many") formError("Trop de réservations en peu de temps. Réessayez dans quelques minutes.");
      else formError("La réservation n’a pas pu être enregistrée. Réessayez dans un instant.");
    } catch (_) {
      sending = false;
      formError("Pas de connexion au serveur. Vérifiez votre connexion internet puis réessayez.");
    }
    render();
  });

  /* ------------------------------------------------------------ coming back */
  function restoreDraft() {
    const d = draft;
    draft = null;
    sessionStorage.removeItem(DRAFT_KEY);
    if (d.event !== currentEventId) return;
    d.seats.filter(id => SEAT_META[id] && isFree(id)).slice(0, MAX).forEach(id => { chosen.add(id); updateSingleSeatVisual(id); });
  }

  async function showResume() {
    const b = readJson(localStorage, BOOKING_KEY);
    if (!b || !b.ref || !b.token) return null;
    try {
      const res = await fetch(`api/booking?${new URLSearchParams({ action: "get", ref: b.ref, t: b.token })}`, { cache: "no-store" });
      if (res.status === 404) { localStorage.removeItem(BOOKING_KEY); return null; }
      if (!res.ok) return null;
      const r = (await res.json()).reservation;
      const TEXT = { awaiting_payment: "paiement à terminer", pending: "reçu envoyé, en attente de validation", confirmed: "confirmée", refused: "refusée" };
      if (!TEXT[r.status]) return r.status;
      $("resumeRef").textContent = r.ref;
      $("resumeText").textContent = TEXT[r.status];
      $("resumeLink").href = `paiement.html#ref=${b.ref}&t=${b.token}`;
      $("resumeBox").hidden = false;
      return r.status;
    } catch (_) { return null; }
  }

  window.Booking = { toggle, clear, has: (id) => chosen.has(id), onPlanChanged };

  $("sumMax").textContent = MAX;
  const saved = readJson(sessionStorage, DRAFT_KEY);
  if (saved) for (const f of ["name", "email", "phone"]) form.elements[f].value = saved[f] || "";
  showResume().then(status => {
    // seats chosen before are only put back after a cancellation (otherwise they are already held)
    if (saved && Array.isArray(saved.seats) && (status === "cancelled" || status === "expired")) { draft = saved; onPlanChanged(); }
  });
  render();

  // Back button from the payment page (page restored from the browser's cache)
  window.addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });
})();
