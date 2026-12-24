/* =============================================================================
   THEATRO INSAT — the hall, the seats, the prices and the shows.
   Shared by the browser (js/plan.js, pov3d.js, js/paiement.js) and by the
   server (api/*.js), so the price of every seat is computed the same way on
   both sides — the server never trusts a price sent by the browser.

   EDIT HERE:  SEAT_PRICE (ticket price), DEFAULT_EVENTS (shows, dates),
               VENUE_INFO (place written on the page and in the e-mails).
============================================================================= */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TheatroVenue = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ---------------------------------------------------------------------------
     Shows. `date` is the short label shown in the show picker; `day`, `time`
     are written in the confirmation e-mail. More shows can be added from the
     staff plan (gestion.html → « + Représentation »).
  --------------------------------------------------------------------------- */
  const DEFAULT_EVENTS = [
    { id: "hamra-kahla", title: "Hamra-Kahla — حمرة كحلة", date: "1 Décembre • 17:30", day: "1er décembre", time: "17:30" },
    { id: "hamra-kahla-2030", title: "Hamra-Kahla — حمرة كحلة", date: "1 Décembre • 20:30", day: "1er décembre", time: "20:30" }
  ];

  const VENUE_INFO = {
    name: "Auditorium de l’INSAT",
    address: "INSAT, Centre Urbain Nord, BP 676 — 1080 Tunis",
    // last line of the e-mail: EDIT to give the real door-opening time
    doors: "Merci de vous présenter un peu avant le début de la représentation"
  };

  // Ticket price in DT, the same for every seat of the hall — EDIT HERE
  const SEAT_PRICE = 10;

  // Most seats one person can book in a single reservation
  const MAX_SEATS_PER_BOOKING = 10;

  /* ---------------------------------------------------------------------------
     Auditorium geometry — 3 straight blocks (Left / Center / Right), rows A–O.
     Row O is nearest the stage, row A is the back row.
  --------------------------------------------------------------------------- */
  const ROW_CONFIGS = [
    { row: "A", left: 16, center: 16, right: 16 },
    { row: "B", left: 16, center: 16, right: 16 },
    { row: "C", left: 16, center: 16, right: 16 },
    { row: "D", left: 16, center: 16, right: 16 },
    { row: "E", left: 16, center: 16, right: 16 },
    { row: "F", left: 16, center: 16, right: 16 },
    { row: "G", left: 15, center: 16, right: 15 },
    { row: "H", left: 14, center: 16, right: 14 },
    { row: "I", left: 12, center: 16, right: 12 },
    { row: "J", left: 11, center: 16, right: 11 },
    { row: "K", left: 10, center: 15, right: 10 },
    { row: "L", left: 9,  center: 14, right: 9  },
    { row: "M", left: 8,  center: 13, right: 8  },
    { row: "N", left: 7,  center: 11, right: 7  },
    { row: "O", left: 6,  center: 8,  right: 6  }
  ];

  const SEAT_PITCH = 25;     // horizontal distance between seat centres
  const ROW_PITCH = 32;      // vertical distance between rows
  const FRONT_ROW_Y = 132;   // y of row O (closest to stage)
  const SEAT_SCALE = 1.28;   // seat drawing size
  const BLOCK_COLS = 16;
  const BLOCK_WIDTH = (BLOCK_COLS - 1) * SEAT_PITCH;

  const BLOCKS = [
    { key: "left",   code: "L", section: "Aile gauche", startX: 52,  align: "right"  },
    { key: "center", code: "C", section: "Centre",     startX: 487, align: "center" },
    { key: "right",  code: "R", section: "Aile droite", startX: 922, align: "left"   }
  ];

  const rowY = (letter) => FRONT_ROW_Y + (ROW_CONFIGS.length - 1 - ROW_CONFIGS.findIndex(c => c.row === letter)) * ROW_PITCH;

  const ALL_SEATS = [];
  const SEAT_META = {};

  ROW_CONFIGS.forEach(cfg => {
    const y = rowY(cfg.row);
    // Internal id runs straight through the row (left → centre → right) so saved
    // server state stays valid; the displayed number restarts in each section.
    let seatNo = 0;
    BLOCKS.forEach(block => {
      const count = cfg[block.key];
      const offset = block.align === "right" ? BLOCK_COLS - count
                   : block.align === "center" ? (BLOCK_COLS - count) / 2
                   : 0;
      for (let i = 0; i < count; i++) {
        const id = `${cfg.row}${++seatNo}`;
        const number = block.key === "left" ? offset + i + 1 : i + 1;
        const seatObj = {
          id, row: cfg.row, number, section: block.section, block: block.key,
          x: block.startX + (offset + i) * SEAT_PITCH, y, deg: 0
        };
        ALL_SEATS.push(seatObj);
        SEAT_META[id] = seatObj;
      }
    });
    cfg.leftLabel = { x: BLOCKS[0].startX - 30, y };
    cfg.rightLabel = { x: BLOCKS[2].startX + BLOCK_WIDTH + 30, y };
  });

  /* ---------------------------------------------------------------------------
     3D venue model (metres) — used by the 3D view, the view rating and the filters.
  --------------------------------------------------------------------------- */
  const VENUE = {
    seatWidth: 0.52,
    rowDepth: 0.92,
    frontRadius: 9.5,
    rise: 0.36,
    eyeHeight: 1.15,
    stage: { z: -1, radius: 5.2, height: 0.55 },
    backWallZ: -5,
    screen: { width: 6.2, height: 4.3, bottom: 1.9 },
    focus: { x: 0, y: 1.3, z: -0.5 }
  };
  const CENTER_X_2D = BLOCKS[1].startX + BLOCK_WIDTH / 2;

  function rowFromFront(row) { return ROW_CONFIGS.length - 1 - ROW_CONFIGS.findIndex(c => c.row === row); }

  const f = VENUE.focus;
  for (const seat of ALL_SEATS) {
    const i = rowFromFront(seat.row);
    const radius = VENUE.frontRadius + i * VENUE.rowDepth;
    const theta = ((seat.x - CENTER_X_2D) / SEAT_PITCH) * VENUE.seatWidth / radius;
    const floorY = i * VENUE.rise;
    const p = { theta, radius, floorY, x: radius * Math.sin(theta), z: radius * Math.cos(theta) };
    p.eyeY = floorY + VENUE.eyeHeight;
    seat.p3 = p;

    const dist = Math.hypot(p.x - f.x, p.eyeY - f.y, p.z - f.z);
    const offAxis = Math.atan2(Math.abs(p.x - f.x), p.z - f.z) * 180 / Math.PI;
    const penalty = Math.max(0, (dist - 11) / 6) + offAxis / 22 + Math.max(0, (9 - dist) / 1.5);
    seat.dist = dist;
    seat.offAxis = offAxis;
    seat.view = Math.min(5, Math.max(1, Math.round((5 - penalty) * 2) / 2));
    seat.price = SEAT_PRICE;
    seat.steps = i;
  }

  const seatLabel = (seat) => `${seat.row}${seat.number}`;
  // « Rangée G · Place 14 · Centre »
  const seatLongLabel = (seat) => `Rangée ${seat.row} · Place ${seat.number} · ${seat.section}`;

  return {
    DEFAULT_EVENTS, VENUE_INFO, SEAT_PRICE, MAX_SEATS_PER_BOOKING,
    ROW_CONFIGS, SEAT_PITCH, ROW_PITCH, FRONT_ROW_Y, SEAT_SCALE, BLOCK_COLS, BLOCK_WIDTH,
    BLOCKS, rowY, ALL_SEATS, SEAT_META,
    VENUE, CENTER_X_2D, rowFromFront, seatLabel, seatLongLabel
  };
});
