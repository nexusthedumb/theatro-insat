/* =============================================================================
   THEATRO INSAT — 3D point-of-view seat preview
   -----------------------------------------------------------------------------
   - Shown in a side panel next to the seat plan (desktop) or in a bottom drawer
     (tablet / phone). Clicking a seat flies the camera into that seat.
   - Three.js is loaded from the CDN only when the panel first comes on screen
     (desktop) or on the first seat click (drawer), so the page stays light.
   - The hall follows the new design (photo/new audito): red seats on curved,
     steeply raked tiers, an empty curved wooden stage, a white screen on a
     brick back wall with doors either side, and a radial wood-panelled ceiling
     with linear light strips fanning out from above the stage.
     Seat positions come from index.html (seat.p3).
   - Performance: all 596 seats are ONE instanced draw call, the public on
     reserved seats is another; frames are only rendered while something moves.
   Reads from js/plan.js: ALL_SEATS, SEAT_META, SEATS_BY_ROW, ROW_ORDER,
   workingStatuses, VENUE, BLOCKS, BLOCK_WIDTH, CENTER_X_2D, SEAT_PITCH,
   seatLabel, starString, fmtRating, priceText, accessText, setPovSelection,
   onPovClosed, povSeatButton, toggleSeatFromPov, showToast.
============================================================================= */
(function () {
  "use strict";

  const THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js";
  const SCREEN_IMAGE = "photo/new-background/331789454_5932184980200591_6319768814148728442_n.jpg";
  const REAL_PHOTO = "photo/audtio/489835564_1287314220064612_4261304875962046978_n.jpg";

  const H_FOV = 84;                       // horizontal field of view (deg), roughly human
  const YAW_LIMIT = 1.25;                 // ±72° head turn
  const PITCH_UP = 0.4, PITCH_DOWN = 0.55;
  const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const COLORS = {
    seat: 0xd8231c,          // red upholstery (photos)
    seatReserved: 0x555c68,
    seatCurrent: 0xffc96b,
    tread: 0x5f6d88,         // blue-grey carpet on the tiers
    riser: 0x77839a,
    aisle: 0x9097a3,         // grey stair aisles
    floor: 0x5a6882,         // blue-grey carpet around the stage
    stage: 0xffffff,         // wood texture (tinted by the map)
    stageEdge: 0x9a6a40,
    ceilingWood: 0xd99a62,   // warm wooden ceiling panels
    beam: 0xf3efe9,          // white beams / border carrying the light strips
    light: 0xfffaf0,
    door: 0x6b3d22,          // wooden doors
    speaker: 0x16161a,
    people: [0x26222d, 0x2f3444, 0x3b2a2a, 0x1f2a33, 0x3a3340]
  };

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const panel = $("povPanel");      // side panel (desktop) / bottom drawer (tablet, phone)
  const root = $("pov");            // the 3D stage inside the panel: the canvas goes here
  const loader = $("povLoader");
  const loaderText = $("povLoaderText");
  const hint = $("povHint");
  const idle = $("povIdle");
  const peopleBtn = $("povPeople");
  const photoPanel = $("povPhoto");
  const backdrop = $("povBackdrop");
  // public page: always a drawer, the side column is the booking summary
  const drawerMQ = window.matchMedia(document.body.dataset.page === "public" ? "all" : "(max-width: 1179px)");

  let THREE = null;
  let loadPromise = null;
  let scenePromise = null;
  let sceneReady = false;
  let renderer = null, scene = null, camera = null;
  let seatMesh = null, peopleMesh = null;
  const seatIndex = new Map();     // seatId -> instance index
  let showPeople = true;

  let currentId = null;            // seat shown in the panel (null = overview of the hall)
  let rafId = 0;
  let lastT = 0;
  let dirty = true;
  let hintTimer = 0;
  let inView = false;              // panel visible on screen (IntersectionObserver)
  let lastFocus = null;

  // camera state: position + "base" orientation (looking at the stage) + user head offsets
  const cam = {
    pos: null, baseYaw: 0, basePitch: 0,
    offYaw: 0, offPitch: 0, tOffYaw: 0, tOffPitch: 0,
    zoom: 1, tZoom: 1
  };
  let flight = null;   // { from, to, t0, dur }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------
  function loadThree() {
    if (!loadPromise) {
      loadPromise = import(THREE_URL).then((mod) => { THREE = mod; return mod; })
        .catch((err) => { loadPromise = null; throw err; });
    }
    return loadPromise;
  }

  function webglAvailable() {
    try {
      const c = document.createElement("canvas");
      return !!(window.WebGLRenderingContext && (c.getContext("webgl2") || c.getContext("webgl")));
    } catch (_) { return false; }
  }

  // ---------------------------------------------------------------------------
  // Geometry helpers
  // ---------------------------------------------------------------------------
  // Merge geometries into one (non-indexed); optional per-part grey "shade" as vertex colour,
  // which is multiplied by the per-instance colour (so arms / legs are darker than the cushion).
  function merge(parts, withShade) {
    const list = parts.map(p => {
      const g = p.geo.index ? p.geo.toNonIndexed() : p.geo;
      if (!g.attributes.normal) g.computeVertexNormals();
      return { g, shade: p.shade == null ? 1 : p.shade };
    });
    const total = list.reduce((n, p) => n + p.g.attributes.position.count, 0);
    const pos = new Float32Array(total * 3);
    const nor = new Float32Array(total * 3);
    const uv = new Float32Array(total * 2);
    const col = withShade ? new Float32Array(total * 3) : null;
    let o = 0;
    for (const { g, shade } of list) {
      const n = g.attributes.position.count;
      pos.set(g.attributes.position.array, o * 3);
      nor.set(g.attributes.normal.array, o * 3);
      if (g.attributes.uv) uv.set(g.attributes.uv.array, o * 2);
      if (col) for (let i = 0; i < n; i++) col.set([shade, shade, shade], (o + i) * 3);
      o += n;
    }
    const out = new THREE.BufferGeometry();
    out.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    out.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
    out.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    if (col) out.setAttribute("color", new THREE.BufferAttribute(col, 3));
    out.computeBoundingSphere();
    return out;
  }

  function box(w, h, d, x, y, z, rotX) {
    const g = new THREE.BoxGeometry(w, h, d);
    if (rotX) g.rotateX(rotX);
    g.translate(x, y, z);
    return g;
  }

  // Vertical wall quad from (x0,z0) to (x1,z1), y0..y1, UVs in metres / tile
  function wallGeo(x0, z0, x1, z1, y0, y1, tile) {
    const len = Math.hypot(x1 - x0, z1 - z0);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute([
      x0, y0, z0, x1, y0, z1, x1, y1, z1,
      x0, y0, z0, x1, y1, z1, x0, y1, z0
    ], 3));
    const u = len / tile, v = (y1 - y0) / tile, v0 = y0 / tile;
    g.setAttribute("uv", new THREE.Float32BufferAttribute([
      0, v0, u, v0, u, v0 + v, 0, v0, u, v0 + v, 0, v0 + v
    ], 2));
    g.computeVertexNormals();
    return g;
  }

  // Seat facing -z (toward the stage); origin = floor under the seat centre
  function seatGeometry() {
    return merge([
      { geo: box(0.44, 0.11, 0.44, 0, 0.44, -0.03), shade: 1 },                   // cushion
      { geo: box(0.44, 0.62, 0.08, 0, 0.79, 0.2, 0.12), shade: 1 },               // backrest (front, padded)
      { geo: box(0.46, 0.64, 0.05, 0, 0.78, 0.265, 0.12), shade: 0.62 },          // rear shell (darker, as seen from behind)
      { geo: box(0.4, 0.1, 0.13, 0, 1.11, 0.25, 0.12), shade: 1.15 },             // rolled top of the back
      { geo: box(0.05, 0.06, 0.4, -0.255, 0.63, 0.0), shade: 0.45 },               // arm L
      { geo: box(0.05, 0.06, 0.4, 0.255, 0.63, 0.0), shade: 0.45 },                // arm R
      { geo: box(0.05, 0.24, 0.06, -0.255, 0.5, 0.15), shade: 0.4 },               // arm posts
      { geo: box(0.05, 0.24, 0.06, 0.255, 0.5, 0.15), shade: 0.4 },
      { geo: box(0.1, 0.38, 0.28, 0, 0.19, 0.08), shade: 0.22 }                    // pedestal
    ], true);
  }

  // A seated spectator (shown on reserved seats, to judge sightlines over heads)
  function personGeometry() {
    const torso = new THREE.CapsuleGeometry(0.17, 0.3, 4, 10);
    torso.scale(1.15, 1, 0.75);
    torso.translate(0, 0.82, 0.1);
    const head = new THREE.SphereGeometry(0.095, 14, 10);
    head.scale(1, 1.18, 1.08);
    head.translate(0, 1.25, 0.05);
    return merge([{ geo: torso, shade: 1 }, { geo: head, shade: 1.9 }], true);
  }

  function brickTexture() {
    const c = document.createElement("canvas");
    c.width = c.height = 512;
    const g = c.getContext("2d");
    g.fillStyle = "#8a6c5c";              // light mortar
    g.fillRect(0, 0, 512, 512);
    const bw = 64, bh = 24, rows = Math.round(512 / bh);
    const rh = 512 / rows;
    for (let r = 0; r < rows; r++) {
      const off = r % 2 ? bw / 2 : 0;
      for (let x = -bw; x < 512 + bw; x += bw) {
        const l = 33 + Math.random() * 14;  // orange-red brick, as in the new design
        g.fillStyle = `hsl(${12 + Math.random() * 9}, ${50 + Math.random() * 16}%, ${l}%)`;
        g.fillRect(x + off + 2, r * rh + 2, bw - 4, rh - 4);
      }
    }
    for (let i = 0; i < 1400; i++) {   // weathering speckles (the photos show worn bricks)
      g.fillStyle = Math.random() < 0.5 ? "rgba(255,240,220,0.18)" : "rgba(0,0,0,0.18)";
      g.fillRect(Math.random() * 512, Math.random() * 512, 1 + Math.random() * 3, 1 + Math.random() * 2);
    }
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    return t;
  }

  // Warm wood planks (stage floor and ceiling panels); grain runs along u
  function woodTexture(repeatU, repeatV) {
    const c = document.createElement("canvas");
    c.width = c.height = 512;
    const g = c.getContext("2d");
    const planks = 8, ph = 512 / planks;
    for (let i = 0; i < planks; i++) {
      const l = 34 + Math.random() * 12;
      g.fillStyle = `hsl(${24 + Math.random() * 8}, ${48 + Math.random() * 12}%, ${l}%)`;
      g.fillRect(0, i * ph, 512, ph);
      for (let k = 0; k < 26; k++) {          // grain lines
        const y = i * ph + Math.random() * ph;
        g.strokeStyle = Math.random() < 0.5 ? "rgba(60,30,10,0.22)" : "rgba(255,220,170,0.12)";
        g.lineWidth = 0.6 + Math.random() * 1.4;
        g.beginPath();
        g.moveTo(0, y);
        g.bezierCurveTo(170, y + (Math.random() - 0.5) * 6, 340, y + (Math.random() - 0.5) * 6, 512, y);
        g.stroke();
      }
      g.fillStyle = "rgba(30,15,5,0.55)";      // plank seam
      g.fillRect(0, i * ph, 512, 2);
      const jx = Math.random() * 512;          // butt joint
      g.fillRect(jx, i * ph, 2, ph);
    }
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repeatU || 1, repeatV || 1);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    return t;
  }

  // Flat horizontal wedge (fan segment) facing down, centred on (cx, y, cz);
  // angle a measured in the xz-plane from +x toward +z. UV u runs along the radius.
  function wedgeGeo(cx, cz, y, r0, r1, a0, a1, tile) {
    const pt = (r, a) => [cx + r * Math.cos(a), y, cz + r * Math.sin(a)];
    const A = pt(r0, a0), B = pt(r1, a0), C = pt(r1, a1), D = pt(r0, a1);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute([...A, ...B, ...C, ...A, ...C, ...D], 3));
    const w0 = (a1 - a0) * r0 / tile, w1 = (a1 - a0) * r1 / tile;
    const ua = r0 / tile, ub = r1 / tile;
    g.setAttribute("uv", new THREE.Float32BufferAttribute([
      ua, 0, ub, 0, ub, w1, ua, 0, ub, w1, ua, w0
    ], 2));
    g.computeVertexNormals();
    return g;
  }

  const lambert = (color, extra) => new THREE.MeshLambertMaterial(Object.assign({ color }, extra || {}));

  // ---------------------------------------------------------------------------
  // Scene
  // ---------------------------------------------------------------------------
  function buildScene() {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("tabindex", "0");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "Vue 3D de la scène depuis la place choisie. Flèches : changer de place, R : recentrer.");
    root.insertBefore(canvas, root.firstChild);

    const mobile = window.matchMedia("(max-width: 768px), (pointer: coarse)").matches;
    renderer = new THREE.WebGLRenderer({ canvas, antialias: !mobile || window.devicePixelRatio < 2, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, mobile ? 1.5 : 2));
    renderer.setClearColor(0x0b0706, 1);

    scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0x1a0f0c, 35, 70);
    camera = new THREE.PerspectiveCamera(60, 1, 0.05, 120);
    camera.rotation.order = "YXZ";
    cam.pos = new THREE.Vector3();

    // Lights: warm ceiling light like in the photos
    scene.add(new THREE.HemisphereLight(0xffe3d2, 0x40302c, 1.05));
    const key = new THREE.DirectionalLight(0xfff1e0, 0.9);
    key.position.set(4, 14, 8);
    scene.add(key);
    const stageLight = new THREE.DirectionalLight(0xffd9b0, 0.45);
    stageLight.position.set(0, 9, 14);
    stageLight.target.position.set(0, 0, -2);
    scene.add(stageLight, stageLight.target);

    const V = VENUE;
    const rows = ROW_ORDER.length;
    const rowR = (i) => V.frontRadius + i * V.rowDepth;
    const rowY = (i) => i * V.rise;
    const half = V.rowDepth / 2;
    const span = 1.2;                              // tiers run into the side walls
    const lastR = rowR(rows - 1) + half;
    const rearZ = lastR + 1.6;
    const ceilY = rowY(rows - 1) + 5.0;

    // ---- Floor in front of the stage
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), lambert(COLORS.floor));
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0, 0, 10);
    scene.add(floor);

    // ---- Raked tiers: treads + risers (two draw calls)
    const treads = [], risers = [], aisles = [];
    for (let i = 0; i < rows; i++) {
      const r = rowR(i), y = rowY(i);
      const inner = i === 0 ? r - half - 0.6 : r - half;
      const outer = i === rows - 1 ? rearZ + 3 : r + half;
      const ring = new THREE.RingGeometry(inner, outer, 72, 1, -Math.PI / 2 - span, span * 2);
      ring.rotateX(-Math.PI / 2);
      ring.translate(0, y + 0.002, 0);
      treads.push({ geo: ring });
      if (i > 0) {
        const cyl = new THREE.CylinderGeometry(inner, inner, V.rise, 72, 1, true, -span, span * 2);
        cyl.translate(0, y - V.rise / 2, 0);
        risers.push({ geo: cyl });
      }
      // grey stair aisles between the blocks (as in the photos)
      for (const ax of aisleXs()) {
        const th = ((ax - CENTER_X_2D) / SEAT_PITCH) * V.seatWidth / r;
        const step = box(1.0, 0.04, V.rowDepth - 0.04, 0, y + 0.02, 0);
        step.rotateY(th);
        step.translate(r * Math.sin(th), 0, r * Math.cos(th));
        aisles.push({ geo: step });
      }
    }
    scene.add(new THREE.Mesh(merge(treads), lambert(COLORS.tread)));
    scene.add(new THREE.Mesh(merge(risers), lambert(COLORS.riser, { side: THREE.DoubleSide })));
    scene.add(new THREE.Mesh(merge(aisles), lambert(COLORS.aisle)));

    // ---- Stage: empty curved wooden platform (semicircle + rectangle up to the back wall)
    const stageTopMat = lambert(COLORS.stage, { map: woodTexture(3, 3) });
    const stageBackMat = lambert(COLORS.stage, { map: woodTexture(3, 1.2) });
    const edgeMat = lambert(COLORS.stageEdge, { map: woodTexture(10, 0.25) });
    const semi = new THREE.Mesh(new THREE.CylinderGeometry(V.stage.radius, V.stage.radius, V.stage.height, 64, 1, false, -Math.PI / 2, Math.PI), [
      edgeMat, stageTopMat, stageTopMat
    ]);
    semi.position.set(0, V.stage.height / 2, V.stage.z);
    scene.add(semi);
    const back = new THREE.Mesh(new THREE.BoxGeometry(V.stage.radius * 2, V.stage.height, V.stage.z - V.backWallZ), stageBackMat);
    back.position.set(0, V.stage.height / 2, (V.stage.z + V.backWallZ) / 2);
    scene.add(back);
    // small wooden steps on each side of the stage
    const stepMat = lambert(COLORS.stageEdge, { map: woodTexture(2, 1) });
    for (const sx of [-1, 1]) {
      for (let k = 0; k < 2; k++) {
        const h = V.stage.height * (k + 1) / 3;
        const st = new THREE.Mesh(new THREE.BoxGeometry(1.1, h, 0.35), stepMat);
        st.position.set(sx * (V.stage.radius + 0.175 + (1 - k) * 0.35), h / 2, (V.stage.z + V.backWallZ) / 2);
        st.rotation.y = Math.PI / 2;
        scene.add(st);
      }
    }

    // ---- Walls (brick), following the outline of the hall
    const brick = brickTexture();
    const brickMat = new THREE.MeshLambertMaterial({ map: brick, side: THREE.DoubleSide });
    const bw = 12.5;                      // half-width of the back (screen) wall
    const P1 = { x: 9.6, z: 4 };          // angled walls with doors either side of the stage
    const P2 = { x: 16.2, z: rearZ };     // side walls follow the ends of the rows
    const walls = [
      wallGeo(-bw, V.backWallZ, bw, V.backWallZ, 0, ceilY + 0.3, 2),
      wallGeo(bw, V.backWallZ, P1.x, P1.z, 0, ceilY + 0.3, 2),
      wallGeo(-bw, V.backWallZ, -P1.x, P1.z, 0, ceilY + 0.3, 2),
      wallGeo(P1.x, P1.z, P2.x, P2.z, 0, ceilY + 0.3, 2),
      wallGeo(-P1.x, P1.z, -P2.x, P2.z, 0, ceilY + 0.3, 2),
      wallGeo(-P2.x, P2.z, P2.x, P2.z, 0, ceilY + 0.3, 2)
    ].map(geo => ({ geo }));
    scene.add(new THREE.Mesh(merge(walls), brickMat));

    // ---- Ceiling (new design): wooden panels fanning out from above the stage,
    // separated by white beams that carry LED light strips, inside a white border.
    // Lit from below by the strips, so the materials are partly emissive.
    const fanC = { x: 0, z: V.backWallZ };            // fan centre: middle of the screen wall
    const fanR0 = 2.2, fanR1 = 34;
    const fanA0 = 0.12, fanA1 = Math.PI - 0.12;       // angles toward the audience (+z)
    const nPanels = 9;
    const woodTex = woodTexture(1, 1);
    const woodMat = lambert(COLORS.ceilingWood, { map: woodTex, emissive: 0xc07840, emissiveMap: woodTex, side: THREE.DoubleSide });
    const wedges = [];
    const da = (fanA1 - fanA0) / nPanels;
    for (let k = 0; k < nPanels; k++) {
      const a0 = fanA0 + k * da, a1 = fanA0 + (k + 1) * da;    // contiguous; the beams cover the joints
      // panels sit slightly higher than the beams (recessed coffers)
      wedges.push({ geo: wedgeGeo(fanC.x, fanC.z, ceilY + 0.25, fanR0, fanR1, a0, a1, 3) });
    }
    scene.add(new THREE.Mesh(merge(wedges), woodMat));

    const beamMat = lambert(COLORS.beam, { emissive: 0xb8b2aa });
    const beams = [], strips = [];
    for (let k = 0; k <= nPanels; k++) {
      const a = fanA0 + k * da;
      const len = fanR1 - fanR0, mid = (fanR0 + fanR1) / 2;
      const b = box(0.5, 0.3, len, 0, 0, 0);
      b.rotateY(Math.atan2(Math.cos(a), Math.sin(a)));
      b.translate(fanC.x + Math.cos(a) * mid, ceilY + 0.1, fanC.z + Math.sin(a) * mid);
      beams.push({ geo: b });
      const s = box(0.1, 0.03, len, 0, 0, 0);
      s.rotateY(Math.atan2(Math.cos(a), Math.sin(a)));
      s.translate(fanC.x + Math.cos(a) * mid, ceilY - 0.06, fanC.z + Math.sin(a) * mid);
      strips.push({ geo: s });
    }
    // flat white soffit above the stage (the hub of the fan) and a white border band around the hall
    const hub = new THREE.CircleGeometry(fanR0 + 0.3, 40, 0, Math.PI);
    hub.rotateX(Math.PI / 2);
    hub.translate(fanC.x, ceilY, fanC.z);
    beams.push({ geo: hub });
    const borderY = ceilY - 0.35;
    beams.push({ geo: box(bw * 2, 0.7, 1.8, 0, borderY, V.backWallZ + 0.9) });            // above the screen
    for (const sx of [-1, 1]) {
      const sideLen = Math.hypot(P2.x - P1.x, P2.z - P1.z);
      const sb = box(1.6, 0.7, sideLen, 0, 0, 0);
      sb.rotateY(Math.atan2(P2.x - P1.x, P2.z - P1.z) * sx);
      sb.translate(sx * ((P1.x + P2.x) / 2 - 0.8), borderY, (P1.z + P2.z) / 2);
      beams.push({ geo: sb });
      const ang = box(1.6, 0.7, Math.hypot(P1.x - bw, P1.z - V.backWallZ), 0, 0, 0);
      ang.rotateY(Math.atan2(P1.x - bw, P1.z - V.backWallZ) * sx);
      ang.translate(sx * ((bw + P1.x) / 2 - 0.8), borderY, (V.backWallZ + P1.z) / 2);
      beams.push({ geo: ang });
    }
    beams.push({ geo: box(P2.x * 2, 0.7, 1.6, 0, borderY, rearZ - 0.8) });
    scene.add(new THREE.Mesh(merge(beams), beamMat));
    // LED strips along the beams + round downlights in the border
    const lightMat = new THREE.MeshBasicMaterial({ color: COLORS.light });
    for (let i = 0; i < 9; i++) {
      const dl = new THREE.CylinderGeometry(0.09, 0.09, 0.03, 12);
      dl.translate(-bw + 1.4 + i * (bw * 2 - 2.8) / 8, borderY - 0.36, V.backWallZ + 0.9);
      strips.push({ geo: dl });
    }
    scene.add(new THREE.Mesh(merge(strips), lightMat));

    // ---- Wall details: row of small vents high on the brick, warm wall sconces
    const ventMat = lambert(0xb9b4ad);
    const sconceMat = new THREE.MeshBasicMaterial({ color: 0xffe2b0 });
    const vents = [], sconces = [];
    const wallRuns = [
      { a: { x: -bw, z: V.backWallZ }, b: { x: bw, z: V.backWallZ }, skip: sc => Math.abs(sc) < V.screen.width / 2 + 0.6 },
      { a: { x: bw, z: V.backWallZ }, b: P1 }, { a: { x: -bw, z: V.backWallZ }, b: { x: -P1.x, z: P1.z } },
      { a: P1, b: P2 }, { a: { x: -P1.x, z: P1.z }, b: { x: -P2.x, z: P2.z } }
    ];
    for (const run of wallRuns) {
      const dx = run.b.x - run.a.x, dz = run.b.z - run.a.z, len = Math.hypot(dx, dz);
      // inward normal: toward the hall centre line / audience
      let nx = -dz / len, nz = dx / len;
      const mx = (run.a.x + run.b.x) / 2, mz = (run.a.z + run.b.z) / 2;
      if (nx * (0 - mx) + nz * (8 - mz) < 0) { nx = -nx; nz = -nz; }
      const rot = Math.atan2(nx, nz);
      const count = Math.max(1, Math.floor(len / 2.4));
      for (let i = 0; i < count; i++) {
        const t = (i + 0.5) / count;
        const x = run.a.x + dx * t, z = run.a.z + dz * t;
        if (run.skip && run.skip(x)) continue;
        const v = box(0.9, 0.35, 0.05, 0, 0, 0);
        v.rotateY(rot);
        v.translate(x + nx * 0.03, ceilY - 1.6, z + nz * 0.03);
        vents.push({ geo: v });
        if (i % 2 === 0) {
          const sl = box(0.14, 0.32, 0.12, 0, 0, 0);
          sl.rotateY(rot);
          sl.translate(x + nx * 0.07, ceilY - 3.4, z + nz * 0.07);
          sconces.push({ geo: sl });
        }
      }
    }
    scene.add(new THREE.Mesh(merge(vents), ventMat));
    scene.add(new THREE.Mesh(merge(sconces), sconceMat));

    // ---- Screen with the THEATRO INSAT logo (photo/new background) + projector
    const sc = V.screen;
    const screenMat = new THREE.MeshBasicMaterial({ color: 0xdedede });
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(sc.width, sc.height), screenMat);
    screen.position.set(0, sc.bottom + sc.height / 2, V.backWallZ + 0.06);
    scene.add(screen);
    new THREE.TextureLoader().load(SCREEN_IMAGE, (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      const aspect = sc.width / sc.height;            // crop the square image to the screen ratio
      tex.repeat.set(1, 1 / aspect);
      tex.offset.set(0, (1 - 1 / aspect) / 2);
      screenMat.map = tex;
      screenMat.color.set(0xf2f2f2);
      screenMat.needsUpdate = true;
      dirty = true;
    });
    const frame = new THREE.Mesh(new THREE.BoxGeometry(sc.width + 0.3, sc.height + 0.3, 0.04), lambert(0x2a2422));
    frame.position.set(0, sc.bottom + sc.height / 2, V.backWallZ + 0.03);
    scene.add(frame);
    const proj = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.18, 0.4), lambert(0xd8d8d8));
    proj.position.set(0.4, sc.bottom + sc.height - 0.6, V.backWallZ + 1.8);
    scene.add(proj);
    const rod = new THREE.Mesh(new THREE.BoxGeometry(0.04, ceilY - (sc.bottom + sc.height - 0.6), 0.04), lambert(0x222222));
    rod.position.set(0.4, (ceilY + sc.bottom + sc.height - 0.6) / 2, V.backWallZ + 1.8);
    scene.add(rod);

    // ---- Doors and speakers on the brick walls
    const doorMat = lambert(COLORS.door);
    for (const sx of [-1, 1]) {
      const d = new THREE.Mesh(new THREE.BoxGeometry(1.5, 2.4, 0.08), doorMat);
      d.position.set(sx * 4.6, V.stage.height + 1.2, V.backWallZ + 0.05);
      scene.add(d);
      // door on the angled wall
      const ang = Math.atan2(P1.z - V.backWallZ, P1.x - bw);
      const ad = new THREE.Mesh(new THREE.BoxGeometry(1.7, 2.4, 0.08), doorMat);
      const t = 0.45;
      ad.position.set(sx * (bw + (P1.x - bw) * t), 1.2, V.backWallZ + (P1.z - V.backWallZ) * t);
      ad.rotation.y = sx > 0 ? -ang : Math.PI + ang;
      ad.translateZ(0.06 * (sx > 0 ? 1 : -1));
      scene.add(ad);
      const spk = new THREE.Mesh(new THREE.BoxGeometry(1.0, 1.4, 0.6), lambert(COLORS.speaker));
      spk.position.set(sx * 8.2, 5.4, V.backWallZ + 0.35);
      scene.add(spk);
    }

    // ---- Seats (instanced) + spectators on reserved seats (instanced)
    const n = ALL_SEATS.length;
    seatMesh = new THREE.InstancedMesh(seatGeometry(), new THREE.MeshLambertMaterial({ vertexColors: true }), n);
    peopleMesh = new THREE.InstancedMesh(personGeometry(), new THREE.MeshLambertMaterial({ vertexColors: true }), n);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(1, 1, 1), p = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const color = new THREE.Color();
    ALL_SEATS.forEach((seat, i) => {
      seatIndex.set(seat.id, i);
      q.setFromAxisAngle(up, seat.p3.theta);
      p.set(seat.p3.x, seat.p3.floorY, seat.p3.z);
      m.compose(p, q, s);
      seatMesh.setMatrixAt(i, m);
      peopleMesh.setMatrixAt(i, m);
      seatMesh.setColorAt(i, color.set(COLORS.seat));
      peopleMesh.setColorAt(i, color.set(COLORS.people[i % COLORS.people.length]));
    });
    seatMesh.frustumCulled = false;   // instances span the whole hall
    peopleMesh.frustumCulled = false;
    scene.add(seatMesh, peopleMesh);
    refreshAll();

    bindInput(canvas);
    // the panel changes size (window resize, drawer animation): keep the canvas matched
    if (window.ResizeObserver) new ResizeObserver(onResize).observe(root);
    else window.addEventListener("resize", onResize);
    onResize();
  }

  function aisleXs() {
    // 2D x of the two aisles between the left/centre and centre/right blocks
    const lEnd = BLOCKS[0].startX + BLOCK_WIDTH, cStart = BLOCKS[1].startX;
    const cEnd = BLOCKS[1].startX + BLOCK_WIDTH, rStart = BLOCKS[2].startX;
    return [(lEnd + cStart) / 2, (cEnd + rStart) / 2];
  }

  // ---------------------------------------------------------------------------
  // Seat colours & spectators
  // ---------------------------------------------------------------------------
  const tmpColor = { c: null };

  function paintSeat(id) {
    if (!seatMesh) return;
    const i = seatIndex.get(id);
    if (i == null) return;
    const seat = SEAT_META[id];
    const reserved = (workingStatuses[id] || "available") !== "available";
    const c = tmpColor.c || (tmpColor.c = new THREE.Color());
    if (id === currentId) c.set(COLORS.seatCurrent);
    else if (reserved) c.set(COLORS.seatReserved);
    else c.set(COLORS.seat);
    seatMesh.setColorAt(i, c);
    seatMesh.instanceColor.needsUpdate = true;

    // spectator: visible on reserved seats (never on the seat you are sitting in)
    const m = new THREE.Matrix4();
    if (showPeople && reserved && id !== currentId) {
      m.compose(
        new THREE.Vector3(seat.p3.x, seat.p3.floorY, seat.p3.z),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), seat.p3.theta),
        new THREE.Vector3(1, 1, 1)
      );
    } else {
      m.makeScale(0, 0, 0);
    }
    peopleMesh.setMatrixAt(i, m);
    peopleMesh.instanceMatrix.needsUpdate = true;
    dirty = true;
  }

  function refreshAll() {
    if (seatMesh) for (const seat of ALL_SEATS) paintSeat(seat.id);
    if (currentId) updateInfo();
  }

  function refreshSeat(id) {
    paintSeat(id);
    if (id === currentId) updateInfo();
  }

  // ---------------------------------------------------------------------------
  // Camera: the eye sits in the chosen seat (its row gives the height and the
  // distance, its column the angle), looking at the performers on the stage.
  // ---------------------------------------------------------------------------
  function poseForSeat(seat) {
    const p3 = seat.p3;
    // eye slightly behind the seat centre (head against the backrest)
    const back = 0.08;
    const pos = { x: p3.x + Math.sin(p3.theta) * back, y: p3.eyeY, z: p3.z + Math.cos(p3.theta) * back };
    return Object.assign(pos, lookAngles(pos, VENUE.focus));
  }

  function lookAngles(from, to) {
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
    return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) };
  }

  function establishingPose() {
    // high at the back of the hall, like the reference photo
    const rear = VENUE.frontRadius + (ROW_ORDER.length - 1) * VENUE.rowDepth + 1.2;
    const pos = { x: 0, y: (ROW_ORDER.length - 1) * VENUE.rise + 3.2, z: rear };
    return Object.assign(pos, lookAngles(pos, { x: 0, y: 1.6, z: -2 }));
  }

  function currentPose() {
    return { x: cam.pos.x, y: cam.pos.y, z: cam.pos.z, yaw: cam.baseYaw, pitch: cam.basePitch };
  }

  function flyTo(target, dur) {
    if (REDUCED_MOTION || !dur) {
      cam.pos.set(target.x, target.y, target.z);
      cam.baseYaw = target.yaw;
      cam.basePitch = target.pitch;
      flight = null;
      dirty = true;
      return;
    }
    flight = { from: currentPose(), to: target, t0: performance.now(), dur };
    dirty = true;
  }

  // flight time grows with the distance travelled, so short hops stay snappy and long ones smooth
  function flightTime(target) {
    const d = Math.hypot(cam.pos.x - target.x, cam.pos.y - target.y, cam.pos.z - target.z);
    return Math.round(Math.min(1400, Math.max(520, 420 + d * 70)));
  }

  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const lerpAngle = (a, b, t) => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * t;

  function onResize() {
    if (!renderer) return;
    const w = root.clientWidth, h = root.clientHeight;
    if (!w || !h) return;                       // drawer closed / panel hidden: keep the last size
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    applyFov();
    dirty = true;
  }

  function applyFov() {
    const hf = (H_FOV * Math.PI / 180) * cam.zoom;
    let vf = 2 * Math.atan(Math.tan(hf / 2) / camera.aspect) * 180 / Math.PI;
    vf = Math.min(92 * cam.zoom, Math.max(22, vf));
    camera.fov = vf;
    camera.updateProjectionMatrix();
  }

  function frameLoop(t) {
    rafId = requestAnimationFrame(frameLoop);
    const dt = Math.min(0.05, (t - (lastT || t)) / 1000);
    lastT = t;
    let moving = false;

    if (flight) {
      const k = Math.min(1, (t - flight.t0) / flight.dur);
      const e = ease(k);
      const a = flight.from, b = flight.to;
      // slight arc upward so the camera does not cut through rows
      const lift = Math.sin(Math.PI * e) * Math.min(1.2, Math.hypot(a.x - b.x, a.z - b.z) * 0.15);
      cam.pos.set(a.x + (b.x - a.x) * e, a.y + (b.y - a.y) * e + lift, a.z + (b.z - a.z) * e);
      cam.baseYaw = lerpAngle(a.yaw, b.yaw, e);
      cam.basePitch = a.pitch + (b.pitch - a.pitch) * e;
      if (k >= 1) flight = null;
      moving = true;
    }

    const s = 1 - Math.exp(-dt * 11);
    const step = (cur, target) => {
      const d = target - cur;
      if (Math.abs(d) > 1e-4) { moving = true; return cur + d * s; }
      return target;
    };
    cam.offYaw = step(cam.offYaw, cam.tOffYaw);
    cam.offPitch = step(cam.offPitch, cam.tOffPitch);
    const z = step(cam.zoom, cam.tZoom);
    if (z !== cam.zoom) { cam.zoom = z; applyFov(); }

    if (moving || dirty) {
      camera.position.copy(cam.pos);
      camera.rotation.set(cam.basePitch + cam.offPitch, cam.baseYaw + cam.offYaw, 0);
      renderer.render(scene, camera);
      dirty = false;
    }
  }

  // Render only while the panel is on screen and the tab is visible
  function updateLoop() {
    const run = sceneReady && inView && !document.hidden;
    if (run && !rafId) { lastT = 0; dirty = true; rafId = requestAnimationFrame(frameLoop); }
    else if (!run && rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }

  // ---------------------------------------------------------------------------
  // Input: drag to look, Ctrl + wheel / pinch to zoom, keys (when the panel has focus)
  // ---------------------------------------------------------------------------
  function bindInput(canvas) {
    const pointers = new Map();
    let pinch0 = 0, zoom0 = 1;

    canvas.addEventListener("pointerdown", (e) => {
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinch0 = Math.hypot(a.x - b.x, a.y - b.y);
        zoom0 = cam.tZoom;
      }
      dismissHint();
    });

    canvas.addEventListener("pointermove", (e) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const cur = { x: e.clientX, y: e.clientY };
      pointers.set(e.pointerId, cur);
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch0 > 0 && d > 0) setZoom(zoom0 * pinch0 / d);
        return;
      }
      // "grab the world": dragging right turns the head left
      const k = 0.0042 * cam.zoom * (e.pointerType === "touch" ? 1.25 : 1);
      cam.tOffYaw = clamp(cam.tOffYaw + (cur.x - prev.x) * k, -YAW_LIMIT, YAW_LIMIT);
      cam.tOffPitch = clamp(cam.tOffPitch + (cur.y - prev.y) * k, -PITCH_DOWN, PITCH_UP);
    });

    const end = (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch0 = 0;
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("dblclick", recenter);

    // the panel sits in a scrolling page: plain wheel scrolls, Ctrl + wheel (trackpad pinch) zooms
    canvas.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(cam.tZoom * (e.deltaY > 0 ? 1.08 : 1 / 1.08));
      dismissHint();
    }, { passive: false });
  }

  panel.addEventListener("keydown", (e) => {
    if (photoPanel.classList.contains("show")) {
      if (e.key === "Escape") { e.preventDefault(); photoPanel.classList.remove("show"); }
      return;
    }
    const map = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "front", ArrowDown: "back" };
    if (e.key === "Escape") { e.preventDefault(); close(true); }
    else if (map[e.key] && currentId) { e.preventDefault(); move(map[e.key]); }
    else if (e.key === "r" || e.key === "R") recenter();
    else if (e.key === "p" || e.key === "P") togglePeople();
    else if (e.key === "+" || e.key === "=") setZoom(cam.tZoom / 1.12);
    else if (e.key === "-") setZoom(cam.tZoom * 1.12);
  });

  // Escape closes the drawer even when focus is elsewhere
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && drawerMQ.matches && panel.classList.contains("open") && !panel.contains(e.target)) close(true);
  });

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function setZoom(z) { cam.tZoom = clamp(z, 0.4, 1); }

  function recenter() {
    cam.tOffYaw = 0;
    cam.tOffPitch = 0;
    cam.tZoom = 1;
  }

  function dismissHint() {
    clearTimeout(hintTimer);
    hint.classList.add("gone");
  }

  // ---------------------------------------------------------------------------
  // Seat navigation
  // ---------------------------------------------------------------------------
  function neighbour(id, dir) {
    const seat = SEAT_META[id];
    if (!seat) return null;
    const row = SEATS_BY_ROW[seat.row];
    const i = row.indexOf(seat);
    if (dir === "left") return row[i - 1] || null;
    if (dir === "right") return row[i + 1] || null;
    const ri = ROW_ORDER.indexOf(seat.row);               // A (back) … O (front)
    const targetRow = ROW_ORDER[dir === "front" ? ri + 1 : ri - 1];
    if (!targetRow) return null;
    // physically closest seat in that row (by angle around the stage)
    return SEATS_BY_ROW[targetRow].reduce((best, c) =>
      Math.abs(c.p3.theta - seat.p3.theta) < Math.abs(best.p3.theta - seat.p3.theta) ? c : best);
  }

  function move(dir) {
    const next = neighbour(currentId, dir);
    if (next) open(next.id);
  }

  // Selects the seat at once (map highlight + info card), even while Three.js is still loading
  function selectSeat(id) {
    const prev = currentId;
    currentId = id;
    if (prev && prev !== id) refreshSeat(prev);
    refreshSeat(id);
    setPovSelection(id);
    updateInfo();
    panel.classList.add("has-seat");
    idle.classList.add("hide");
  }

  // ---------------------------------------------------------------------------
  // Info card (above / below the 3D view)
  // ---------------------------------------------------------------------------
  function updateInfo() {
    const seat = SEAT_META[currentId];
    if (!seat) return;
    const reserved = (workingStatuses[currentId] || "available") !== "available";
    $("povTitle").textContent = `Place ${seatLabel(seat)}`;
    $("povSub").textContent = `Rangée ${seat.row} • Place ${seat.number} • ${seat.section}`;
    const chips = [
      `<span class="pov-chip ${reserved ? "block" : "avail"}">${reserved ? "Réservée" : "Disponible"}</span>`,
      `<span class="pov-chip price">${priceText(seat)}</span>`
    ];
    $("povChips").innerHTML = chips.join("");
    $("povView").innerHTML = `Vue <span class="tt-stars">${starString(seat.view)}</span> <b>${fmtRating(seat.view)}</b>`;
    $("povDist").textContent = `${seat.dist.toFixed(1).replace(".", ",")} m`;
    $("povAngle").textContent = `${Math.round(seat.offAxis)}°`;
    $("povHeight").textContent = `+${seat.p3.floorY.toFixed(1).replace(".", ",")} m`;
    $("povAccess").textContent = accessText(seat);
    const tgl = $("povToggleSeat");
    const btn = povSeatButton(currentId);
    tgl.disabled = !!btn.disabled;
    tgl.textContent = btn.text;
    tgl.className = "btn " + btn.cls;
    $("povLeft").disabled = !neighbour(currentId, "left");
    $("povRight").disabled = !neighbour(currentId, "right");
    $("povFront").disabled = !neighbour(currentId, "front");
    $("povBack").disabled = !neighbour(currentId, "back");
  }

  function clearInfo() {
    $("povTitle").textContent = "Vue depuis votre place";
    $("povSub").textContent = "Choisissez une place sur le plan";
    $("povChips").innerHTML = "";
    $("povView").innerHTML = "";
    $("povDist").textContent = "—";
    $("povAngle").textContent = "—";
    $("povHeight").textContent = "—";
    $("povAccess").textContent = "";
    $("povToggleSeat").disabled = true;
    ["povLeft", "povRight", "povFront", "povBack"].forEach(id => { $(id).disabled = true; });
  }

  // ---------------------------------------------------------------------------
  // People toggle, photo, buttons
  // ---------------------------------------------------------------------------
  function togglePeople() {
    showPeople = !showPeople;
    peopleBtn.classList.toggle("on", showPeople);
    peopleBtn.setAttribute("aria-pressed", showPeople ? "true" : "false");
    refreshAll();
    showToast(showPeople ? "Public affiché sur les places réservées" : "Public masqué");
  }

  $("povClose").addEventListener("click", () => close(true));
  backdrop.addEventListener("click", () => close(true));
  $("povLeft").addEventListener("click", () => move("left"));
  $("povRight").addEventListener("click", () => move("right"));
  $("povFront").addEventListener("click", () => move("front"));
  $("povBack").addEventListener("click", () => move("back"));
  $("povRecenter").addEventListener("click", recenter);
  peopleBtn.addEventListener("click", togglePeople);
  $("povToggleSeat").addEventListener("click", () => {
    if (!currentId) return;
    toggleSeatFromPov(currentId);
    updateInfo();
  });
  $("povPhotoBtn").addEventListener("click", () => {
    const img = $("povPhotoImg");
    if (!img.getAttribute("src")) img.src = REAL_PHOTO;
    photoPanel.classList.add("show");
  });
  photoPanel.addEventListener("click", () => photoPanel.classList.remove("show"));

  // ---------------------------------------------------------------------------
  // Scene loading (lazy: when the panel first comes on screen, or on the first click)
  // ---------------------------------------------------------------------------
  function ensureScene() {
    if (sceneReady) return Promise.resolve(true);
    if (scenePromise) return scenePromise;
    loader.classList.remove("hide");
    loaderText.textContent = "Chargement de la vue 3D…";
    if (!webglAvailable()) {
      loaderText.textContent = "Ce navigateur ne permet pas l’affichage 3D (WebGL désactivé).";
      return Promise.resolve(false);
    }
    scenePromise = loadThree().then(() => {
      buildScene();
      sceneReady = true;
      cam.offYaw = cam.tOffYaw = 0;
      cam.offPitch = cam.tOffPitch = 0;
      cam.zoom = cam.tZoom = 1;
      applyFov();
      flyTo(establishingPose(), 0);
      loader.classList.add("hide");
      updateLoop();
      return true;
    }).catch((err) => {
      console.error(err);
      scenePromise = null;            // the next click tries again
      loaderText.textContent = "Impossible de charger la vue 3D (connexion internet ?). Touchez une place pour réessayer.";
      return false;
    });
    return scenePromise;
  }

  // ---------------------------------------------------------------------------
  // Open / close
  // ---------------------------------------------------------------------------
  function isDrawer() { return drawerMQ.matches; }

  function showPanel() {
    if (panel.classList.contains("open")) return;
    lastFocus = document.activeElement;
    panel.classList.add("open");
    if (isDrawer()) {
      panel.setAttribute("aria-hidden", "false");
      backdrop.classList.add("show");
      document.documentElement.classList.add("pov-drawer-open");
      setTimeout(() => { if (panel.classList.contains("open")) $("povClose").focus({ preventScroll: true }); }, 60);
    }
  }

  function hidePanel() {
    panel.classList.remove("open");
    backdrop.classList.remove("show");
    document.documentElement.classList.remove("pov-drawer-open");
    if (isDrawer()) panel.setAttribute("aria-hidden", "true");
  }

  async function open(seatId) {
    if (!SEAT_META[seatId]) return;
    const fromSeat = !!currentId && sceneReady;
    showPanel();
    selectSeat(seatId);
    const ok = await ensureScene();
    if (!ok || currentId !== seatId) return;        // another seat was chosen meanwhile
    cam.tOffYaw = 0;
    cam.tOffPitch = 0;
    if (!fromSeat) cam.tZoom = 1;
    const target = poseForSeat(SEAT_META[seatId]);
    flyTo(target, fromSeat ? flightTime(target) : 1300);   // first seat: glide down from the back of the hall
    if (!fromSeat) {
      hint.classList.remove("gone");
      clearTimeout(hintTimer);
      hintTimer = setTimeout(dismissHint, 4200);
    }
    checkVisible();
  }

  // Clears the seat: the panel goes back to the overview of the hall (desktop) or the drawer closes
  function close(restoreFocus) {
    const id = currentId;
    const wasOpen = panel.classList.contains("open");
    if (!id && !wasOpen) return;
    currentId = null;
    if (id) refreshSeat(id);
    setPovSelection(null);
    photoPanel.classList.remove("show");
    dismissHint();
    clearInfo();
    panel.classList.remove("has-seat");
    idle.classList.remove("hide");
    if (sceneReady) flyTo(establishingPose(), REDUCED_MOTION ? 0 : 900);
    const drawer = isDrawer();
    hidePanel();
    scheduleCheck();
    if (typeof onPovClosed === "function") onPovClosed(id, restoreFocus);
    if (drawer && restoreFocus && !id && lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
  }

  // Desktop ↔ drawer switch (window resized / rotated): reset the drawer state cleanly
  drawerMQ.addEventListener("change", () => {
    if (isDrawer()) {
      panel.setAttribute("aria-hidden", panel.classList.contains("open") ? "false" : "true");
      if (panel.classList.contains("open")) {
        backdrop.classList.add("show");
        document.documentElement.classList.add("pov-drawer-open");
      }
    } else {
      panel.removeAttribute("aria-hidden");
      backdrop.classList.remove("show");
      document.documentElement.classList.remove("pov-drawer-open");
    }
  });
  if (isDrawer()) panel.setAttribute("aria-hidden", "true");

  // Lazy start + pause when off screen. The panel's position is measured directly
  // (on scroll / resize / layout changes) as well as through an IntersectionObserver,
  // so the 3D hall always starts when the panel comes into view.
  const MARGIN = 200;
  function checkVisible() {
    const r = root.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    inView = r.width > 0 && r.height > 0 && r.bottom > -MARGIN && r.top < vh + MARGIN && r.right > 0 && r.left < vw &&
             getComputedStyle(panel).visibility !== "hidden";
    // on desktop the panel is always there: load the hall as soon as it comes into view
    if (inView && !sceneReady && !isDrawer()) ensureScene();
    updateLoop();
  }
  let visTick = 0;
  const scheduleCheck = () => {
    if (visTick) return;
    visTick = setTimeout(() => { visTick = 0; checkVisible(); }, 80);
  };
  window.addEventListener("scroll", scheduleCheck, { passive: true });
  window.addEventListener("resize", scheduleCheck);
  panel.addEventListener("transitionend", scheduleCheck);
  if (window.IntersectionObserver) new IntersectionObserver(scheduleCheck, { rootMargin: MARGIN + "px 0px" }).observe(root);
  if (window.ResizeObserver) new ResizeObserver(scheduleCheck).observe(document.body);
  document.addEventListener("visibilitychange", updateLoop);
  scheduleCheck();
  // safety net until the hall is loaded: one cheap position check per second
  const lazyPoll = setInterval(() => { if (sceneReady) clearInterval(lazyPoll); else if (!document.hidden) checkVisible(); }, 1000);
  clearInfo();

  window.POV = {
    open,
    close,
    isOpen: () => !!currentId,
    preload: () => { loadThree().catch(() => {}); },
    refreshSeat,
    refreshAll
  };
})();
