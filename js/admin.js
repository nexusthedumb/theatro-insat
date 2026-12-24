/* =============================================================================
   THEATRO INSAT — admin.html: A. validation of the reservations, B. D17 numbers.
   Every call carries the admin code (THEATRO_ADMIN_PIN); the server checks it.
============================================================================= */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const PIN_KEY = "theatro_insat_pin";           // shared with gestion.html
  const POLL_MS = 5000;

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => `${String(Math.round(n * 1000) / 1000).replace(".", ",")} DT`;
  const phoneText = (p) => String(p || "").replace(/^(?:\+|00)?216(?=\d{8}$)/, "").replace(/^(\d{2})(\d{3})(\d{3})$/, "$1 $2 $3");
  const dateText = (t) => t ? new Date(t).toLocaleString("fr-FR", { timeZone: "Africa/Tunis", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "–";
  const plural = (n, w) => `${n} ${w}${n > 1 ? "s" : ""}`;

  const FILTERS = [
    ["pending", "En attente"], ["confirmed", "Confirmées"], ["refused", "Refusées"],
    ["awaiting_payment", "Paiement en cours"], ["cancelled", "Annulées"], ["all", "Toutes"]
  ];

  let reservations = [], numbers = [], version = -1, limit = 500;
  let filter = "pending", search = "";
  let pollTimer = 0, toastTimer = 0;
  const busy = new Set();                         // refs with an action being sent
  const proofs = new Map();                       // ref → Promise<{url, type}>

  class ApiError extends Error { constructor(status, code) { super(code || String(status)); this.status = status; this.code = code; } }

  async function api(query, body) {
    const res = await fetch("api/admin" + (query ? "?" + new URLSearchParams(query) : ""), {
      method: body ? "POST" : "GET", cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Theatro-Pin": localStorage.getItem(PIN_KEY) || "" },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      const err = new ApiError(res.status, data && data.error);
      if (res.status === 401) showLogin(localStorage.getItem(PIN_KEY) ? "Code incorrect." : "");
      throw err;
    }
    return data;
  }

  const errorText = (e) => ({
    admin_pin_not_configured: "Aucun code administrateur n’est défini. Ajoutez THEATRO_ADMIN_PIN dans les variables Vercel, puis redéployez.",
    not_configured: "La base de données n’est pas connectée (voir README).",
    too_many: "Trop de codes incorrects. Réessayez dans 10 minutes.",
    bad_phone: "Numéro invalide : 8 chiffres au moins.",
    duplicate_phone: "Ce numéro est déjà enregistré.",
    bad_status: "Cette réservation a déjà été traitée."
  }[e.code] || (e.status ? "Le serveur a refusé l’action. Réessayez." : "Pas de connexion au serveur."));

  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
  }

  /* ------------------------------------------------------------ login */
  function showLogin(msg) {
    clearTimeout(pollTimer);
    $("app").hidden = $("topnav").hidden = true;
    $("login").hidden = false;
    $("loginError").textContent = msg || "";
    $("loginError").hidden = !msg;
    $("pin").focus();
  }
  $("login").addEventListener("submit", async (e) => {
    e.preventDefault();
    localStorage.setItem(PIN_KEY, $("pin").value.trim());
    try { await start(); $("pin").value = ""; }
    catch (err) { if (err.status !== 401) showLogin(errorText(err)); }
  });
  $("logoutBtn").addEventListener("click", () => { localStorage.removeItem(PIN_KEY); location.reload(); });

  /* ------------------------------------------------------------ data */
  async function start() {
    version = -1;
    await refresh();
    $("login").hidden = true;
    $("app").hidden = $("topnav").hidden = false;
    schedule();
  }
  function schedule() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      if (!document.hidden) {
        try { await refresh(); live(true); }
        catch (e) { if (e.status === 401) return; live(false); }
      }
      schedule();
    }, POLL_MS);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("app").hidden) refresh().catch(() => {}); });

  function live(ok) {
    $("live").textContent = ok ? "" : "Hors ligne, nouvel essai…";
  }

  async function refresh() {
    apply(await api(version >= 0 ? { action: "overview", since: version } : { action: "overview" }));
  }

  let numKey = "";
  function apply(d) {
    limit = d.dailyLimit;
    $("mailWarn").hidden = d.mailConfigured;
    if (d.reservations) { reservations = d.reservations; version = d.version; renderReservations(); }
    numbers = d.numbers;
    const k = JSON.stringify([d.day, numbers]);
    if (k !== numKey) { numKey = k; renderNumbers(d.day); }
  }

  /* ------------------------------------------------------------ tabs */
  function tab(name) {
    const res = name === "res";
    $("paneRes").hidden = !res;
    $("paneNum").hidden = res;
    $("tabRes").setAttribute("aria-selected", String(res));
    $("tabNum").setAttribute("aria-selected", String(!res));
  }
  $("tabRes").addEventListener("click", () => tab("res"));
  $("tabNum").addEventListener("click", () => tab("num"));

  /* ------------------------------------------------------------ A. reservations */
  function matches(r) {
    if (filter !== "all" && r.status !== filter) return false;
    if (!search) return true;
    return [r.ref, r.name, r.email, r.phone, r.numberPhone, ...r.seats.map(s => s.label)].join(" ").toLowerCase().includes(search);
  }

  function renderReservations() {
    const count = (s) => s === "all" ? reservations.length : reservations.filter(r => r.status === s).length;
    $("pendingBadge").textContent = count("pending");
    $("statusChips").innerHTML = FILTERS.map(([k, l]) => `<button type="button" class="filter-chip ${k === filter ? "active" : ""}" data-status="${k}" aria-pressed="${k === filter}">${l} <span class="count">${count(k)}</span></button>`).join("");

    const list = reservations.filter(matches);
    // oldest first when validating (first come, first served), newest first otherwise
    if (filter === "pending") list.sort((a, b) => (a.submittedAt || 0) - (b.submittedAt || 0));
    $("resList").innerHTML = list.length ? list.map(card).join("")
      : `<p class="empty">${search ? "Aucun résultat pour cette recherche." : filter === "pending" ? "Aucune réservation à valider." : "Aucune réservation ici."}</p>`;
    $("resList").querySelectorAll("[data-proof]").forEach(el => observe(el));
  }

  function card(r) {
    const wait = busy.has(r.ref) ? "disabled" : "";
    const ev = r.event || {};
    let actions = "";
    if (r.status === "pending") actions = `
      <button class="btn btn-ok" data-act="accept" ${wait}>Accepter / Valider</button>
      <button class="btn btn-danger" data-act="refuse" ${wait}>Refuser / Annuler</button>`;
    if (r.status === "confirmed") actions = `
      <button class="btn btn-ghost" data-act="resendEmail" ${wait}>Renvoyer l’e-mail</button>
      <button class="btn btn-danger" data-act="refuse" ${wait}>Annuler la réservation</button>`;
    const mail = r.status !== "confirmed" ? "" : !r.mail ? "" : r.mail.ok
      ? `<p class="mail-ok">E-mail de confirmation envoyé le ${dateText(r.mail.at)}</p>`
      : `<p class="note note-red">L’e-mail de confirmation n’est pas parti (${esc(r.mail.error === "mail_not_configured" ? "envoi non configuré" : r.mail.error)}).</p>`;

    return `<article class="res" data-ref="${esc(r.ref)}">
      <button class="proof" type="button" ${r.proof ? `data-proof="${esc(r.ref)}" aria-label="Ouvrir le bon de paiement de ${esc(r.name)}"` : "disabled"}>
        <span>${r.proof ? "Chargement du bon…" : "Pas de bon de paiement"}</span></button>
      <div class="res-body">
        <header><h3>${esc(r.name)}</h3><span class="tag tag-${esc(r.status)}">${esc(r.statusLabel)}</span><span class="res-ref">${esc(r.ref)}</span></header>
        <p class="res-contact"><a href="mailto:${encodeURIComponent(r.email)}">${esc(r.email)}</a>${r.phone ? ` · <a href="tel:${esc(r.phone)}">${esc(phoneText(r.phone))}</a>` : ""}</p>
        <dl class="facts">
          <div><dt>Montant</dt><dd class="big">${money(r.amount)}</dd></div>
          <div><dt>Numéro D17</dt><dd>${r.numberPhone ? `${esc(phoneText(r.numberPhone))}${r.numberHolder ? `<small>${esc(r.numberHolder)}</small>` : ""}` : "–"}</dd></div>
          <div><dt>Représentation</dt><dd>${esc(ev.title)}<small>${esc(ev.date)}</small></dd></div>
          <div><dt>${r.submittedAt ? "Bon envoyé le" : "Créée le"}</dt><dd>${dateText(r.submittedAt || r.createdAt)}</dd></div>
        </dl>
        <p class="seats"><span class="muted">${plural(r.seats.length, "place")} :</span> ${r.seats.map(s => `<span class="seat" title="${esc(s.section)}">${esc(s.label)} <small>${esc(s.section)}</small></span>`).join(" ")}</p>
        ${r.overLimit && r.status === "pending" ? `<p class="note note-gold">Le plafond de ce numéro était atteint ou il était indisponible au moment de l’envoi : vérifiez que le transfert est bien arrivé.</p>` : ""}
        ${r.status === "refused" && r.refuseReason ? `<p class="muted">Motif : ${esc(r.refuseReason)}</p>` : ""}
        ${r.resetAt ? `<p class="muted">Annulée par la remise à zéro du plan, le ${dateText(r.resetAt)}.</p>` : ""}
        ${mail}
        ${actions ? `<div class="res-actions">${actions}</div>` : ""}
      </div>
    </article>`;
  }

  $("statusChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-status]");
    if (b) { filter = b.dataset.status; renderReservations(); }
  });
  $("resSearch").addEventListener("input", (e) => { search = e.target.value.trim().toLowerCase(); renderReservations(); });

  $("resList").addEventListener("click", (e) => {
    const p = e.target.closest("[data-proof]");
    if (p) return openProof(p.dataset.proof);
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const r = reservations.find(x => x.ref === b.closest(".res").dataset.ref);
    if (b.dataset.act === "refuse") askRefuse(r);
    else act(r, { action: b.dataset.act });
  });

  async function act(r, body) {
    if (busy.has(r.ref)) return;
    busy.add(r.ref);
    renderReservations();
    try {
      const d = await api(null, { ...body, ref: r.ref });
      const i = reservations.findIndex(x => x.ref === r.ref);
      if (i >= 0) reservations[i] = d.reservation;
      const sent = d.mail && d.mail.ok;
      toast(body.action === "refuse" ? `${r.ref} refusée, places libérées`
        : body.action === "accept" ? (sent ? `${r.ref} confirmée, e-mail envoyé` : `${r.ref} confirmée, mais l’e-mail n’est pas parti`)
        : (sent ? `E-mail envoyé à ${r.email}` : "L’e-mail n’est pas parti"));
    } catch (e) { toast(errorText(e)); }
    busy.delete(r.ref);
    renderReservations();
    refresh().catch(() => {});
  }

  function askRefuse(r) {
    dialog(`<form method="dialog" id="refuseForm">
      <h2>${r.status === "confirmed" ? "Annuler" : "Refuser"} ${esc(r.ref)} ?</h2>
      <p>${plural(r.seats.length, "place")} de ${esc(r.name)} (${money(r.amount)}) ${r.seats.length > 1 ? "seront remises" : "sera remise"} en vente et le montant sera retiré du total du numéro D17.${r.status === "confirmed" ? " Le spectateur a déjà reçu sa confirmation : prévenez-le." : ""}</p>
      <label class="field">Motif (facultatif, visible par le spectateur)<input name="reason" type="text" maxlength="200" placeholder="ex. montant incorrect" /></label>
      <div class="dlg-actions"><button class="btn btn-ghost" value="no" type="submit">Retour</button><button class="btn btn-danger" value="yes" type="submit">${r.status === "confirmed" ? "Annuler la réservation" : "Refuser la réservation"}</button></div>
    </form>`);
    $("refuseForm").addEventListener("submit", (e) => {
      if (e.submitter && e.submitter.value === "yes") act(r, { action: "refuse", reason: e.target.elements.reason.value });
    });
  }

  /* ---------- every seat available again (one show or all of them) ---------- */
  $("resetSeatsBtn").addEventListener("click", async () => {
    const btn = $("resetSeatsBtn");
    btn.disabled = true;
    let events;
    try { events = (await api({ action: "usage" })).events; }
    catch (e) { toast(errorText(e)); return; }
    finally { btn.disabled = false; }

    dialog(`<form method="dialog" id="resetForm">
      <h2>Rendre toutes les places disponibles ?</h2>
      <label class="field">Représentation<select name="event">
        <option value="all">Toutes les représentations</option>
        ${events.map(e => `<option value="${esc(e.id)}">${esc([e.date, e.title].filter(Boolean).join(" — "))}</option>`).join("")}
      </select></label>
      <div id="resetInfo"></div>
      <div class="dlg-actions"><button class="btn btn-ghost" value="no" type="submit" autofocus>Retour</button><button class="btn btn-danger" value="yes" type="submit">Oui, tout rendre disponible</button></div>
    </form>`);
    const form = $("resetForm");
    const info = () => {
      const id = form.elements.event.value;
      const sum = (k) => events.filter(e => id === "all" || e.id === id).reduce((t, e) => t + e[k], 0);
      const rows = [[sum("confirmed"), "réservation confirmée", "réservations confirmées"], [sum("pending"), "réservation en attente de validation", "réservations en attente de validation"],
        [sum("hold"), "paiement en cours", "paiements en cours"], [sum("blocked"), "place bloquée par l’équipe", "places bloquées par l’équipe"]].filter(r => r[0]);
      const booked = sum("confirmed") + sum("pending") + sum("hold");
      $("resetInfo").innerHTML = (rows.length ? `<p>Seront libérées ou annulées :</p><ul>${rows.map(r => `<li><b>${r[0]}</b> ${r[0] > 1 ? r[2] : r[1]}</li>`).join("")}</ul>` : "<p>Toutes les places sont déjà disponibles.</p>")
        + (booked ? `<p class="note note-red">Cette action est définitive. Ces réservations passeront au statut « Annulée », même payées, et les spectateurs ne seront pas prévenus par e-mail.</p>` : "");
    };
    form.elements.event.addEventListener("change", info);
    info();
    form.addEventListener("submit", async (e) => {
      if (!e.submitter || e.submitter.value !== "yes") return;
      btn.disabled = true;
      try {
        const d = await api(null, { action: "resetSeats", event: form.elements.event.value });
        toast(`Toutes les places sont disponibles${d.cancelled ? ` · ${plural(d.cancelled, "réservation")} annulée${d.cancelled > 1 ? "s" : ""}` : ""}`);
      } catch (err) { toast(errorText(err)); }
      btn.disabled = false;
      refresh().catch(() => {});
    });
  });

  /* ---------- payment proofs: loaded when the card comes on screen ---------- */
  function loadProof(ref) {
    if (!proofs.has(ref)) {
      const p = api({ action: "proof", ref }).then(d => {
        const bytes = Uint8Array.from(atob(d.data), c => c.charCodeAt(0));
        const type = /^image\/(jpeg|png|webp|gif)$/.test(d.type) ? d.type : "application/pdf";
        return { type, url: URL.createObjectURL(new Blob([bytes], { type })) };
      });
      p.catch(() => proofs.delete(ref));
      proofs.set(ref, p);
    }
    return proofs.get(ref);
  }
  async function fillProof(el) {
    try {
      const p = await loadProof(el.dataset.proof);
      el.innerHTML = p.type === "application/pdf" ? "<span><b>PDF</b>Ouvrir le bon</span>" : `<img src="${p.url}" alt="Bon de paiement" />`;
    } catch (e) { el.innerHTML = `<span>${e.status === 404 ? "Bon introuvable" : "Toucher pour réessayer"}</span>`; }
  }
  const io = new IntersectionObserver((entries) => entries.forEach(en => {
    if (en.isIntersecting) { io.unobserve(en.target); fillProof(en.target); }
  }), { rootMargin: "300px" });
  const observe = (el) => io.observe(el);

  async function openProof(ref) {
    try {
      const p = await loadProof(ref);
      const r = reservations.find(x => x.ref === ref);
      dialog(`<h2>${esc(r.name)}, ${money(r.amount)}</h2><p>${esc(ref)} · D17 ${esc(phoneText(r.numberPhone))}</p>
        ${p.type === "application/pdf" ? `<iframe src="${p.url}" title="Bon de paiement"></iframe>` : `<img src="${p.url}" alt="Bon de paiement" />`}
        <div class="dlg-actions"><a class="btn btn-ghost" href="${p.url}" target="_blank" rel="noopener">Ouvrir dans un onglet</a><button class="btn btn-gold" type="button" data-close>Fermer</button></div>`, true);
    } catch (e) { toast(errorText(e)); }
  }

  function dialog(html, wide) {
    const d = $("dlg");
    d.className = "dlg" + (wide ? " dlg-wide" : "");
    d.innerHTML = html;
    if (!d.open) d.showModal();
  }
  $("dlg").addEventListener("click", (e) => { if (e.target === $("dlg") || e.target.closest("[data-close]")) $("dlg").close(); });

  /* ------------------------------------------------------------ B. D17 numbers */
  function renderNumbers(day) {
    const active = numbers.filter(n => !n.archived), old = numbers.filter(n => n.archived);
    $("dayLine").textContent = `Totaux du ${day.split("-").reverse().join("/")}, remis à zéro à minuit. Plafond : ${limit} DT par numéro.`;
    $("numList").innerHTML = (active.length ? active.map(n => {
      const pct = Math.min(100, n.usedToday / n.limit * 100);
      return `<article class="num" data-id="${esc(n.id)}">
        <div class="num-id"><b>${esc(phoneText(n.phone))}</b><small>${esc(n.holder)}</small></div>
        <span class="tag ${n.available ? "tag-confirmed" : "tag-refused"}">${esc(n.statusLabel)}</span>
        <div class="num-meter"><div class="meter" role="meter" aria-valuemin="0" aria-valuemax="${n.limit}" aria-valuenow="${n.usedToday}" aria-label="Montant utilisé aujourd’hui"><i class="${pct >= 100 ? "full" : ""}" style="width:${pct}%"></i></div>
          <span><b>${money(n.usedToday)}</b> utilisés</span><span><b>${money(n.remaining)}</b> restants</span></div>
        <div class="num-actions">
          <button class="btn btn-ghost" data-num="toggle">${n.enabled === false ? "Activer" : "Désactiver"}</button>
          <button class="btn btn-ghost" data-num="history">Historique</button>
          <button class="btn btn-ghost" data-num="edit">Modifier</button>
          <button class="btn btn-danger" data-num="delete">Supprimer</button>
        </div></article>`;
    }).join("") : `<p class="empty">Aucun numéro. Ajoutez-en un pour que les spectateurs puissent payer.</p>`)
      + (old.length ? `<h3 class="old-title">Numéros supprimés</h3>` + old.map(n => `<article class="num num-old" data-id="${esc(n.id)}"><div class="num-id"><b>${esc(phoneText(n.phone))}</b><small>${esc(n.holder)}</small></div><div class="num-actions"><button class="btn btn-ghost" data-num="history">Historique</button></div></article>`).join("") : "");
  }

  async function numberCall(body, done) {
    try { apply(await api(null, body)); toast(done); return true; }
    catch (e) { toast(errorText(e)); return false; }
  }

  $("numForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    if (await numberCall({ action: "addNumber", phone: f.phone.value, holder: f.holder.value }, "Numéro ajouté")) e.target.reset();
  });

  $("numList").addEventListener("click", (e) => {
    const b = e.target.closest("[data-num]");
    if (!b) return;
    const n = numbers.find(x => x.id === b.closest(".num").dataset.id);
    const phone = phoneText(n.phone);
    if (b.dataset.num === "toggle") {
      const enable = n.enabled === false;
      numberCall({ action: "setEnabled", id: n.id, enabled: enable }, enable ? `${phone} activé` : `${phone} désactivé jusqu’à ce que vous le réactiviez`);
    } else if (b.dataset.num === "history") history(n);
    else if (b.dataset.num === "edit") {
      dialog(`<form method="dialog" id="editForm"><h2>Modifier le numéro</h2>
        <label class="field">Numéro D17<input name="phone" type="tel" required value="${esc(n.phone)}" /></label>
        <label class="field">Titulaire<input name="holder" type="text" maxlength="60" value="${esc(n.holder)}" /></label>
        <div class="dlg-actions"><button class="btn btn-ghost" value="no" type="submit" formnovalidate>Retour</button><button class="btn btn-gold" value="yes" type="submit">Enregistrer</button></div></form>`);
      $("editForm").addEventListener("submit", (ev) => {
        const f = ev.target.elements;
        if (ev.submitter && ev.submitter.value === "yes") numberCall({ action: "updateNumber", id: n.id, phone: f.phone.value, holder: f.holder.value }, "Numéro modifié");
      });
    } else if (b.dataset.num === "delete") {
      dialog(`<form method="dialog" id="delForm"><h2>Supprimer le ${esc(phone)} ?</h2><p>Il ne sera plus proposé aux spectateurs. Son historique reste consultable.</p>
        <div class="dlg-actions"><button class="btn btn-ghost" value="no" type="submit">Retour</button><button class="btn btn-danger" value="yes" type="submit">Supprimer</button></div></form>`);
      $("delForm").addEventListener("submit", (ev) => { if (ev.submitter && ev.submitter.value === "yes") numberCall({ action: "deleteNumber", id: n.id }, `${phone} supprimé`); });
    }
  });

  async function history(n) {
    dialog(`<h2>Historique du ${esc(phoneText(n.phone))}</h2><p class="muted">Chargement…</p>`, true);
    try {
      const { transactions } = await api({ action: "history", numberId: n.id });
      const total = transactions.filter(t => t.counted).reduce((s, t) => s + t.amount, 0);
      dialog(`<h2>Historique du ${esc(phoneText(n.phone))}</h2>
        ${transactions.length ? `<p>${plural(transactions.length, "transaction")}, ${money(total)} comptés hors refus.</p>
        <div class="table-wrap"><table><thead><tr><th>Date</th><th>Référence</th><th>Spectateur</th><th>Places</th><th>Statut</th><th class="r">Montant</th></tr></thead><tbody>
        ${transactions.map(t => `<tr class="${t.counted ? "" : "off"}"><td>${dateText(t.submittedAt)}</td><td>${esc(t.ref)}</td><td>${esc(t.name)}<small>${esc(t.email)}</small></td><td>${esc(t.seats.join(", "))}</td><td><span class="tag tag-${esc(t.status)}">${esc(t.statusLabel)}</span></td><td class="r">${money(t.amount)}</td></tr>`).join("")}
        </tbody></table></div>` : `<p class="empty">Aucune transaction sur ce numéro.</p>`}
        <div class="dlg-actions"><button class="btn btn-gold" type="button" data-close>Fermer</button></div>`, true);
    } catch (e) { $("dlg").close(); toast(errorText(e)); }
  }

  /* ------------------------------------------------------------ boot */
  if (localStorage.getItem(PIN_KEY)) start().catch(e => { if (e.status !== 401) showLogin(errorText(e)); });
  else showLogin("");
})();
