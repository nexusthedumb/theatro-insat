/* =============================================================================
   THEATRO INSAT — paiement.html: D17 transfer, receipt upload, then the
   reservation's status (awaiting validation → confirmed / refused).
   The page is opened with #ref=TI-XXXXXX&t=<token> (or finds them in localStorage).
============================================================================= */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const BOOKING_KEY = "theatro_booking";
  const NUMBERS_MS = 4000, STATUS_MS = 10000;
  const MAX_BYTES = 2.5 * 1024 * 1024;           // same limit as the server
  const CONTACT = "theatro@insat.ucar.tn";

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => `${String(Math.round(n * 1000) / 1000).replace(".", ",")} DT`;
  // 20123456 → 20 123 456
  const phoneText = (p) => String(p).replace(/^(?:\+|00)?216(?=\d{8}$)/, "").replace(/^(\d{2})(\d{3})(\d{3})$/, "$1 $2 $3");

  let ref = "", token = "";
  let r = null;                  // the reservation
  let clockOffset = 0;           // server time - this device's time
  let numbers = null;
  let selected = null;           // {id, phone} chosen by the spectator
  let paidOnGone = false;        // "I already transferred" on a number that is no longer listed
  let proof = null;              // {name, type, data}
  let sending = false;
  let toastTimer = 0;

  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
  }

  async function api(query, body) {
    const res = await fetch("api/booking" + (query ? "?" + new URLSearchParams(query) : ""), body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  /* ------------------------------------------------------------ loading */
  function readLink() {
    const h = new URLSearchParams(location.hash.slice(1));
    ref = h.get("ref") || "";
    token = h.get("t") || "";
    if (!ref) {
      try { const b = JSON.parse(localStorage.getItem(BOOKING_KEY)); ref = b.ref; token = b.token; } catch (_) {}
    }
  }

  async function load() {
    if (!ref || !token) return message("Aucune réservation en cours", "Choisissez d’abord vos places sur le plan.", "Choisir mes places");
    let out;
    try { out = await api({ action: "get", ref, t: token }); }
    catch (_) { out = { ok: false, status: 0 }; }
    if (out.ok) return setReservation(out.data.reservation);
    if (out.status === 404) return message("Réservation introuvable", "Ce lien n’est pas valide. Vous pouvez faire une nouvelle réservation.", "Choisir mes places");
    if (!r) {
      message("Connexion impossible", "Nouvel essai automatique dans quelques secondes. Vos places restent gardées.");
      setTimeout(load, 4000);
    }
  }

  function setReservation(next) {
    const changed = !r || r.status !== next.status;
    r = next;
    clockOffset = r.serverNow - Date.now();
    if (changed) render();
  }

  function setStep(n) {
    document.querySelectorAll(".steps li").forEach(li => {
      const i = Number(li.dataset.step);
      li.className = i === n ? "on" : i < n ? "done" : "";
      if (i === n) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
    });
  }

  /* ------------------------------------------------------------ views */
  function message(title, text, action) {
    $("payView").hidden = true;
    $("view").hidden = false;
    $("view").innerHTML = `<section class="panel status"><h1>${esc(title)}</h1><p>${esc(text)}</p>
      ${action ? `<a class="btn btn-gold btn-big" href="index.html">${esc(action)}</a>` : ""}</section>`;
  }

  function recapHtml() {
    const ev = r.event || {};
    const when = ev.day ? [ev.day, ev.time].filter(Boolean).join(" à ") : ev.date;
    return `<dl class="recap">
        <div><dt>Référence</dt><dd class="ref">${esc(r.ref)}</dd></div>
        <div><dt>Spectacle</dt><dd>${esc(ev.title)}${when ? `<br>${esc(when)}` : ""}</dd></div>
        <div><dt>Lieu</dt><dd>${esc(r.venue.name)}</dd></div>
        <div><dt>Nom</dt><dd>${esc(r.name)}<br>${esc(r.email)}</dd></div>
      </dl>
      <ul class="summary-seats">${r.seats.map(s => `<li><span><b>${esc(s.label)}</b><small>Rangée ${esc(s.row)}, place ${esc(s.number)}, ${esc(s.section)}</small></span><span class="price">${money(s.price)}</span></li>`).join("")}</ul>
      <div class="summary-total"><span>Total</span><strong>${money(r.amount)}</strong></div>`;
  }

  const timeLeft = () => r.holdExpiresAt - (Date.now() + clockOffset);
  const canPay = () => r.status === "awaiting_payment" || r.status === "expired";

  function render() {
    if (canPay()) {
      setStep(2);
      $("view").hidden = true;
      $("payView").hidden = false;
      $("payAmount").textContent = money(r.amount);
      $("payRecap").innerHTML = recapHtml();
      tick();
      loadNumbers();
      return;
    }
    setStep(r.status === "confirmed" ? 4 : 3);
    const VIEWS = {
      pending: ["wait", "En attente de validation", `Nous avons bien reçu votre reçu D17. Vos places sont bloquées pendant que l’équipe vérifie le paiement. Dès la validation, une confirmation est envoyée à ${r.email}.`],
      confirmed: ["good", "Réservation confirmée", `Votre paiement est validé. La confirmation est envoyée à ${r.email} ; pensez à vérifier les courriers indésirables. Gardez votre référence pour l’entrée.`],
      refused: ["bad", "Réservation refusée", `${r.refuseReason ? `Motif : ${r.refuseReason}. ` : ""}Vos places ont été libérées. Pour toute question sur votre paiement, écrivez à ${CONTACT} avec votre référence.`],
      cancelled: ["bad", "Réservation annulée", r.reset ? `L’équipe a remis à zéro le plan de salle et vos places ont été libérées. Si vous avez déjà payé, écrivez à ${CONTACT} avec votre référence.` : "Vos places ont été libérées."]
    };
    const [cls, title, text] = VIEWS[r.status] || VIEWS.cancelled;
    $("payView").hidden = true;
    $("view").hidden = false;
    $("view").innerHTML = `<section class="panel status ${cls}">
      <p class="status-ref">${esc(r.ref)}</p><h1>${esc(title)}</h1><p>${esc(text)}</p>${recapHtml()}
      <a class="btn btn-ghost" href="index.html">${r.status === "pending" || r.status === "confirmed" ? "Faire une autre réservation" : "Choisir d’autres places"}</a>
    </section>`;
    window.scrollTo(0, 0);
  }

  /* ------------------------------------------------------------ countdown */
  function tick() {
    if (!r || !canPay()) return;
    const left = timeLeft();
    const late = r.status === "expired" || left <= 0;
    $("holdBox").classList.toggle("late", late || left < 180000);
    $("holdTime").textContent = late ? "délai dépassé" : `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, "0")}`;
    const alert = $("payAlert");
    alert.hidden = !late;
    if (late) {
      alert.className = "note note-red";
      alert.textContent = "Le délai de 20 minutes est dépassé : ne faites pas de nouveau transfert. Si vous avez déjà payé, envoyez votre reçu maintenant : vos places seront gardées si elles sont encore libres. Sinon, choisissez à nouveau vos places.";
    }
  }

  /* ------------------------------------------------------------ D17 numbers */
  let numbersKey = "";
  async function loadNumbers() {
    if (!r || !canPay() || sending) return;
    try {
      const out = await api({ action: "numbers", amount: r.amount });
      if (!out.ok) return;
      numbers = out.data.numbers;
      renderNumbers();
    } catch (_) { /* next poll */ }
  }

  function renderNumbers() {
    const listed = selected && numbers.some(n => n.id === selected.id);
    if (listed) paidOnGone = false;
    const key = JSON.stringify([numbers, selected && selected.id, listed, paidOnGone]);
    if (key !== numbersKey) {
      numbersKey = key;
      const focused = document.activeElement && document.activeElement.name === "d17";
      $("numberList").innerHTML = numbers.length ? numbers.map(n => `
        <label class="number">
          <input type="radio" name="d17" value="${esc(n.id)}" ${selected && selected.id === n.id ? "checked" : ""} />
          <span class="number-main"><b>${esc(phoneText(n.phone))}</b>${n.holder ? `<small>${esc(n.holder)}</small>` : ""}</span>
          <button class="btn btn-ghost" type="button" data-copy="${esc(n.phone)}">Copier</button>
        </label>`).join("")
        : `<p class="note note-gold">Aucun numéro ne peut recevoir ${money(r.amount)} pour le moment. N’effectuez pas de transfert : la liste se met à jour toute seule, et les plafonds repartent à zéro à minuit.</p>`;
      if (focused) { const c = $("numberList").querySelector("input:checked"); if (c) c.focus(); }

      const gone = $("goneBox");
      gone.hidden = !(selected && !listed);
      if (!gone.hidden) {
        gone.innerHTML = paidOnGone
          ? `<span>Transfert déclaré sur le <strong>${esc(phoneText(selected.phone))}</strong>.</span>`
          : `<span>Le <strong>${esc(phoneText(selected.phone))}</strong> n’est plus disponible. Choisissez un autre numéro, sauf si votre transfert est déjà fait.</span>
             <button class="btn btn-ghost" type="button" id="goneBtn">J’ai déjà payé sur ce numéro</button>`;
        const b = $("goneBtn");
        if (b) b.addEventListener("click", () => { paidOnGone = true; renderNumbers(); });
      }
    }
    updateSend();
  }

  $("numberList").addEventListener("change", (e) => {
    const n = numbers.find(x => x.id === e.target.value);
    if (n) { selected = { id: n.id, phone: n.phone }; paidOnGone = false; renderNumbers(); }
  });
  $("numberList").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-copy]");
    if (!b) return;
    e.preventDefault();
    try { await navigator.clipboard.writeText(b.dataset.copy); toast("Numéro copié"); }
    catch (_) { toast("Copie impossible : notez le numéro"); }
  });

  /* ------------------------------------------------------------ receipt */
  const readUrl = (blob) => new Promise((ok, ko) => { const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = ko; f.readAsDataURL(blob); });

  // Phone photos are several MB: shrink them so the upload is quick and always accepted
  async function shrink(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const k = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * k));
      c.height = Math.max(1, Math.round(img.naturalHeight * k));
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      return await new Promise(ok => c.toBlob(ok, "image/jpeg", 0.82));
    } finally { URL.revokeObjectURL(url); }
  }

  async function takeFile(file) {
    if (!file) return;
    payError("");
    proof = null;
    $("proofPreview").hidden = true;
    let error = "";
    try {
      const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
      if (isPdf) {
        if (file.size > MAX_BYTES) error = "Ce PDF dépasse 2,5 Mo. Envoyez plutôt une capture d’écran du reçu.";
        else proof = { name: file.name, type: "application/pdf", data: (await readUrl(file)).split(",")[1] };
      } else {
        const blob = await shrink(file);
        const url = await readUrl(blob);
        proof = { name: file.name, type: "image/jpeg", data: url.split(",")[1] };
        $("proofPreview").src = url;
        $("proofPreview").hidden = false;
      }
    } catch (_) { error = "Ce fichier ne peut pas être lu. Envoyez une capture d’écran (JPG, PNG) ou un PDF."; }
    if (error) payError(error);
    $("dropText").innerHTML = proof ? `<b>${esc(file.name)}</b><small>Toucher pour changer de fichier</small>`
      : "<b>Choisir un fichier</b><small>Image ou PDF (2,5 Mo max pour un PDF)</small>";
    $("drop").classList.toggle("filled", !!proof);
    updateSend();
  }
  $("proofInput").addEventListener("change", (e) => { takeFile(e.target.files[0]); e.target.value = ""; });
  const drop = $("drop");
  ["dragover", "dragleave", "drop"].forEach(t => drop.addEventListener(t, (e) => {
    e.preventDefault();
    drop.classList.toggle("over", t === "dragover");
    if (t === "drop") takeFile(e.dataTransfer.files[0]);
  }));

  function payError(msg) { $("payError").textContent = msg; $("payError").hidden = !msg; }

  function numberReady() { return selected && (paidOnGone || (numbers || []).some(n => n.id === selected.id)); }
  function updateSend() {
    const b = $("sendBtn");
    b.disabled = sending || !proof || !numberReady();
    b.textContent = sending ? "Envoi du reçu…" : !numberReady() ? "Sélectionnez le numéro utilisé" : !proof ? "Ajoutez votre reçu" : "Envoyer le reçu";
  }

  $("sendBtn").addEventListener("click", async () => {
    if (sending || !proof || !numberReady()) return;
    sending = true;
    payError("");
    updateSend();
    let msg = "";
    try {
      const out = await api(null, { action: "submit", ref, t: token, numberId: selected.id, proof });
      if (out.data.reservation) {                    // sent, or already sent from another tab
        sending = false;
        sessionStorage.removeItem("theatro_draft");
        setReservation(out.data.reservation);
        return;
      }
      msg = {
        seats_lost: `Le délai était dépassé et vos places ont été prises entre-temps. Si vous avez payé, écrivez à ${CONTACT} avec votre référence ${ref} et votre reçu.`,
        bad_proof: "Ce fichier n’est pas accepté. Envoyez une image ou un PDF.",
        bad_proof_size: "Ce fichier est trop petit ou trop lourd. Envoyez une capture d’écran du reçu.",
        bad_number: "Ce numéro n’existe plus. Sélectionnez à nouveau le numéro utilisé.",
        too_many: "Trop d’envois en peu de temps. Réessayez dans quelques minutes."
      }[out.data.error] || "Le reçu n’a pas pu être envoyé. Réessayez.";
    } catch (_) { msg = "Pas de connexion. Votre reçu n’est pas parti : réessayez."; }
    sending = false;
    payError(msg);
    updateSend();
  });

  $("cancelBtn").addEventListener("click", async () => {
    if (!window.confirm("Libérer ces places et revenir au plan ?\nSi vous avez déjà fait le transfert, n’annulez pas : envoyez votre reçu.")) return;
    try {
      const out = await api(null, { action: "cancel", ref, t: token });
      if (out.ok) { location.href = "index.html"; return; }
      load();
    } catch (_) { toast("Pas de connexion, réessayez"); }
  });

  /* ------------------------------------------------------------ boot */
  readLink();
  load();
  setInterval(tick, 1000);
  setInterval(() => { if (!document.hidden) loadNumbers(); }, NUMBERS_MS);
  setInterval(() => { if (!document.hidden && !sending && r && ["awaiting_payment", "pending"].includes(r.status)) load(); }, STATUS_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && r) { load(); loadNumbers(); } });
})();
