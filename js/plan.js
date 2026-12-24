    /* =========================================================================
       THEATRO INSAT — seat plan engine, used by two pages:
         index.html    (body data-page="public")  spectators choose seats, see js/booking.js
         gestion.html  (body data-page="staff")   the staff blocks / frees seats
       The hall, prices and shows are in js/venue.js (shared with the server).
    ========================================================================= */
    const {
      DEFAULT_EVENTS, ROW_CONFIGS, SEAT_PITCH, SEAT_SCALE, BLOCK_WIDTH, BLOCKS,
      rowY, ALL_SEATS, SEAT_META, VENUE, CENTER_X_2D, seatLabel
    } = window.TheatroVenue;
    const IS_PUBLIC = document.body.dataset.page === "public";

    // some buttons exist on only one of the two pages
    const on = (id, type, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(type, fn); };
    const setDisabled = (id, v) => { const el = document.getElementById(id); if (el) el.disabled = v; };

    const TOTAL_SEATS = ALL_SEATS.length;
    document.querySelectorAll(".js-total-seats").forEach(el => { el.textContent = TOTAL_SEATS; });

    function starString(v) {
      // whole stars only (the exact value, e.g. 4,5/5, is written next to them)
      const full = Math.floor(v);
      return "★".repeat(full) + "☆".repeat(5 - full);
    }
    function fmtRating(v) { return String(v).replace(".", ",") + "/5"; }
    function priceText(seat) { return `${seat.price} DT`; }
    function accessText(seat) {
      if (seat.steps === 0) return "Accès de plain-pied (sans marche)";
      return `${seat.steps} marche${seat.steps > 1 ? "s" : ""} depuis le bas de la salle`;
    }

    // Quick filters (one active at a time)
    const FILTERS = {
      best:   s => s.view >= 4.5,
      free:  s => (workingStatuses[s.id] || "available") === "available"
    };
    let activeFilter = null;
    let povSeatId = null;   // seat currently shown in the 3D panel

    // Seat numbers under each block (drawn once)
    (function buildVenueLayer() {
      const ns = "http://www.w3.org/2000/svg";
      const layer = document.getElementById("venueLayer");
      const el = (tag, attrs, text) => {
        const n = document.createElementNS(ns, tag);
        for (const k in attrs) n.setAttribute(k, attrs[k]);
        if (text !== undefined) n.textContent = text;
        layer.appendChild(n);
        return n;
      };
      const backY = rowY("A");

      // Row A seat numbers under the plan (restart at 1 in each block)
      ALL_SEATS.filter(seat => seat.row === "A").forEach(seat => {
        el("text", { x: seat.x, y: backY + 30, "text-anchor": "middle",
          fill: "rgba(255,255,255,0.45)", "font-size": "10", "font-weight": "700" }, String(seat.number));
      });

    })();

    /* -------------------------------------------------------------------------
       6. STATE MANAGEMENT (ALL SEATS INITIALIZE AS AVAILABLE)
    ------------------------------------------------------------------------- */
    const STORAGE_KEY = "theatro_insat_v6_plan_sequence";

    function makeAllAvailableState() {
      const state = {};
      for (const seat of ALL_SEATS) state[seat.id] = "available";
      return state;
    }

    let appData = loadFromStorage();
    let currentEventId = appData.activeEventId || DEFAULT_EVENTS[0].id;
    let savedStatuses = { ...appData.layouts[currentEventId] };
    let workingStatuses = { ...savedStatuses };
    let undoStack = [];   // each entry: array of changes {id, from, to} made on THIS PC
    let redoStack = [];
    let searchQuery = "";
    let selectedSeatId = null;

    function loadFromStorage() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.events && parsed.layouts) {
            // the built-in shows always come first, with their current dates
            parsed.events = [...DEFAULT_EVENTS, ...parsed.events.filter(e => !DEFAULT_EVENTS.some(d => d.id === e.id))];
            for (const ev of DEFAULT_EVENTS) if (!parsed.layouts[ev.id]) parsed.layouts[ev.id] = makeAllAvailableState();
            return parsed;
          }
        }
      } catch (e) {
        console.warn("Storage fallback:", e);
      }
      const layouts = {};
      for (const ev of DEFAULT_EVENTS) layouts[ev.id] = makeAllAvailableState();
      return { activeEventId: DEFAULT_EVENTS[0].id, events: [...DEFAULT_EVENTS], layouts };
    }

    function persistToStorage() {
      appData.activeEventId = currentEventId;
      appData.layouts[currentEventId] = { ...savedStatuses };
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(appData));
      } catch (e) {
        showToast("Attention : espace de stockage plein");
      }
    }

    /* -------------------------------------------------------------------------
       6b. SHARED SYNC BETWEEN PCs (Vercel /api/state + Upstash Redis)
           - Every change is sent at once as {id, from, to}. The server applies it
             only if the seat is still "from", so two PCs can never reserve the
             same seat: the second one gets a conflict and its screen is corrected.
           - Each PC polls the server to see the other PCs' changes.
           - Without the server (file opened locally), it falls back to this PC only.
    ------------------------------------------------------------------------- */
    const API_URL = "api/state";
    const PIN_KEY = "theatro_insat_pin";
    const POLL_MS = IS_PUBLIC ? 4000 : 1500;   // an unchanged poll costs 1 Redis command (MGET)
    const POLL_HIDDEN_MS = IS_PUBLIC ? 60000 : 15000;

    let syncMode = "connecting";     // "connecting" | "shared" | "local"
    let syncState = "ok";            // "ok" | "pending" | "offline" | "pin"
    let serverStatuses = null;       // last state confirmed by the server
    let serverVersion = -1;
    let eventsVersion = -1;
    let pendingQueue = [];           // [{event, changes, force}] waiting to be sent
    let inFlight = false;
    let pollTimer = null;
    let retryTimer = null;
    let pinPromptedAt = 0;

    function statusesFromServer(map) {
      const st = {};
      for (const seat of ALL_SEATS) {
        const v = map && map[seat.id];
        st[seat.id] = v === "unavailable" || v === "reserved" ? v : "available";
      }
      return st;
    }

    function diffStatuses(prev, next) {
      const changes = [];
      for (const seat of ALL_SEATS) {
        const from = prev[seat.id] || "available";
        const to = next[seat.id] || "available";
        if (from !== to) changes.push({ id: seat.id, from, to });
      }
      return changes;
    }

    class ApiError extends Error {
      constructor(status, code) { super(code || String(status)); this.status = status; this.code = code; }
    }

    async function api(method, query, body) {
      const headers = { "Content-Type": "application/json" };
      const pin = localStorage.getItem(PIN_KEY);
      if (pin) headers["X-Theatro-Pin"] = pin;
      const url = API_URL + (query ? "?" + new URLSearchParams(query).toString() : "");
      const res = await fetch(url, { method, headers, cache: "no-store", body: body ? JSON.stringify(body) : undefined });
      let data = null;
      try { data = await res.json(); } catch (_) {}
      if (!IS_PUBLIC && res.status === 401 && Date.now() - pinPromptedAt > 20000) {
        pinPromptedAt = Date.now();
        const hadPin = !!pin;
        if (hadPin) localStorage.removeItem(PIN_KEY);   // the saved code was refused
        const code = window.prompt(hadPin
          ? "Code d’accès incorrect. Code d’accès THEATRO INSAT :"
          : "Code d’accès THEATRO INSAT :");
        if (code && code.trim()) {
          localStorage.setItem(PIN_KEY, code.trim());
          return api(method, query, body);
        }
      }
      if (!res.ok || !data) throw new ApiError(res.status, data && data.error);
      return data;
    }

    function updateSyncBadge() {
      const badge = document.getElementById("saveBadge");
      if (window.Booking) window.Booking.onPlanChanged();
      badge.classList.remove("unsaved", "offline", "local");
      badge.style.cursor = "";
      if (syncMode === "local") {
        badge.textContent = IS_PUBLIC ? "● Réservation indisponible" : "● Mode local (ce PC uniquement)";
        badge.classList.add("local");
      } else if (syncState === "pin") {
        badge.textContent = "● Code d’accès requis → cliquer ici";
        badge.classList.add("offline");
        badge.style.cursor = "pointer";
      } else if (syncMode === "connecting" && syncState === "offline") {
        badge.textContent = "● Hors ligne — nouvel essai…";
        badge.classList.add("offline");
      } else if (syncMode === "connecting") {
        badge.textContent = "● Connexion…";
        badge.classList.add("unsaved");
      } else if (syncState === "offline") {
        badge.textContent = "● Hors ligne — nouvel essai…";
        badge.classList.add("offline");
      } else if (syncState === "pending" || pendingQueue.length) {
        badge.textContent = "● Envoi…";
        badge.classList.add("unsaved");
      } else {
        badge.textContent = IS_PUBLIC ? "● Places en temps réel" : "● Partagé — à jour";
      }
    }

    // Shows the server state plus this PC's changes that are not confirmed yet.
    function rebaseOnServer() {
      if (!serverStatuses) return;
      const next = { ...serverStatuses };
      for (const batch of pendingQueue) {
        if (batch.event !== currentEventId) continue;
        for (const c of batch.changes) next[c.id] = c.to;
      }
      if (paintTargetStatus) paintedThisStroke.forEach(id => { next[id] = paintTargetStatus; });
      if (snapshotBeforeStroke) {
        // a drag is in progress: compare against the new base so its diff stays correct
        for (const seat of ALL_SEATS) {
          if (!paintedThisStroke.has(seat.id)) snapshotBeforeStroke[seat.id] = next[seat.id];
        }
      }
      for (const seat of ALL_SEATS) {
        if (workingStatuses[seat.id] !== next[seat.id]) {
          workingStatuses[seat.id] = next[seat.id];
          updateSingleSeatVisual(seat.id);
        }
      }
      savedStatuses = { ...serverStatuses };
      updateMetrics();
    }

    function flashSeats(ids) {
      ids.forEach(id => {
        const node = seatsLayer.querySelector(`[data-seat-id="${id}"]`);
        if (!node) return;
        node.classList.remove("shake");
        void node.getBBox();
        node.classList.add("shake");
        setTimeout(() => node.classList.remove("shake"), 900);
      });
    }

    function pushChanges(changes, force = false) {
      if (!changes || !changes.length) return;
      if (syncMode === "local") {
        savedStatuses = { ...workingStatuses };
        persistToStorage();
        updateMetrics();
        return;
      }
      pendingQueue.push({ event: currentEventId, changes, force });
      updateSyncBadge();
      flushQueue();
    }

    async function flushQueue() {
      if (syncMode !== "shared" || inFlight || !pendingQueue.length) return;
      inFlight = true;
      syncState = "pending";
      updateSyncBadge();
      const batch = pendingQueue[0];
      try {
        const res = await api("POST", null, { action: "apply", event: batch.event, force: batch.force, changes: batch.changes });
        pendingQueue.shift();
        syncState = "ok";

        // Changes refused by the server: drop them from this PC's undo history
        if (res.conflicts.length) {
          const refused = new Set(res.conflicts);
          const lostReservations = batch.changes.filter(c => refused.has(c.id) && c.to === "unavailable").map(c => c.id);
          for (let i = batch.changes.length - 1; i >= 0; i--) {
            if (refused.has(batch.changes[i].id)) batch.changes.splice(i, 1);
          }
          if (lostReservations.length && batch.event === currentEventId) {
            const list = lostReservations.slice(0, 6).join(", ") + (lostReservations.length > 6 ? "…" : "");
            showToast(lostReservations.length > 1
              ? `⚠ ${list} : déjà réservées sur un autre poste`
              : `⚠ La place ${list} est déjà réservée sur un autre poste`);
            setTimeout(() => flashSeats(lostReservations), 50);
          }
        }

        if (batch.event === currentEventId) {
          serverStatuses = statusesFromServer(res.seats);
          serverVersion = res.version;
          rebaseOnServer();
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          syncState = "pin";
          inFlight = false;
          updateSyncBadge();
          return;
        }
        const noPin = err instanceof ApiError && err.code === "admin_pin_not_configured";
        if (noPin || (err instanceof ApiError && err.status >= 400 && err.status < 500)) {
          pendingQueue.shift();                     // invalid request: drop it, resync below
          syncState = "ok";
          showToast(noPin ? "Code administrateur non configuré sur le serveur (THEATRO_ADMIN_PIN)"
                  : err.status === 429 ? "Trop de codes incorrects : réessayez dans 10 minutes"
                  : "Modification refusée par le serveur");
          refreshFromServer(true);
        } else {
          syncState = "offline";
          clearTimeout(retryTimer);
          retryTimer = setTimeout(() => { inFlight = false; flushQueue(); }, 3000);
          updateSyncBadge();
          return;                                  // keep inFlight until the retry
        }
      } finally {
        if (syncState !== "offline" && syncState !== "pin") inFlight = false;
      }
      updateSyncBadge();
      if (pendingQueue.length) flushQueue();
    }

    function mergeEvents(serverEvents) {
      const list = [...DEFAULT_EVENTS];
      for (const ev of serverEvents || []) {
        if (!list.some(e => e.id === ev.id)) list.push({ id: ev.id, title: ev.title, date: ev.date });
      }
      appData.events = list;
      if (!list.some(e => e.id === currentEventId)) currentEventId = list[0].id;
      renderEventOptions();
    }

    async function refreshFromServer(full = false) {
      if (syncMode !== "shared") return;
      if (!full && (inFlight || pendingQueue.length || isPointerDown)) return;
      try {
        const q = { event: currentEventId };
        if (!full && serverVersion >= 0) q.since = serverVersion;
        if (!full && eventsVersion >= 0) q.eventsSince = eventsVersion;
        const askedFor = currentEventId;
        const res = await api("GET", q);
        if (askedFor !== currentEventId) return;
        if (res.events) {
          eventsVersion = res.eventsVersion;
          mergeEvents(res.events);
        }
        if (res.seats) {
          serverStatuses = statusesFromServer(res.seats);
          serverVersion = res.version;
          if (!inFlight) rebaseOnServer();
        }
        if (syncState === "offline" && !pendingQueue.length) syncState = "ok";
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) syncState = "pin";
        else if (!pendingQueue.length) syncState = "offline";
      }
      updateSyncBadge();
    }

    function schedulePoll() {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(async () => {
        await refreshFromServer(false);
        schedulePoll();
      }, document.hidden ? POLL_HIDDEN_MS : POLL_MS);
    }

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && syncMode === "shared") { refreshFromServer(false); schedulePoll(); }
    });
    // switching back to this window (another PC may have changed seats meanwhile)
    window.addEventListener("focus", () => {
      if (syncMode === "shared") { refreshFromServer(false); schedulePoll(); }
    });

    async function connectToServer() {
      try {
        const askedFor = currentEventId;
        const res = await api("GET", { event: askedFor });
        syncMode = "shared";
        syncState = "ok";
        eventsVersion = res.eventsVersion;
        mergeEvents(res.events);
        // the show saved on this PC may not exist on the server: load the one now selected
        const seatsRes = currentEventId === askedFor ? res : await api("GET", { event: currentEventId });
        serverStatuses = statusesFromServer(seatsRes.seats);
        serverVersion = seatsRes.version;
        undoStack = [];
        redoStack = [];
        workingStatuses = { ...serverStatuses };
        // changes made while connecting are sent now
        pendingQueue = pendingQueue.filter(b => b.event === currentEventId);
        rebaseOnServer();
        renderAmphitheater();
        updateSyncBadge();
        flushQueue();
        schedulePoll();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          syncState = "pin";
          updateSyncBadge();
          return;
        }
        const noServer = err instanceof ApiError && (err.status === 404 || err.code === "not_configured");
        if (!noServer) {
          // server exists but is unreachable right now: stay in shared mode and retry
          syncState = "offline";
          updateSyncBadge();
          clearTimeout(retryTimer);
          retryTimer = setTimeout(connectToServer, 3000);
          return;
        }
        syncMode = "local";
        pendingQueue = [];
        savedStatuses = { ...workingStatuses };
        persistToStorage();
        updateSyncBadge();
        updateMetrics();
        if (err.code === "not_configured" && !IS_PUBLIC) {
          showToast("Base de données non connectée : mode local (ce PC uniquement)");
        }
      }
    }

    /* -------------------------------------------------------------------------
       7. RENDER SVG MAP & INTERACTIVE SEATS
    ------------------------------------------------------------------------- */
    const seatsLayer = document.getElementById("seatsLayer");
    const SVG_NS = "http://www.w3.org/2000/svg";
    const STATUS_FR = { available: "disponible", unavailable: "indisponible" };
    const ROW_ORDER = ROW_CONFIGS.map(c => c.row);

    // Seats by row, left → right (for keyboard navigation)
    const SEATS_BY_ROW = {};
    for (const seat of ALL_SEATS) (SEATS_BY_ROW[seat.row] ||= []).push(seat);
    for (const r in SEATS_BY_ROW) SEATS_BY_ROW[r].sort((a, b) => a.x - b.x);

    let focusSeatId = SEATS_BY_ROW["A"][0].id;   // roving tabindex target

    function isSearchMatch(seat, queryUpper) {
      return queryUpper.length > 0 && (
        seatLabel(seat).startsWith(queryUpper) ||
        (queryUpper.length === 1 && seat.row === queryUpper)
      );
    }

    function seatClass(seat, queryUpper) {
      const status = workingStatuses[seat.id] || "available";
      const filterClass = activeFilter ? (FILTERS[activeFilter](seat) ? " filter-hit" : " filter-out") : "";
      return `seat-node ${status === "reserved" ? "unavailable reserved" : status}` +
        (window.Booking && window.Booking.has(seat.id) ? " chosen" : "") +
        (isSearchMatch(seat, queryUpper) ? " highlighted" : "") +
        (seat.id === povSeatId ? " selected" : "") +
        filterClass;
    }

    function seatAria(seat) {
      const status = workingStatuses[seat.id] || "available";
      const state = window.Booking && window.Booking.has(seat.id) ? "dans votre sélection"
                  : status !== "available" ? "indisponible" : "disponible";
      return `Place ${seatLabel(seat)}, ${seat.section}, ${state}`;
    }

    function renderAmphitheater() {
      const frag = document.createDocumentFragment();

      // Row Badges (A–O)
      ROW_CONFIGS.forEach(cfg => {
        [cfg.leftLabel, cfg.rightLabel].forEach(pos => {
          const g = document.createElementNS(SVG_NS, "g");
          g.setAttribute("class", "row-badge");
          g.setAttribute("transform", `translate(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)})`);
          g.addEventListener("click", (e) => {
            e.stopPropagation();
            if (interactionMode !== "paint") {
              if (!IS_PUBLIC) showToast("Passez en mode « ✎ Gestion » pour bloquer / libérer une rangée entière");
              return;
            }
            toggleRow(cfg.row);
          });

          const circle = document.createElementNS(SVG_NS, "circle");
          circle.setAttribute("r", "12");
          circle.setAttribute("fill", "rgba(255, 181, 90, 0.12)");
          circle.setAttribute("stroke", "rgba(255, 181, 90, 0.5)");
          circle.setAttribute("stroke-width", "1");

          const label = document.createElementNS(SVG_NS, "text");
          label.setAttribute("text-anchor", "middle");
          label.setAttribute("dominant-baseline", "central");
          label.setAttribute("fill", "#ffe2a8");
          label.setAttribute("font-size", "11.5");
          label.setAttribute("font-weight", "800");
          label.textContent = cfg.row;

          g.appendChild(circle);
          g.appendChild(label);
          frag.appendChild(g);
        });
      });

      // Individual Seats
      const queryUpper = searchQuery.trim().toUpperCase();
      if (!SEAT_META[focusSeatId]) focusSeatId = ALL_SEATS[0].id;

      for (const seat of ALL_SEATS) {
        const g = document.createElementNS(SVG_NS, "g");
        g.setAttribute("class", seatClass(seat, queryUpper));
        g.setAttribute("data-seat-id", seat.id);
        g.setAttribute("transform", `translate(${seat.x.toFixed(1)}, ${seat.y.toFixed(1)}) scale(${SEAT_SCALE})`);
        g.setAttribute("role", "button");
        g.setAttribute("tabindex", seat.id === focusSeatId ? "0" : "-1");
        g.setAttribute("aria-label", seatAria(seat));

        const shapes = [
          ["rect", { class: "seat-arm", x: -8.5, y: -5, width: 2.4, height: 10.5, rx: 1.2 }],
          ["rect", { class: "seat-arm", x: 6.1, y: -5, width: 2.4, height: 10.5, rx: 1.2 }],
          ["rect", { class: "seat-cushion", x: -6.5, y: -6, width: 13, height: 10.5, rx: 3 }],
          ["rect", { class: "seat-back", x: -7, y: 3.5, width: 14, height: 4.2, rx: 2 }]
        ];
        for (const [tag, attrs] of shapes) {
          const n = document.createElementNS(SVG_NS, tag);
          for (const k in attrs) n.setAttribute(k, attrs[k]);
          g.appendChild(n);
        }

        const num = document.createElementNS(SVG_NS, "text");
        num.setAttribute("class", "seat-num");
        num.setAttribute("x", "0");
        num.setAttribute("y", "-0.6");
        num.textContent = seat.number;
        g.appendChild(num);

        g.addEventListener("mouseenter", () => { if (!isPointerDown) showSeatTooltip(seat.id); });
        g.addEventListener("mouseleave", () => { if (document.activeElement !== g) hideSeatTooltip(seat.id); });
        g.addEventListener("focus", () => { focusSeatId = seat.id; showSeatTooltip(seat.id); });
        g.addEventListener("blur", () => hideSeatTooltip(seat.id));

        frag.appendChild(g);
      }

      seatsLayer.innerHTML = "";
      seatsLayer.appendChild(frag);
      updateMetrics();
      if (window.POV) window.POV.refreshAll();
    }

    function updateSingleSeatVisual(seatId) {
      const node = seatsLayer.querySelector(`[data-seat-id="${seatId}"]`);
      if (!node) return;
      const seat = SEAT_META[seatId];
      node.setAttribute("class", seatClass(seat, searchQuery.trim().toUpperCase()));
      node.setAttribute("aria-label", seatAria(seat));
      if (tooltipSeatId === seatId) showSeatTooltip(seatId, tooltipAutoHide);
      if (window.POV) window.POV.refreshSeat(seatId);
    }

    // Re-apply classes on every seat without rebuilding the map (filters, selection)
    function restyleAllSeats() {
      const q = searchQuery.trim().toUpperCase();
      seatsLayer.querySelectorAll(".seat-node").forEach(node => {
        node.setAttribute("class", seatClass(SEAT_META[node.getAttribute("data-seat-id")], q));
      });
    }

    /* ---------- Filters ---------- */
    const filterChips = document.querySelectorAll(".filter-chip");
    function updateFilterCounts() {
      for (const key in FILTERS) {
        const el = document.querySelector(`[data-count="${key}"]`);
        if (el) el.textContent = ALL_SEATS.filter(FILTERS[key]).length;
      }
    }
    filterChips.forEach(chip => chip.addEventListener("click", () => {
      const key = chip.dataset.filter;
      activeFilter = activeFilter === key ? null : key;
      filterChips.forEach(c => {
        const on = c.dataset.filter === activeFilter;
        c.classList.toggle("active", on);
        c.setAttribute("aria-pressed", on ? "true" : "false");
      });
      restyleAllSeats();
      if (activeFilter) showToast(`${chip.textContent.replace(/\d+\s*$/, "").trim()} : ${ALL_SEATS.filter(FILTERS[activeFilter]).length} places`);
    }));

    /* ---------- 3D point-of-view hooks (pov3d.js) ---------- */
    function setPovSelection(seatId) {
      const prev = povSeatId;
      povSeatId = seatId;
      [prev, seatId].forEach(id => { if (id) updateSingleSeatVisual(id); });
    }

    // Clicking a seat shows the stage from that seat in the 3D panel next to the plan
    function openPov(seatId) {
      if (!SEAT_META[seatId]) return;
      hideSeatTooltip();
      setPovSelection(seatId);
      if (!window.POV) { showToast("Vue 3D indisponible (fichier pov3d.js manquant)"); return; }
      window.POV.open(seatId);
    }

    // Called by pov3d.js when the 3D panel is closed / cleared: back to that seat on the map
    function onPovClosed(seatId, restoreFocus) {
      if (!seatId || !restoreFocus) return;
      focusSeat(seatId);
    }

    // Button under the 3D view: choose the seat (public) or block / free it (staff)
    function povSeatButton(seatId) {
      const status = workingStatuses[seatId] || "available";
      if (IS_PUBLIC) {
        if (status !== "available") return { text: "Déjà réservée", cls: "btn-ghost", disabled: true };
        return window.Booking && window.Booking.has(seatId)
          ? { text: "✕ Retirer", cls: "btn-danger" } : { text: "＋ Choisir", cls: "btn-gold" };
      }
      if (status === "reserved") return { text: "Réservée", cls: "btn-ghost", disabled: true };
      return status === "available" ? { text: "✕ Bloquer", cls: "btn-danger" } : { text: "✓ Libérer", cls: "btn-ghost" };
    }

    function toggleSeatFromPov(seatId) {
      if (IS_PUBLIC) { window.Booking.toggle(seatId); return; }
      if (reservedNotice(seatId)) return;
      const prev = { ...workingStatuses };
      const next = workingStatuses[seatId] === "available" ? "unavailable" : "available";
      workingStatuses[seatId] = next;
      updateSingleSeatVisual(seatId);
      commitHistory(prev);
      updateMetrics();
      showToast(`Place ${seatLabel(SEAT_META[seatId])} : ${next === "available" ? "disponible" : "bloquée"}`);
    }

    // A spectator's reservation is only changed from admin.html
    function reservedNotice(seatId) {
      if (workingStatuses[seatId] !== "reserved") return false;
      showToast(`Place ${seatLabel(SEAT_META[seatId])} réservée par un spectateur : à gérer dans l’espace admin`);
      return true;
    }

    // A click / tap / Enter on a seat outside the staff's paint mode
    function activateSeat(seatId) {
      if (interactionMode === "select" && window.Booking) window.Booking.toggle(seatId);
      else openPov(seatId);
    }

    /* ---------- Seat tooltip (hover, keyboard focus, tap) ---------- */
    const seatTooltip = document.getElementById("seatTooltip");
    const ttSeat = document.getElementById("ttSeat");
    const ttMeta = document.getElementById("ttMeta");
    const ttStatus = document.getElementById("ttStatus");
    const ttPrice = document.getElementById("ttPrice");
    const ttView = document.getElementById("ttView");
    const ttAccess = document.getElementById("ttAccess");
    const ttHint = document.getElementById("ttHint");
    let tooltipSeatId = null;
    let tooltipAutoHide = false;
    let tooltipTimer = null;

    function showSeatTooltip(seatId, autoHide = false) {
      const seat = SEAT_META[seatId];
      const node = seat && seatsLayer.querySelector(`[data-seat-id="${seatId}"]`);
      if (!node) return;
      const status = workingStatuses[seatId] || "available";
      const verb = lastInputWasTouch ? "touchez" : "cliquez";

      ttSeat.textContent = `Place ${seatLabel(seat)}`;
      ttMeta.textContent = `Rangée ${seat.row} • Place ${seat.number} • ${seat.section}`;
      ttPrice.textContent = priceText(seat);
      ttView.innerHTML = `Vue <span class="tt-stars">${starString(seat.view)}</span> ${fmtRating(seat.view)} · ${seat.dist.toFixed(1).replace(".", ",")} m`;
      ttAccess.textContent = accessText(seat);
      if (status !== "available") {
        ttStatus.className = "tt-status block";
        ttStatus.textContent = status === "reserved" ? (IS_PUBLIC ? "Réservée" : "Réservée par un spectateur")
          : IS_PUBLIC ? "Indisponible" : interactionMode === "paint" ? `Bloquée — ${verb} pour la libérer` : "Réservée / indisponible";
      } else {
        ttStatus.className = "tt-status avail";
        ttStatus.textContent = interactionMode === "paint" ? `Disponible — ${verb} pour bloquer`
          : interactionMode !== "select" ? "Disponible"
          : window.Booking && window.Booking.has(seatId) ? `Choisie — ${verb} pour la retirer` : `Disponible — ${verb} pour la choisir`;
      }
      ttHint.textContent = interactionMode === "view"
        ? `👁 ${verb[0].toUpperCase() + verb.slice(1)} pour voir la scène depuis cette place`
        : (lastInputWasTouch ? "" : "Touche V : vue 3D depuis cette place");
      if (seat.id === povSeatId) ttHint.textContent = "👁 Vue affichée dans le panneau 3D";
      ttHint.hidden = !ttHint.textContent;

      // Position above the seat; flip below if there is no room; clamp to the map edges
      const vp = mapViewport.getBoundingClientRect();
      const r = node.getBoundingClientRect();
      const cx = r.left + r.width / 2 - vp.left;
      if (cx < 0 || cx > vp.width || r.bottom < vp.top || r.top > vp.bottom) { hideSeatTooltip(); return; }

      seatTooltip.classList.remove("below");
      const tw = seatTooltip.offsetWidth;
      const th = seatTooltip.offsetHeight;
      const margin = 8;
      const gap = 10;
      let left = Math.min(Math.max(cx - tw / 2, margin), vp.width - tw - margin);
      let top = r.top - vp.top - th - gap;
      if (top < margin) {
        top = r.bottom - vp.top + gap;
        seatTooltip.classList.add("below");
      }
      top = Math.min(Math.max(top, margin), vp.height - th - margin);
      const arrowX = Math.min(Math.max(cx - left, 12), tw - 12);

      seatTooltip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
      seatTooltip.style.setProperty("--arrow-x", `${arrowX}px`);
      seatTooltip.classList.add("show");
      seatTooltip.setAttribute("aria-hidden", "false");
      tooltipSeatId = seatId;
      tooltipAutoHide = autoHide;

      clearTimeout(tooltipTimer);
      if (autoHide) tooltipTimer = setTimeout(() => hideSeatTooltip(), 1800);
    }

    function hideSeatTooltip(seatId) {
      if (seatId && seatId !== tooltipSeatId) return;
      clearTimeout(tooltipTimer);
      seatTooltip.classList.remove("show");
      seatTooltip.setAttribute("aria-hidden", "true");
      tooltipSeatId = null;
    }

    function inspectSeat(seatId) {
      selectedSeatId = seatId;
      showSeatTooltip(seatId, lastInputWasTouch);
    }

    /* ---------- Keyboard: arrows move between seats, Enter/Space acts ---------- */
    function focusSeat(seatId) {
      const prevNode = seatsLayer.querySelector('[data-seat-id][tabindex="0"]');
      if (prevNode) prevNode.setAttribute("tabindex", "-1");
      const node = seatsLayer.querySelector(`[data-seat-id="${seatId}"]`);
      if (!node) return;
      focusSeatId = seatId;
      node.setAttribute("tabindex", "0");
      node.focus({ preventScroll: true });
    }

    seatsLayer.addEventListener("keydown", (e) => {
      const node = e.target.closest && e.target.closest(".seat-node");
      if (!node) return;
      const seat = SEAT_META[node.getAttribute("data-seat-id")];
      const rowSeats = SEATS_BY_ROW[seat.row];
      const idx = rowSeats.indexOf(seat);

      const nearestInRow = (rowLetter) => {
        const arr = SEATS_BY_ROW[rowLetter];
        return arr.reduce((best, s) => Math.abs(s.x - seat.x) < Math.abs(best.x - seat.x) ? s : best, arr[0]);
      };
      const rIdx = ROW_ORDER.indexOf(seat.row);
      let target = null;

      switch (e.key) {
        case "ArrowLeft":  target = rowSeats[Math.max(0, idx - 1)]; break;
        case "ArrowRight": target = rowSeats[Math.min(rowSeats.length - 1, idx + 1)]; break;
        case "ArrowUp":    if (rIdx < ROW_ORDER.length - 1) target = nearestInRow(ROW_ORDER[rIdx + 1]); break; // toward stage
        case "ArrowDown":  if (rIdx > 0) target = nearestInRow(ROW_ORDER[rIdx - 1]); break;
        case "Home":       target = rowSeats[0]; break;
        case "End":        target = rowSeats[rowSeats.length - 1]; break;
        case "v":
        case "V":
          e.preventDefault();
          openPov(seat.id);
          return;
        case "Enter":
        case " ": {
          e.preventDefault();
          lastInputWasTouch = false;
          if (interactionMode !== "paint") { activateSeat(seat.id); showSeatTooltip(seat.id); return; }
          if (reservedNotice(seat.id)) return;
          const prev = { ...workingStatuses };
          applySeatStatus(seat.id, workingStatuses[seat.id] === "available" ? "unavailable" : "available");
          commitHistory(prev);
          updateMetrics();
          showSeatTooltip(seat.id);
          return;
        }
        default: return;
      }
      e.preventDefault();
      if (target) focusSeat(target.id);
    });

    /* -------------------------------------------------------------------------
       8. GESTURE & TOUCH CONTROL ENGINE (PINCH-ZOOM, PAN, DRAG-SELECT / PAINT)
    ------------------------------------------------------------------------- */
    const mapViewport = document.getElementById("mapViewport");
    const mapTransformLayer = document.getElementById("mapTransformLayer");
    let interactionMode = "view";
    let lastInputWasTouch = false;
    let lastTouchTime = 0;   // ignore the emulated mouse events browsers fire after a tap

    let scale = 1;
    let panX = 0;
    let panY = 0;

    // Zoom by resizing the vector map itself (not by stretching a picture of it),
    // so seats and numbers are redrawn sharp at every zoom level.
    const amphitheaterSvg = document.getElementById("amphitheaterSvg");
    const SVG_MAX_W = 1350;
    const SVG_MAX_H = 630;

    function applyTransform() {
      const w = mapViewport.clientWidth;
      const h = mapViewport.clientHeight;
      mapTransformLayer.style.left = `${panX}px`;
      mapTransformLayer.style.top = `${panY}px`;
      mapTransformLayer.style.width = `${w * scale}px`;
      mapTransformLayer.style.height = `${h * scale}px`;
      amphitheaterSvg.style.maxWidth = `${SVG_MAX_W * scale}px`;
      amphitheaterSvg.style.maxHeight = `${SVG_MAX_H * scale}px`;
      hideSeatTooltip();
    }

    // the map column changes width when the 3D panel / window resizes: keep the plan fitted
    if (window.ResizeObserver) new ResizeObserver(() => applyTransform()).observe(mapViewport);
    else window.addEventListener("resize", () => applyTransform());

    function resetZoom() {
      scale = 1;
      panX = 0;
      panY = 0;
      applyTransform();
    }

    function zoomBy(factor, centerX, centerY) {
      const rect = mapViewport.getBoundingClientRect();
      const cx = centerX !== undefined ? centerX - rect.left : rect.width / 2;
      const cy = centerY !== undefined ? centerY - rect.top : rect.height / 2;

      const newScale = Math.min(4.2, Math.max(0.85, scale * factor));
      const ratio = newScale / scale;
      panX = cx - (cx - panX) * ratio;
      panY = cy - (cy - panY) * ratio;
      scale = newScale;
      applyTransform();
    }

    document.getElementById("zoomInBtn").addEventListener("click", () => zoomBy(1.3));
    document.getElementById("zoomOutBtn").addEventListener("click", () => zoomBy(1 / 1.3));
    document.getElementById("zoomResetBtn").addEventListener("click", () => {
      resetZoom();
      showToast("Plan ajusté à l’écran");
    });

    // "select" (public, default): a click chooses the seat · "view": a click opens the 3D view
    // · "paint" (staff, default): click / drag to block or free seats.
    const modePaintBtn = document.getElementById("modePaintBtn");
    const modeViewBtn = document.getElementById("modeViewBtn");
    const modeSelectBtn = document.getElementById("modeSelectBtn");

    function setMode(mode) {
      interactionMode = mode;
      for (const [btn, m] of [[modePaintBtn, "paint"], [modeViewBtn, "view"], [modeSelectBtn, "select"]]) {
        if (!btn) continue;
        btn.classList.toggle("active", mode === m);
        btn.setAttribute("aria-pressed", mode === m ? "true" : "false");
      }
      mapViewport.classList.toggle("paint-mode", mode === "paint");
      const planSection = document.getElementById("plan");
      if (planSection) planSection.classList.toggle("managing", mode === "paint");
      hideSeatTooltip();
    }

    on("modeSelectBtn", "click", () => setMode("select"));
    on("modePaintBtn", "click", () => {
      setMode("paint");
      showToast(lastInputWasTouch ? "Gestion : touchez une place pour la bloquer / libérer" : "Gestion : cliquez ou glissez sur les places pour les bloquer / libérer");
    });
    modeViewBtn.addEventListener("click", () => {
      setMode("view");
      showToast(lastInputWasTouch ? "Vue 3D : touchez une place" : "Vue 3D : cliquez une place");
    });
    let viewClickSeat = null;       // "select" / "view" modes: seat under the mouse at mousedown

    let isPointerDown = false;
    let pointerStartX = 0;
    let pointerStartY = 0;
    let panStartX = 0;
    let panStartY = 0;
    let hasMoved = false;
    let paintTargetStatus = null;   // Block mode stroke target
    let paintedThisStroke = new Set();
    let snapshotBeforeStroke = null;

    let activeTouches = new Map();
    let initialPinchDist = 0;
    let initialPinchScale = 1;
    let lastPinchCenter = null;

    const LONG_PRESS_MS = 380;
    let touchTapSeat = null;        // seat under the finger, toggled if the touch ends as a tap
    let longPressTimer = null;

    function getSeatFromPoint(clientX, clientY) {
      const el = document.elementFromPoint(clientX, clientY);
      if (!el) return null;
      const seatNode = el.closest(".seat-node");
      return seatNode ? seatNode.getAttribute("data-seat-id") : null;
    }

    // Records what this PC changed (for Annuler) and sends it to the other PCs.
    function commitHistory(prevSnapshot, force = false) {
      const changes = diffStatuses(prevSnapshot, workingStatuses);
      if (!changes.length) return [];
      undoStack.push(changes);
      if (undoStack.length > 40) undoStack.shift();
      redoStack = [];
      pushChanges(changes, force);
      updateMetrics();
      return changes;
    }

    function applySeatStatus(seatId, newStatus) {
      if (!seatId || workingStatuses[seatId] === newStatus || reservedNotice(seatId)) return;
      workingStatuses[seatId] = newStatus;
      updateSingleSeatVisual(seatId);
      inspectSeat(seatId);
      if (navigator.vibrate) {
        try { navigator.vibrate(10); } catch (_) {}
      }
    }

    function strokeActive() {
      return paintTargetStatus !== null;
    }

    function beginStroke(seatId) {
      if (!seatId || (interactionMode === "paint" && reservedNotice(seatId))) return;
      paintedThisStroke.clear();
      paintedThisStroke.add(seatId);

      if (interactionMode === "paint") {
        snapshotBeforeStroke = { ...workingStatuses };
        paintTargetStatus = workingStatuses[seatId] === "available" ? "unavailable" : "available";
        applySeatStatus(seatId, paintTargetStatus);
      }
      updateMetrics();
    }

    function continueStroke(seatId) {
      if (!seatId || paintedThisStroke.has(seatId)) return;
      paintedThisStroke.add(seatId);
      if (paintTargetStatus) applySeatStatus(seatId, paintTargetStatus);
      updateMetrics();
    }

    function endStroke() {
      if (snapshotBeforeStroke) {
        commitHistory(snapshotBeforeStroke);
        snapshotBeforeStroke = null;
      }
      paintTargetStatus = null;
      paintedThisStroke.clear();
    }

    mapViewport.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (Date.now() - lastTouchTime < 800) return;
      lastInputWasTouch = false;
      isPointerDown = true;
      hasMoved = false;
      pointerStartX = e.clientX;
      pointerStartY = e.clientY;
      panStartX = panX;
      panStartY = panY;

      viewClickSeat = null;
      if (interactionMode !== "paint") {
        // choose the seat / open the 3D view on mouseup if the mouse did not move (a drag still pans the plan)
        viewClickSeat = getSeatFromPoint(e.clientX, e.clientY);
        if (viewClickSeat) e.preventDefault();
      } else {
        const seatId = getSeatFromPoint(e.clientX, e.clientY);
        if (seatId) {
          e.preventDefault();               // keep focus ring off mouse clicks
          focusSeatId = seatId;
          beginStroke(seatId);
        }
      }
    });

    window.addEventListener("mousemove", (e) => {
      if (!isPointerDown) return;
      const dx = e.clientX - pointerStartX;
      const dy = e.clientY - pointerStartY;
      if (Math.hypot(dx, dy) > 5) hasMoved = true;

      if (!strokeActive()) {
        if (hasMoved) {
          panX = panStartX + dx;
          panY = panStartY + dy;
          applyTransform();
        }
      } else {
        continueStroke(getSeatFromPoint(e.clientX, e.clientY));
      }
    });

    window.addEventListener("mouseup", () => {
      if (!isPointerDown) return;
      isPointerDown = false;
      endStroke();
      if (viewClickSeat && !hasMoved) {
        focusSeatId = viewClickSeat;
        activateSeat(viewClickSeat);
      }
      viewClickSeat = null;
    });

    // The plan sits inside a scrolling page: the wheel scrolls the page, Ctrl + wheel
    // (or a trackpad pinch, which browsers report as Ctrl + wheel) zooms the plan.
    let wheelHintShown = false;
    mapViewport.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) {
        if (!wheelHintShown && Math.abs(e.deltaY) > 20) {
          wheelHintShown = true;
          showToast("Ctrl + molette (ou pincer) pour zoomer sur le plan");
        }
        return;
      }
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      zoomBy(factor, e.clientX, e.clientY);
    }, { passive: false });

    mapViewport.addEventListener("touchstart", (e) => {
      lastInputWasTouch = true;
      lastTouchTime = Date.now();
      for (const t of e.changedTouches) {
        activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
      }

      if (activeTouches.size === 2) {
        // A second finger means pinch-zoom: undo whatever the first finger just did
        if (snapshotBeforeStroke) {
          workingStatuses = snapshotBeforeStroke;
          renderAmphitheater();
        }
        snapshotBeforeStroke = null;
        paintTargetStatus = null;
        clearTimeout(longPressTimer);
        touchTapSeat = null;
        hideSeatTooltip();
        const pts = Array.from(activeTouches.values());
        initialPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        initialPinchScale = scale;
        lastPinchCenter = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
        return;
      }

      if (activeTouches.size === 1) {
        const t = e.touches[0];
        isPointerDown = true;
        hasMoved = false;
        pointerStartX = t.clientX;
        pointerStartY = t.clientY;
        panStartX = panX;
        panStartY = panY;

        // Touch: a tap toggles the seat, a drag moves the plan, and a long press
        // followed by a drag blocks / frees several seats in one stroke.
        clearTimeout(longPressTimer);
        touchTapSeat = getSeatFromPoint(t.clientX, t.clientY);
        if (touchTapSeat && interactionMode === "paint") {
          longPressTimer = setTimeout(() => {
            if (!hasMoved && activeTouches.size === 1 && touchTapSeat) {
              beginStroke(touchTapSeat);
              touchTapSeat = null;
            }
          }, LONG_PRESS_MS);
        }
      }
    }, { passive: false });

    mapViewport.addEventListener("touchmove", (e) => {
      e.preventDefault();
      for (const t of e.changedTouches) {
        activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
      }

      if (activeTouches.size === 2) {
        const pts = Array.from(activeTouches.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const center = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };

        if (initialPinchDist > 0) {
          const rect = mapViewport.getBoundingClientRect();
          const newScale = Math.min(4.2, Math.max(0.85, initialPinchScale * (dist / initialPinchDist)));
          const ratio = newScale / scale;
          const cx = center.x - rect.left;
          const cy = center.y - rect.top;

          panX = cx - (cx - panX) * ratio + (center.x - lastPinchCenter.x);
          panY = cy - (cy - panY) * ratio + (center.y - lastPinchCenter.y);
          scale = newScale;
          applyTransform();
        }
        lastPinchCenter = center;
        return;
      }

      if (activeTouches.size === 1 && isPointerDown) {
        const t = e.touches[0];
        const dx = t.clientX - pointerStartX;
        const dy = t.clientY - pointerStartY;
        if (Math.hypot(dx, dy) > 7) {
          hasMoved = true;
          clearTimeout(longPressTimer);
        }

        if (!strokeActive()) {
          panX = panStartX + dx;
          panY = panStartY + dy;
          applyTransform();
        } else {
          continueStroke(getSeatFromPoint(t.clientX, t.clientY));
        }
      }
    }, { passive: false });

    mapViewport.addEventListener("touchend", (e) => {
      lastTouchTime = Date.now();
      for (const t of e.changedTouches) activeTouches.delete(t.identifier);
      if (activeTouches.size < 2) {
        initialPinchDist = 0;
        lastPinchCenter = null;
      }
      if (activeTouches.size === 1) {
        // back from a pinch to one finger: continue panning from here, without a jump
        const rest = Array.from(activeTouches.values())[0];
        pointerStartX = rest.x;
        pointerStartY = rest.y;
        panStartX = panX;
        panStartY = panY;
        hasMoved = true;
      }
      if (activeTouches.size === 0) {
        clearTimeout(longPressTimer);
        isPointerDown = false;
        if (touchTapSeat && !hasMoved && !strokeActive() && interactionMode !== "paint") {
          focusSeatId = touchTapSeat;
          activateSeat(touchTapSeat);
        } else if (touchTapSeat && !hasMoved && !strokeActive()) {
          const prev = { ...workingStatuses };
          focusSeatId = touchTapSeat;
          applySeatStatus(touchTapSeat, workingStatuses[touchTapSeat] === "available" ? "unavailable" : "available");
          commitHistory(prev);
        }
        touchTapSeat = null;
        endStroke();
      }
    });

    mapViewport.addEventListener("touchcancel", (e) => {
      for (const t of e.changedTouches) activeTouches.delete(t.identifier);
      if (activeTouches.size === 0) {
        clearTimeout(longPressTimer);
        touchTapSeat = null;
        isPointerDown = false;
        endStroke();
      }
    });

    /* -------------------------------------------------------------------------
       9. BULK ACTIONS, METRICS & STAGE PEEK
    ------------------------------------------------------------------------- */
    function toggleRow(rowLetter) {
      const prev = { ...workingStatuses };
      const rowSeats = ALL_SEATS.filter(s => s.row === rowLetter && workingStatuses[s.id] !== "reserved");
      const anyAvailable = rowSeats.some(s => workingStatuses[s.id] === "available");
      const target = anyAvailable ? "unavailable" : "available";
      rowSeats.forEach(s => { workingStatuses[s.id] = target; });
      const changes = commitHistory(prev);
      renderAmphitheater();
      showToast(`Rangée ${rowLetter} : ${STATUS_FR[target]}`);
    }

    window.toggleSection = function(sectionName) {
      const prev = { ...workingStatuses };
      const secSeats = ALL_SEATS.filter(s => s.section === sectionName && workingStatuses[s.id] !== "reserved");
      const anyAvailable = secSeats.some(s => workingStatuses[s.id] === "available");
      const target = anyAvailable ? "unavailable" : "available";
      secSeats.forEach(s => { workingStatuses[s.id] = target; });
      const changes = commitHistory(prev);
      renderAmphitheater();
      showToast(`${sectionName} : ${STATUS_FR[target]}`);
    };

    function setAllSeats(targetStatus) {
      const prev = { ...workingStatuses };
      const kept = ALL_SEATS.filter(s => workingStatuses[s.id] === "reserved").length;
      ALL_SEATS.forEach(s => { if (workingStatuses[s.id] !== "reserved") workingStatuses[s.id] = targetStatus; });
      commitHistory(prev);
      renderAmphitheater();
      showToast(`${TOTAL_SEATS - kept} places ${STATUS_FR[targetStatus]}s` + (kept ? ` · ${kept} réservée(s) par des spectateurs, inchangée(s)` : ""));
    }

    function updateMetrics() {
      const total = ALL_SEATS.length;
      let blocked = 0;
      for (const s of ALL_SEATS) {
        if (workingStatuses[s.id] !== "available") blocked++;
      }
      const avail = total - blocked;
      const pct = Math.round((blocked / total) * 100);

      document.getElementById("availCount").textContent = avail;
      document.getElementById("blockedCount").textContent = blocked;
      document.getElementById("occupancyPct").textContent = `${pct}%`;
      document.getElementById("occupancyBar").style.width = `${pct}%`;
      updateFilterCounts();

      updateSyncBadge();
      setDisabled("undoBtn", undoStack.length === 0);
      setDisabled("mobileUndoBtn", undoStack.length === 0);
      setDisabled("redoBtn", redoStack.length === 0);
      setDisabled("mRedoBtn", redoStack.length === 0);
    }

    async function syncNow() {
      pinPromptedAt = 0;                     // allow the access-code prompt again
      if (syncMode === "connecting") {
        syncState = "ok";
        await connectToServer();
        showToast(syncMode === "shared" ? "Connecté — plan partagé" : "Connexion impossible pour le moment");
        return;
      }
      if (syncState === "pin") syncState = "ok";
      if (syncMode === "local") {
        await connectToServer();
        if (syncMode === "local") showToast("Serveur introuvable — mode local (ce PC uniquement)");
        else showToast("Connecté — plan partagé");
        return;
      }
      await flushQueue();
      await refreshFromServer(true);
      showToast(syncState === "offline" ? "Hors ligne — nouvel essai automatique" : "Plan à jour");
    }

    // Annuler / Rétablir only touch seats this PC changed, and only if nobody
    // else changed them since (otherwise another PC's reservation would be freed).
    function replay(changes, reverse) {
      const steps = [];
      for (const c of changes) {
        const from = reverse ? c.to : c.from;
        const to = reverse ? c.from : c.to;
        if ((workingStatuses[c.id] || "available") === from) {
          workingStatuses[c.id] = to;
          updateSingleSeatVisual(c.id);
          steps.push({ id: c.id, from, to });
        }
      }
      pushChanges(steps);
      updateMetrics();
      return steps.length;
    }

    function undo() {
      if (!undoStack.length) return;
      const changes = undoStack.pop();
      const n = replay(changes, true);
      redoStack.push(changes);
      updateMetrics();
      showToast(n ? "Modification annulée" : "Rien à annuler : ces places ont changé sur un autre poste");
    }

    function redo() {
      if (!redoStack.length) return;
      const changes = redoStack.pop();
      const n = replay(changes, false);
      undoStack.push(changes);
      updateMetrics();
      showToast(n ? "Modification rétablie" : "Rien à rétablir : ces places ont changé sur un autre poste");
    }

    /* -------------------------------------------------------------------------
       10. EVENT SELECTOR, MODALS, JSON EXPORT/IMPORT & SHORTCUTS
    ------------------------------------------------------------------------- */
    const eventSelect = document.getElementById("eventSelect");

    function renderEventOptions() {
      eventSelect.innerHTML = "";
      for (const ev of appData.events) {
        const opt = document.createElement("option");
        opt.value = ev.id;
        opt.textContent = ev.date ? `${ev.date} — ${ev.title}` : ev.title;   // time first so it is never cut off
        if (ev.id === currentEventId) opt.selected = true;
        eventSelect.appendChild(opt);
      }
    }

    eventSelect.addEventListener("change", async () => {
      currentEventId = eventSelect.value;
      if (window.Booking) window.Booking.clear();
      undoStack = [];
      redoStack = [];
      if (syncMode === "shared") {
        serverStatuses = null;
        serverVersion = -1;
        workingStatuses = makeAllAvailableState();
        renderAmphitheater();
        await refreshFromServer(true);
        persistToStorage();
      } else {
        if (!appData.layouts[currentEventId]) appData.layouts[currentEventId] = makeAllAvailableState();
        savedStatuses = { ...appData.layouts[currentEventId] };
        workingStatuses = { ...savedStatuses };
        persistToStorage();
        renderAmphitheater();
      }
      if (window.Booking) window.Booking.onPlanChanged();
      showToast("Plan de la représentation chargé");
    });

    document.getElementById("seatSearch").addEventListener("input", (e) => {
      searchQuery = e.target.value;
      renderAmphitheater();
      const q = searchQuery.trim().toUpperCase();
      const hit = q && ALL_SEATS.find(s => seatLabel(s) === q);
      if (hit) showSeatTooltip(hit.id);
    });

    on("syncBtn", "click", syncNow);
    // clicking the red "code required" badge asks for the code again
    on("saveBadge", "click", () => { if (syncState === "pin") syncNow(); });
    on("mobileSyncBtn", "click", syncNow);
    on("undoBtn", "click", undo);
    on("mobileUndoBtn", "click", undo);
    on("redoBtn", "click", redo);
    on("mRedoBtn", "click", redo);

    const handleResetAvailable = () => {
      closeModal("moreModal");
      if (syncMode === "shared" &&
          !window.confirm("Rendre disponibles TOUTES les places bloquées par l’équipe ?\nLes réservations des spectateurs ne changent pas.")) return;
      setAllSeats("available");
    };
    on("resetBtn", "click", handleResetAvailable);
    on("mobileResetBtn", "click", handleResetAvailable);
    on("mAllAvailableBtn", "click", handleResetAvailable);
    on("mAllBlockedBtn", "click", () => {
      closeModal("moreModal");
      if (syncMode === "shared" && !window.confirm("Rendre TOUTES les places indisponibles pour tous les postes ?")) return;
      setAllSeats("unavailable");
    });

    function exportLayout() {
      const ev = appData.events.find(e => e.id === currentEventId);
      const payload = {
        club: "THEATRO INSAT",
        event: ev,
        exportedAt: new Date().toISOString(),
        seats: workingStatuses
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `theatro-insat-${currentEventId}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast("Plan exporté (JSON)");
      closeModal("moreModal");
    }

    const fileInput = document.getElementById("fileInput");
    function triggerImport() {
      fileInput.click();
      closeModal("moreModal");
    }

    on("fileInput", "change", (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          const importedSeats = parsed.seats || parsed;
          const prev = { ...workingStatuses };
          for (const s of ALL_SEATS) {
            if (workingStatuses[s.id] === "reserved") continue;
            if (importedSeats[s.id] === "available" || importedSeats[s.id] === "unavailable") {
              workingStatuses[s.id] = importedSeats[s.id];
            }
          }
          commitHistory(prev, true);
          renderAmphitheater();
          showToast("✓ Plan importé avec succès");
        } catch (err) {
          showToast("Fichier JSON invalide");
        }
      };
      reader.readAsText(file);
      fileInput.value = "";
    });

    on("exportBtn", "click", exportLayout);
    on("mExportBtn", "click", exportLayout);
    on("importBtn", "click", triggerImport);
    on("mImportBtn", "click", triggerImport);

    function openModal(id) { document.getElementById(id).classList.remove("hidden"); }
    function closeModal(id) { document.getElementById(id).classList.add("hidden"); }

    on("mobileMoreBtn", "click", () => openModal("moreModal"));
    on("closeMoreModal", "click", () => closeModal("moreModal"));
    on("newEventBtn", "click", () => openModal("eventModal"));
    on("closeEventModal", "click", () => closeModal("eventModal"));

    on("eventForm", "submit", async (e) => {
      e.preventDefault();
      const title = document.getElementById("newEventTitle").value.trim();
      const date = document.getElementById("newEventDate").value.trim();
      if (!title) return;
      const slug = title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "spectacle";
      const id = slug + "-" + Date.now().toString(36);

      if (syncMode === "shared") {
        try {
          const res = await api("POST", null, { action: "createEvent", event: { id, title, date } });
          eventsVersion = res.eventsVersion;
          mergeEvents(res.events);
        } catch (err) {
          showToast("Impossible de créer le spectacle (hors ligne ?)");
          return;
        }
        currentEventId = id;
        serverStatuses = makeAllAvailableState();
        serverVersion = 0;
        workingStatuses = { ...serverStatuses };
        savedStatuses = { ...serverStatuses };
        undoStack = [];
        redoStack = [];
        persistToStorage();
        renderEventOptions();
        renderAmphitheater();
        closeModal("eventModal");
        document.getElementById("eventForm").reset();
        showToast(`« ${title} » créé (${TOTAL_SEATS} places disponibles)`);
        return;
      }

      appData.events.push({ id, title, date });
      appData.layouts[id] = makeAllAvailableState();
      currentEventId = id;
      savedStatuses = { ...appData.layouts[id] };
      workingStatuses = { ...savedStatuses };
      undoStack = [];
      redoStack = [];
      persistToStorage();
      renderEventOptions();
      renderAmphitheater();
      closeModal("eventModal");
      document.getElementById("eventForm").reset();
      showToast(`« ${title} » créé (${TOTAL_SEATS} places disponibles)`);
    });

    window.addEventListener("keydown", (e) => {
      const inPov = e.target && e.target.closest && e.target.closest("#povPanel");
      if (inPov) return;   // the 3D panel handles its own keys
      const typing = e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT");
      const overPlan = !!tooltipSeatId || (e.target && e.target.closest && e.target.closest("#plan"));
      if (!typing && overPlan && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "v" && !e.target.closest(".seat-node")) {
        // V: 3D view from the seat under the mouse (or the last focused seat)
        e.preventDefault();
        openPov(tooltipSeatId || focusSeatId);
        return;
      }
      if (typing || IS_PUBLIC) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        syncNow();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
      }
    });

    let toastTimer = null;
    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
    }

    // Boot & Initial Render
    renderEventOptions();
    renderAmphitheater();
    setMode(IS_PUBLIC ? "select" : "paint");
    // Phones: open zoomed in on the middle of the hall so seats are big enough to tap
    // (« AJUSTER » still shows the whole plan).
    if (window.matchMedia("(max-width: 768px)").matches) {
      requestAnimationFrame(() => zoomBy(2.6));
    }
    if (location.protocol === "file:") {
      syncMode = "local";
      updateSyncBadge();
    } else {
      connectToServer();
    }
