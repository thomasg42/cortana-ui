(() => {
  'use strict';

  const COLORS = [
    0xffc42e, 0xff6a32, 0x5edbff, 0xc989ff,
    0x65f2a5, 0xff78c7, 0x8da2ff, 0xffef9d,
    0x55efe7, 0xff5252, 0x95e85f, 0xd6a85f,
    0x7bd0ff, 0xe4e9ff, 0xb6ff57, 0xff9e72,
  ];
  const STAR_COLOR = new THREE.Color(0xffc42e);
  let graphData = null;
  // The Halo itself is built once and kept: a vault change rebuilds only the
  // layer of stars, dust, links and arc names that rides on it, so the ring
  // never blinks, never loses its spin and never re-bakes its terrain.
  let galaxy = null;
  let haloWorld = null;
  let points = null;           // one star per note
  let dust = null;             // one grain per other file
  let clouds = new Map();      // area -> its floating cloud of stars
  let linkLines = null;        // short wikilinks, drawn along the terrain
  let focusLinks = null;       // every link of the star under the pointer, through the interior
  let focusLinkFor = -1;
  let focusMarker = null;      // the note open in Obsidian right now
  let dataObjects = [];        // what buildGalaxy put on the spinner, disposed on the next build
  let lastArcs = null;
  let linksByNode = new Map();
  let nodePositions = [];
  let nodeColors = null;
  let baseColors = [];
  let raycaster = null;
  let pointer = new THREE.Vector2();
  let hovered = null;
  let activeNode = null;
  let targetCamera = new THREE.Vector3(0, 0, 10.5);
  let lookTarget = new THREE.Vector3(0, 0.2, 0);
  let targetLook = new THREE.Vector3(0, 0.2, 0);

  /* One camera model for the whole Galaxy: a look point, a direction and a
     distance. Zoom only ever changes the distance, so scrolling out undoes a
     scroll in exactly — and every zoom-out ends with the Halo centered again,
     because past the home distance the drilled-in anchor is released and the
     ring is the frame once more. HOME_LOOK moves sideways on wide screens
     (updateHomeFrame) so the ring sits clear of Master Chief's panel. */
  const HOME_LOOK = new THREE.Vector3(0, .1, 0);
  const HOME_OFFSET = new THREE.Vector3(0, .2, 10.5);
  const HOME_DIR = HOME_OFFSET.clone().normalize();
  const HOME_DIST = HOME_OFFSET.length();
  const MIN_DIST = 1.7;
  const MAX_DIST = 17;
  let focusAnchor = null;
  let zoomDist = HOME_DIST;
  let dragging = false;
  let dragStart = { x: 0, y: 0 };
  let rotationStart = { x: 0, y: 0 };
  let lastInteraction = Date.now();
  let booted = false;
  let galaxyBackdrop = null;

  /* Ring motion (2026-12-23). Chief can put a hand on the Halo and turn it
     back and forth like a wheel (the point he grabbed follows the pointer),
     fling it and watch it coast down, or drag open space to tip and turn the
     whole view, which coasts too. Arrow keys nudge both. Everything moves by
     the clock, not by the frame, so a 120 Hz screen matches a 60 Hz one. */
  const SPIN_IDLE = .036;          // rad/s: the ring's own slow turn at rest
  const SPIN_MAX = 2.6;            // rad/s: the hardest fling
  const SPIN_COAST_S = 1.6;        // a fling fades with this time constant
  const ORBIT_IDLE = .0204;        // rad/s: the view's slow drift once idle
  const ORBIT_COAST_S = .9;
  const TILT_LIMIT = 1.15;         // how far the view tips over the ring
  const clampTilt = (x) => Math.max(-TILT_LIMIT, Math.min(TILT_LIMIT, x));
  let dragMode = null;             // 'spin' (a hand on the ring) or 'orbit' (dragging space)
  let spinGrab = null;             // the grabbed point, in the ring's own frame
  let spinVel = 0;                 // rad/s from a fling, on top of the idle turn
  let orbitVel = { x: 0, y: 0 };   // rad/s from a fling of the view
  let motionSamples = [];          // the last moments of a drag, for its release speed
  let spinIdleFrom = 0;            // the idle turn eases back in from here
  let lastTickAt = 0;

  const hash = (s) => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  };
  const rand = (seed) => {
    const x = Math.sin(seed * 999.91) * 43758.5453;
    return x - Math.floor(x);
  };
  // Mulberry32 — the dust needs thousands of draws per seed, which the sin()
  // hash above repeats on at that volume.
  const prng = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const cssHex = (hex) => `#${hex.toString(16).padStart(6, '0')}`;
  // The Ring's own dimensions: the vault is laid out ON it, so the layout and
  // the geometry must agree.
  const RING_R = 5.82, RING_BAND = .98;
  const HULL = .14, WALL_IN = .1, WALL_LIP = .028;
  const clampDist = (d) => Math.max(MIN_DIST, Math.min(MAX_DIST, d));
  // Shader clock: seconds since load. Date.now() itself is far too large for
  // a GPU float to tick smoothly.
  const T0 = Date.now();
  const now = () => (Date.now() - T0) / 1000;

  function applyFraming() {
    if (!focusAnchor) {
      targetLook.copy(HOME_LOOK);
      targetCamera.copy(HOME_LOOK).addScaledVector(HOME_DIR, zoomDist);
      return;
    }
    const span = HOME_DIST - focusAnchor.dist;
    const t = span > .05 ? Math.max(0, Math.min(1, (zoomDist - focusAnchor.dist) / span)) : 1;
    const look = focusAnchor.look.clone().lerp(HOME_LOOK, t);
    const dir = focusAnchor.dir.clone().lerp(HOME_DIR, t).normalize();
    targetLook.copy(look);
    targetCamera.copy(look).addScaledVector(dir, zoomDist);
    // Fully zoomed back out — hand the frame back to the Halo.
    if (t >= 1) focusAnchor = null;
  }

  function focusOn(worldPoint, offset) {
    const framing = offset.lengthSq() > 1e-6 ? offset.clone() : HOME_OFFSET.clone();
    focusAnchor = {
      look: worldPoint.clone(),
      dir: framing.clone().normalize(),
      dist: Math.min(clampDist(framing.length()), HOME_DIST - .6),
    };
    zoomDist = focusAnchor.dist;
    // A ring or view still coasting from a fling would carry the framed star
    // straight out of shot.
    spinVel = 0;
    orbitVel = { x: 0, y: 0 };
    applyFraming();
    lastInteraction = Date.now();
  }

  function goHome() {
    focusAnchor = null;
    zoomDist = HOME_DIST;
    applyFraming();
    lastInteraction = Date.now();
  }

  // Wide screens park Master Chief on the right; slide the ring's home frame
  // left so his motto and the ring never overlap. Phones keep it centred.
  function updateHomeFrame() {
    const w = window.innerWidth || 0;
    HOME_LOOK.x = w >= 1100 ? Math.min(1.15, .55 + (w - 1100) / 900) : 0;
    if (!focusAnchor && window.cortanaGalaxyActive) applyFraming();
  }

  function buildChrome() {
    galaxyBackdrop = document.createElement('div');
    galaxyBackdrop.id = 'galaxyBackdrop';
    galaxyBackdrop.setAttribute('aria-hidden', 'true');
    document.body.prepend(galaxyBackdrop);

    const view = document.createElement('div');
    view.id = 'viewSwitch';
    view.innerHTML = '<button class="viewBtn" data-view="core">Core</button><button class="viewBtn" data-view="galaxy">Galaxy</button>';
    document.body.appendChild(view);

    const meta = document.createElement('div');
    meta.id = 'galaxyMeta';
    meta.setAttribute('role', 'status');
    meta.setAttribute('aria-live', 'polite');
    meta.textContent = 'Indexing FGA-Brain…';
    document.body.appendChild(meta);
    meta.addEventListener('click', (e) => {
      const btn = e.target.closest('.gmFocus');
      if (!btn || !graphData) return;
      const node = graphData.nodes.find((n) => n.path === btn.dataset.path);
      if (node) flyToNode(node);
    });

    const rail = document.createElement('div');
    rail.id = 'dayRail';
    document.body.appendChild(rail);

    const legend = document.createElement('div');
    legend.id = 'galaxyLegend';
    legend.innerHTML = '<button type="button" class="legendToggle" aria-controls="legendChips"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 8l4-4 4 4"/></svg><span>Color key</span><b></b></button><div id="legendChips"></div>';
    document.body.appendChild(legend);
    setLegendOpen(localStorage.getItem('cortana-legend') === 'open', false);

    const hint = document.createElement('div');
    hint.id = 'galaxyHint';
    hint.textContent = 'drag the ring to spin it  ·  drag space to turn the view  ·  scroll to travel  ·  select a star to open its note  ·  Folders to zoom into the vault';
    document.body.appendChild(hint);

    const source = document.createElement('aside');
    source.id = 'sourceCard';
    source.innerHTML = '<div class="sourceEyebrow">Source node</div><div class="sourceTitle"></div><div class="sourcePath"></div><div class="sourceExcerpt"></div><div class="sourceActions"><button data-action="open">Open note</button><button data-action="context">+ Context</button></div>';
    document.body.appendChild(source);

    const drilldown = document.createElement('aside');
    drilldown.id = 'topicDrilldown';
    document.body.appendChild(drilldown);
    drilldown.addEventListener('click', handleDrilldownClick);

    view.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-view]');
      if (btn) setView(btn.dataset.view);
    });
    source.querySelector('[data-action="open"]').addEventListener('click', () => activeNode && !activeNode.redacted && openFile(activeNode.path));
    source.querySelector('[data-action="context"]').addEventListener('click', () => {
      if (activeNode && !activeNode.redacted && !contextFiles.includes(activeNode.path)) { contextFiles.push(activeNode.path); renderChips(); }
      source.classList.remove('open');
    });
    legend.addEventListener('click', (e) => {
      if (e.target.closest('.legendToggle')) { setLegendOpen(!legend.classList.contains('open')); return; }
      if (e.target.closest('[data-folders]')) { openFolder(''); return; }
      const item = e.target.closest('[data-group]');
      if (item) zoomToGroup(item.dataset.group);
    });
    renderDayRail();
    setInterval(renderDayRail, 60 * 1000);
    setInterval(renderHud, 10 * 1000);      // keeps "last save 2m ago" honest
  }

  /* The colour key folds down to one pill so it never owns the screen. Up
     arrow opens every topic, down arrow puts them all away; the last choice
     is remembered on this device. */
  function setLegendOpen(open, persist = true) {
    const legend = document.getElementById('galaxyLegend');
    const toggle = legend && legend.querySelector('.legendToggle');
    if (!toggle) return;
    legend.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Hide the color key' : 'Show the color key');
    toggle.title = open ? 'Hide the color key' : 'Show the color key';
    if (persist) localStorage.setItem('cortana-legend', open ? 'open' : 'closed');
  }

  function renderDayRail() {
    const blocks = [
      [8, '8:00', 'Ground'], [8.25, '8:15', 'Jog'], [9.5, '9:30', 'Revenue'],
      [13, '1:00', 'Build'], [15, '3:00', 'Learn'], [17, '5:00', 'People'], [19, '7:00', 'Off'],
    ];
    const now = new Date();
    const hour = now.getHours() + now.getMinutes() / 60;
    let active = 0;
    blocks.forEach((b, i) => { if (hour >= b[0]) active = i; });
    const rail = document.getElementById('dayRail');
    rail.innerHTML = blocks.map((b, i) => `<div class="dayBlock ${i < active ? 'done' : ''} ${i === active ? 'active' : ''}"><span class="dt">${b[1]}</span>${b[2]}</div>`).join('');
  }

  /* The Halo's surface comes only from the Gemini pictures (below). Until they
     load, or if they cannot, the ring shows plain material colours: no drawn surface. */

  const SURFACE_VERT = `
varying vec3 vPos;
varying vec2 vUv;
void main() {
  vPos = position;
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

  /* The Halo in Gemini pictures (plan H1, gemini/prepare.py -> assets/halo/).
     The inner surface is split into segments, each sampling its own slice of
     the joined day picture (alpha = the water matte cut out of it) and of
     Gemini's night edit; clouds and hull plating repeat around the ring. The
     shaders only light, shadow and animate those pictures: sunlight with the
     moving terminator, wall and far-ring shadows, drifting clouds with their
     shadows, sun glint on the water, the night lights, haze and the blinking
     of the hull's own running lights. */
  const SEG_VERT = `
uniform float uSegStart;
uniform float uSegLen;
varying vec3 vPos;
varying vec2 vUv;
varying float vRingU;
void main() {
  vPos = position;
  vUv = uv;
  vRingU = uSegStart + uv.x * uSegLen;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
  const PICTURE_TERRAIN_FRAG = `
uniform sampler2D uLand;
uniform sampler2D uNight;
uniform sampler2D uCloudA;
uniform sampler2D uCloudB;
uniform vec2 uCloudRep;
uniform float uLandGain;
uniform float uNightGain;
uniform vec3 uSunObj;
uniform vec3 uCamObj;
uniform float uTime;
uniform float uR;
uniform float uBand;
uniform float uWallIn;
uniform float uCirc;
varying vec3 vPos;
varying vec2 vUv;
varying float vRingU;
float ringShade(vec3 p, vec3 L) {
  float s = 1.0;
  float a = dot(L.xz, L.xz);
  if (a > 1e-4) {
    float t = -2.0 * dot(p.xz, L.xz) / a;
    if (t > 0.0) {
      float yExit = p.y + t * L.y;
      s *= smoothstep(uBand * 0.5 - 0.03, uBand * 0.5 + 0.08, abs(yExit));
    }
  }
  if (abs(L.y) > 1e-3) {
    float yWall = L.y > 0.0 ? uBand * 0.5 : -uBand * 0.5;
    float t = (yWall - p.y) / L.y;
    if (t > 0.0) {
      float r = length(p.xz + t * L.xz);
      s *= smoothstep(-0.015, 0.015, (uR - uWallIn) - r);
    }
  }
  return s;
}
float cloudAt(float u, float v, float drift) {
  float a = texture2D(uCloudA, vec2(u * uCloudRep.x + drift, v)).r;
  float b = texture2D(uCloudB, vec2(u * uCloudRep.y - drift * 1.7 + 0.37, v)).r;
  return clamp(a + b * 0.6 * (1.0 - a), 0.0, 1.0);
}
void main() {
  vec3 N = normalize(vec3(-vPos.x, 0.0, -vPos.z));
  vec3 T = vec3(-N.z, 0.0, N.x);
  vec3 B = vec3(0.0, 1.0, 0.0);
  vec3 L = normalize(uSunObj);
  vec3 toCam = uCamObj - vPos;
  vec3 V = toCam / max(length(toCam), 1e-4);

  vec4 A = texture2D(uLand, vUv);
  vec3 albedo = pow(A.rgb, vec3(2.2)) * uLandGain;
  float water = A.a;
  vec3 lights = pow(texture2D(uNight, vUv).rgb, vec3(2.2)) * uNightGain;

  float drift = uTime * 0.0032;
  float cloud = cloudAt(vRingU, vUv.y, drift);

  float NdLg = dot(N, L);
  float shade = ringShade(vPos, L);
  float day = smoothstep(-0.04, 0.12, NdLg) * shade;
  vec2 off = vec2(dot(L, T) / uCirc, dot(L, B) / uBand) * (0.02 / max(NdLg, 0.18));
  float cloudShade = 1.0 - 0.62 * cloudAt(vRingU + off.x, vUv.y + off.y, drift);

  vec3 sunCol = vec3(1.0, 0.95, 0.86) * 3.1;
  vec3 skyCol = vec3(0.30, 0.50, 0.85);
  float diff = max(NdLg, 0.0);
  vec3 col = albedo * (sunCol * diff * day * cloudShade + skyCol * (0.035 + 0.2 * day));

  vec3 H = normalize(L + V);
  float nh = max(dot(N, H), 0.0);
  float glint = pow(nh, 240.0) * 2.4 + pow(nh, 26.0) * 0.1;
  col += sunCol * glint * water * day * cloudShade * (1.0 - cloud);

  vec3 cloudCol = sunCol * (0.5 * max(NdLg, 0.0) + 0.07) * day + skyCol * 0.05 + vec3(0.008);
  col = mix(col, cloudCol, cloud * 0.9);

  float nightF = 1.0 - smoothstep(0.0, 0.3, day);
  col += lights * 2.6 * (1.0 - cloud * 0.85) * nightF;

  float fres = pow(1.0 - max(dot(N, V), 0.0), 5.0);
  float edge = smoothstep(0.6, 1.0, abs(vPos.y) / (uBand * 0.5));
  float hazeAmt = clamp(fres * 0.75 + edge * edge * 0.3, 0.0, 0.85) * (0.25 + 0.75 * day);
  vec3 hazeCol = skyCol * (0.1 + 1.5 * day) + sunCol * 0.04 * day;
  col = mix(col, hazeCol, hazeAmt);

  float q = NdLg / 0.07;
  col += vec3(1.0, 0.42, 0.16) * exp(-q * q) * shade * 0.07;

  col = vec3(1.0) - exp(-col * 1.12);
  gl_FragColor = vec4(pow(col, vec3(1.0 / 2.2)), 1.0);
}
`;
  const PICTURE_HULL_FRAG = `
uniform sampler2D uHull;
uniform float uHullRep;
uniform vec3 uSunObj;
uniform vec3 uCamObj;
uniform float uTime;
varying vec3 vPos;
varying vec2 vUv;
void main() {
  vec3 N = normalize(vec3(vPos.x, 0.0, vPos.z));
  vec3 L = normalize(uSunObj);
  vec3 V = normalize(uCamObj - vPos);
  vec2 huv = vec2(vUv.x * uHullRep, vUv.y);
  vec3 s = texture2D(uHull, huv).rgb;
  vec3 base = pow(s, vec3(2.2));
  float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));
  float glow = smoothstep(0.16, 0.38, s.b - s.r) * smoothstep(0.42, 0.75, s.b);

  float NdL = max(dot(N, L), 0.0);
  vec3 H = normalize(L + V);
  float spec = pow(max(dot(N, H), 0.0), 48.0) * (0.12 + 0.6 * lum);
  vec3 sunCol = vec3(1.0, 0.95, 0.86) * 3.1;
  float fres = pow(1.0 - max(dot(N, V), 0.0), 4.0);
  vec3 Rf = reflect(-V, N);
  vec3 env = mix(vec3(0.012, 0.016, 0.024), vec3(0.09, 0.12, 0.17), clamp(Rf.y * 0.5 + 0.5, 0.0, 1.0));
  vec3 col = base * (sunCol * NdL * 0.85 + vec3(0.045, 0.055, 0.07));
  col += sunCol * spec * NdL;
  col += env * (0.2 + 0.8 * fres) * 0.55;
  float blink = 0.55 + 0.45 * sin(uTime * 1.6 + floor(vUv.x * uHullRep * 48.0) * 0.41);
  col += vec3(0.32, 0.72, 1.0) * glow * blink * 1.4;

  col = vec3(1.0) - exp(-col * 1.12);
  gl_FragColor = vec4(pow(col, vec3(1.0 / 2.2)), 1.0);
}
`;

  // Stars: a hot white core in the area's colour, a soft glow, a slow
  // twinkle, a size that grows with how connected the note is, and an
  // expanding ring when the note was just written. aFrom + uMorph glide the
  // whole field to its new layout after a live vault change.
  const BEACON_VERT = `
attribute float aSize;
attribute float aSeed;
attribute float aBirth;
attribute vec3 aFrom;
uniform float uTime;
uniform float uMorph;
uniform float uScale;
uniform float uMaxPx;
varying vec3 vCol;
varying float vPulse;
void main() {
  vec3 p = mix(aFrom, position, uMorph);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  float age = uTime - aBirth;
  vPulse = (age >= 0.0 && age < 7.0) ? 1.0 - age / 7.0 : 0.0;
  float tw = 0.86 + 0.14 * sin(uTime * (0.9 + aSeed * 1.7) + aSeed * 37.0);
  vCol = color;
  float size = aSize * tw * (1.0 + 2.6 * vPulse);
  gl_PointSize = clamp(size * uScale / max(0.05, -mv.z), 1.0, uMaxPx);
  gl_Position = projectionMatrix * mv;
}
`;
  const BEACON_FRAG = `
varying vec3 vCol;
varying float vPulse;
void main() {
  vec2 c = gl_PointCoord - vec2(0.5);
  float d = length(c) * 2.0;
  if (d > 1.0) discard;
  float core = 1.0 - smoothstep(0.0, 0.28, d);
  float glow = exp(-d * d * 6.5);
  float ringR = (1.0 - vPulse) * 0.92;
  float ring = vPulse > 0.0 ? (1.0 - smoothstep(0.0, 0.08, abs(d - ringR))) * vPulse : 0.0;
  vec3 col = mix(vCol, vec3(1.0), core * 0.75);
  float a = clamp(glow * 0.9 + core + ring * 1.2, 0.0, 1.0);
  gl_FragColor = vec4(col * (1.0 + ring * 0.8), a);
}
`;
  const DUST_VERT = `
attribute vec3 aFrom;
attribute float aSeed;
uniform float uTime;
uniform float uMorph;
uniform float uScale;
uniform float uMaxPx;
varying vec3 vCol;
varying float vTw;
void main() {
  vec3 p = mix(aFrom, position, uMorph);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vCol = color;
  vTw = 0.7 + 0.3 * sin(uTime * (0.6 + aSeed) + aSeed * 61.0);
  gl_PointSize = clamp(0.034 * uScale / max(0.05, -mv.z), 1.0, uMaxPx);
  gl_Position = projectionMatrix * mv;
}
`;
  const DUST_FRAG = `
uniform float uOpacity;
varying vec3 vCol;
varying float vTw;
void main() {
  float d = length(gl_PointCoord - vec2(0.5)) * 2.0;
  if (d > 1.0) discard;
  gl_FragColor = vec4(vCol, exp(-d * d * 5.0) * uOpacity * vTw);
}
`;
  // Links: aT runs 0→1 along each curve. Static terrain arcs fade at their
  // ends; focus links carry a pulse flowing from the selected star outward.
  const LINK_VERT = `
attribute float aT;
varying vec3 vCol;
varying float vT;
void main() {
  vCol = color;
  vT = aT;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
  const LINK_FRAG = `
uniform float uTime;
uniform float uOpacity;
uniform float uFlow;
varying vec3 vCol;
varying float vT;
void main() {
  float ends = smoothstep(0.0, 0.14, vT) * smoothstep(0.0, 0.14, 1.0 - vT);
  float flow = 0.45 + 0.55 * sin(vT * 18.0 - uTime * 3.2);
  float a = uOpacity * mix(0.35 + 0.65 * ends, flow, uFlow);
  gl_FragColor = vec4(vCol, a);
}
`;

  // Where the sun sits, as seen from the home camera (world space). It is
  // pinned to the ring's frame at build time, so dragging the Galaxy turns
  // the light with the ring and the terminator stays where the eye expects.
  const SUN_WORLD = new THREE.Vector3(-.62, .48, .62).normalize();
  const SUN_RING = new THREE.Vector3();
  const ringUniforms = {
    uSunObj: { value: new THREE.Vector3(0, 1, 0) },
    uCamObj: { value: new THREE.Vector3(0, 0, 10) },
    uTime: { value: 0 },
  };
  const mats = {};

  function buildMaterials() {
    if (mats.beacon) return;
    const shared = (extra) => Object.assign({}, ringUniforms, extra);
    // Plain colours until the Gemini pictures arrive (or if they never do).
    mats.terrain = new THREE.MeshPhongMaterial({ color: 0x1d3a52, emissive: 0x050b10, shininess: 18, side: THREE.BackSide });
    mats.hull = new THREE.MeshPhongMaterial({ color: 0x3a434c, emissive: 0x080c10, specular: 0x8aa0b4, shininess: 50 });
    const pointUniforms = () => shared({ uMorph: { value: 1 }, uScale: { value: 400 }, uMaxPx: { value: 72 } });
    mats.beacon = new THREE.ShaderMaterial({
      vertexShader: BEACON_VERT, fragmentShader: BEACON_FRAG, uniforms: pointUniforms(),
      vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    mats.dust = new THREE.ShaderMaterial({
      vertexShader: DUST_VERT, fragmentShader: DUST_FRAG,
      uniforms: Object.assign(pointUniforms(), { uOpacity: { value: .55 } }),
      vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    mats.links = new THREE.ShaderMaterial({
      vertexShader: LINK_VERT, fragmentShader: LINK_FRAG,
      uniforms: shared({ uOpacity: { value: LINK_OPACITY }, uFlow: { value: 0 } }),
      vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    mats.focus = new THREE.ShaderMaterial({
      vertexShader: LINK_VERT, fragmentShader: LINK_FRAG,
      uniforms: shared({ uOpacity: { value: .9 }, uFlow: { value: 1 } }),
      vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
  }

  /* The Gemini pictures. assets/halo/manifest.json (written by
     gemini/prepare.py) names a desktop and a half-size phone set; phones and
     small GPUs take the phone set. Until the pictures exist (the manifest is
     missing) the ring keeps the interim GPU-drawn surface above. */
  const HALO_PICTURES = 'assets/halo/';
  let haloPictures = null;          // null until asked; then { state: 'loading' | 'ready' | 'none' }

  function loadHaloPictures() {
    if (haloPictures || !haloWorld || typeof renderer === 'undefined' || !renderer) return;
    haloPictures = { state: 'loading' };
    const caps = renderer.capabilities || {};
    const small = Math.min(window.innerWidth || 0, window.innerHeight || 0) < 700 || (caps.maxTextureSize || 4096) < 4096;
    const aniso = caps.getMaxAnisotropy ? Math.min(8, caps.getMaxAnisotropy()) : 1;
    fetch(`${HALO_PICTURES}manifest.json`, { cache: 'no-cache' })
      .then((res) => (res.ok ? res.json() : null))
      .then((m) => {
        const set = m && m.sets && (m.sets[small ? 'mobile' : 'desktop'] || m.sets.desktop);
        if (!set || !Array.isArray(set.land) || set.land.length !== m.segments) { haloPictures.state = 'none'; return null; }
        const loader = new THREE.TextureLoader();
        const one = (file, repeat) => new Promise((resolve, reject) => {
          loader.load(`${HALO_PICTURES}${file}?v=${encodeURIComponent(m.version || '')}`, (tex) => {
            tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
            tex.wrapT = THREE.ClampToEdgeWrapping;
            tex.anisotropy = aniso;
            tex.needsUpdate = true;
            resolve(tex);
          }, undefined, () => reject(new Error(`could not load ${file}`)));
        });
        return Promise.all([
          Promise.all(set.land.map((f) => one(f, false))),
          Promise.all(set.night.map((f) => one(f, false))),
          Promise.all(set.clouds.map((f) => one(f, true))),
          one(set.hull, true),
          one(set.wall, true),
        ]).then(([land, night, clouds, hull, wall]) => {
          applyHaloPictures(m, { land, night, clouds, hull, wall });
          haloPictures.state = 'ready';
        });
      })
      .catch((err) => {
        haloPictures.state = 'none';
        console.warn('Halo pictures did not load; the ring keeps its current surface.', err);
      });
  }

  function applyHaloPictures(m, tex) {
    const u = haloWorld.userData;
    const K = m.segments;
    const shared = (extra) => Object.assign({}, ringUniforms, extra);
    const cloudRep = new THREE.Vector2((m.cloudRepeat || [2, 4])[0], (m.cloudRepeat || [2, 4])[1]);
    u.pictureSegments = [];
    for (let k = 0; k < K; k++) {
      const mat = new THREE.ShaderMaterial({
        vertexShader: SEG_VERT, fragmentShader: PICTURE_TERRAIN_FRAG, side: THREE.BackSide,
        uniforms: shared({
          uLand: { value: tex.land[k] }, uNight: { value: tex.night[k] },
          uCloudA: { value: tex.clouds[0] }, uCloudB: { value: tex.clouds[1] }, uCloudRep: { value: cloudRep },
          uLandGain: { value: m.landGain || 1 }, uNightGain: { value: m.nightGain || 1 },
          uSegStart: { value: k / K }, uSegLen: { value: 1 / K },
          uR: { value: RING_R }, uBand: { value: RING_BAND }, uWallIn: { value: WALL_IN },
          uCirc: { value: Math.PI * 2 * RING_R },
        }),
      });
      const geo = new THREE.CylinderGeometry(RING_R, RING_R, RING_BAND, Math.ceil(768 / K), 1, true, k * Math.PI * 2 / K, Math.PI * 2 / K);
      const seg = new THREE.Mesh(geo, mat);
      u.spinner.add(seg);
      u.pictureSegments.push(seg);
    }
    u.terrain.visible = false;         // the interim GPU-drawn surface steps aside
    u.hull.material = new THREE.ShaderMaterial({
      vertexShader: SURFACE_VERT, fragmentShader: PICTURE_HULL_FRAG,
      uniforms: shared({ uHull: { value: tex.hull }, uHullRep: { value: m.hullRepeat || 5 } }),
    });
    tex.wall.repeat.set(m.wallRepeat || 18, 1);
    u.wallFace.map = tex.wall;
    u.wallFace.color.set(0xffffff);
    u.wallFace.emissive.set(0x05080b);
    u.wallFace.needsUpdate = true;
    // The backdrop picture carries the stars now; the drawn dot field goes.
  }

  /* The Ring itself: terrain inside, plated hull outside, retaining walls
     with a real lip rising from the terrain's edges, and quiet structural
     ribs. Everything rides the spinner, which turns around the ring's axis. */
  function buildHaloWorld() {
    buildMaterials();
    const ring = new THREE.Group();
    const tilt = new THREE.Group();
    tilt.rotation.x = Math.PI / 2;
    const spinner = new THREE.Group();
    tilt.add(spinner);
    ring.add(tilt);

    const R = RING_R, BAND = RING_BAND, SEGMENTS = 768;
    const terrain = new THREE.Mesh(new THREE.CylinderGeometry(R, R, BAND, SEGMENTS, 1, true), mats.terrain);
    const hull = new THREE.Mesh(new THREE.CylinderGeometry(R + HULL, R + HULL, BAND + WALL_LIP * 2, SEGMENTS, 1, true), mats.hull);
    spinner.add(terrain, hull);

    const wallMat = new THREE.MeshPhongMaterial({
      color: 0x2c353e, emissive: 0x0a1016, specular: 0x9fb4c6, shininess: 60, side: THREE.DoubleSide,
    });
    // The wall faces get their own material so the Gemini plating can go on
    // them alone; the thin lip keeps plain metal. Their UVs run around the
    // ring (u) and across the wall (v), so a plating picture can repeat.
    const wallFace = wallMat.clone();
    const wallGeo = new THREE.RingGeometry(R - WALL_IN, R + HULL + .012, SEGMENTS, 1);
    const wallUv = wallGeo.attributes.uv;
    for (let j = 0, n = 0; j <= 1; j++) for (let i = 0; i <= SEGMENTS; i++, n++) wallUv.setXY(n, i / SEGMENTS, j);
    wallUv.needsUpdate = true;
    const lipGeo = new THREE.CylinderGeometry(R - WALL_IN, R - WALL_IN, WALL_LIP, SEGMENTS, 1, true);
    for (const side of [1, -1]) {
      for (const lift of [0, WALL_LIP]) {
        const wall = new THREE.Mesh(wallGeo, wallFace);
        wall.rotation.x = -Math.PI / 2;
        wall.position.y = side * (BAND / 2 + lift);
        spinner.add(wall);
      }
      const lip = new THREE.Mesh(lipGeo, wallMat);
      lip.position.y = side * (BAND / 2 + WALL_LIP / 2);
      spinner.add(lip);
    }

    const RIBS = 48;
    const ribGeo = new THREE.BoxGeometry(.028, BAND + WALL_LIP * 2 + .02, .05);
    const ribMat = new THREE.MeshPhongMaterial({ color: 0x222a31, emissive: 0x06090c, specular: 0x7f95a8, shininess: 60 });
    const ribs = new THREE.InstancedMesh(ribGeo, ribMat, RIBS);
    const rib = new THREE.Object3D();
    for (let i = 0; i < RIBS; i++) {
      const a = i / RIBS * Math.PI * 2;
      rib.position.set(Math.cos(a) * (R + HULL + .02), 0, Math.sin(a) * (R + HULL + .02));
      rib.rotation.y = -a;
      rib.updateMatrix();
      ribs.setMatrixAt(i, rib.matrix);
    }
    ribs.instanceMatrix.needsUpdate = true;
    spinner.add(ribs);

    // The walls, lip and ribs use ordinary lit materials; this light matches
    // the sun the shaders use (its position is set once SUN_RING is known).
    const sun = new THREE.DirectionalLight(0xfff1dc, 1.55);
    const fill = new THREE.AmbientLight(0x24323f, .8);   // shadowed metal stays readable as structure
    ring.add(sun, sun.target, fill);

    focusMarker = obsidianMarker();
    spinner.add(focusMarker);

    // What a hand can grab: an invisible band a little wider than the ring,
    // so the thin ring is easy to catch with a finger.
    const grip = new THREE.Mesh(
      new THREE.CylinderGeometry(R + HULL * .5, R + HULL * .5, BAND * 1.9, 96, 1, true),
      new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, visible: false }));
    spinner.add(grip);

    ring.rotation.set(.96, .08, -.27);
    ring.position.set(0, -.15, -1.55);
    Object.assign(ring.userData, { spinner, sun, tilt, terrain, hull, grip, wallFace });
    return ring;
  }

  // The note open in Obsidian wears a slowly pulsing violet halo.
  function obsidianMarker() {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d');
    g.strokeStyle = 'rgba(255,255,255,.95)'; g.lineWidth = 7;
    g.beginPath(); g.arc(64, 64, 44, 0, Math.PI * 2); g.stroke();
    g.strokeStyle = 'rgba(255,255,255,.4)'; g.lineWidth = 3;
    g.beginPath(); g.arc(64, 64, 58, 0, Math.PI * 2); g.stroke();
    const marker = new THREE.Sprite(new THREE.SpriteMaterial({
      map: new THREE.CanvasTexture(c), color: 0xa48bff, transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending, opacity: .9,
    }));
    marker.scale.set(.3, .3, 1);
    marker.visible = false;
    return marker;
  }

  function ensureWorld() {
    if (galaxy) return;
    galaxy = new THREE.Group();
    galaxy.visible = false;
    haloWorld = buildHaloWorld();
    galaxy.add(haloWorld);
    galaxy.rotation.x = -.08;
    scene.add(galaxy);
    galaxy.updateMatrixWorld(true);
    SUN_RING.copy(SUN_WORLD).transformDirection(new THREE.Matrix4().copy(haloWorld.matrixWorld).invert());
    haloWorld.userData.sun.position.copy(SUN_RING).multiplyScalar(30);
    raycaster = new THREE.Raycaster();
    raycaster.params.Points.threshold = .13;
    // The surface comes from the tick: the Gemini pictures when they exist,
    // the interim GPU bake only when they do not.
  }

  /* The whole vault floats INSIDE the Halo. Each area of the vault (a
     top-level folder, or a wiki/ section) owns one arc of the ring, sized by
     how much is in it, and its notes float as a 3D cloud of stars in that
     arc's slice of the open interior (areaCloud). Every other file —
     canvases, PDFs, images, scraped manuals — is a faint haze of dust around
     its area's cloud. Coordinates are in the ring's spinner space, so the
     clouds turn with the ring. */
  const ringPoint = (theta, y, r) => new THREE.Vector3(Math.cos(theta) * r, y, Math.sin(theta) * r);

  function ringArcs(data) {
    const notes = new Map();
    data.nodes.forEach((n) => notes.set(n.group, (notes.get(n.group) || 0) + 1));
    const other = data.otherFiles || {};
    const groups = data.groups.length ? data.groups : [...notes.keys()];
    const weight = (g) => (notes.get(g) || 0) + Math.sqrt(other[g] || 0) * 1.5 + 3;
    const total = groups.reduce((sum, g) => sum + weight(g), 0) || 1;
    const gap = Math.min(.035, (Math.PI * 2 * .12) / Math.max(1, groups.length));
    const usable = Math.PI * 2 - gap * groups.length;
    const arcs = new Map();
    let a = 0;
    groups.forEach((g) => {
      const span = usable * weight(g) / total;
      arcs.set(g, { start: a + gap / 2, span, notes: notes.get(g) || 0, other: other[g] || 0 });
      a += span + gap;
    });
    return arcs;
  }

  /* The stars float in the ring's open interior, not on its surface: one 3D
     cloud per area, Obsidian's graph in depth. Each cloud sits inside its own
     arc's slice of the ring, somewhere between the hub and the rim and a
     little above or below the ring's plane, so the clouds stack in depth as
     the ring turns. Inside a cloud, notes of one folder gather into a knot.
     Everything is seeded by name, so a note keeps its spot between builds. */
  const CLOUD_Y = 1.35;                    // how far above/below the ring's plane a star may float
  const CLOUD_R_MIN = .9, CLOUD_R_MAX = RING_R - 1.05;
  const gauss = (seed) => (rand(seed) + rand(seed + 11) + rand(seed + 23) - 1.5) * 1.15;
  const clampTo = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function areaCloud(group, arc, count) {
    const s = hash('cloud:' + group);
    const rc = RING_R * (.36 + .3 * rand(s));
    const size = Math.min(1.2, .32 + Math.cbrt(Math.max(1, count)) * .13);
    const yc = (rand(s + 1) - .5) * 2 * (CLOUD_Y - size * .6);
    // Round clouds: an area with a narrow arc may spill a little past it rather than stand as a thin column.
    return { theta: arc.start + arc.span / 2, rc, yc, size, half: Math.min(Math.max(arc.span * .46, size * .75 / rc), size * 1.1 / rc) };
  }
  // One point of a cloud from three bell-curve offsets (angle, radius, height).
  function cloudPoint(c, ga, gr, gy, spread = 1) {
    const theta = c.theta + clampTo(ga * .5 * spread, -1, 1) * c.half;
    const r = clampTo(c.rc + gr * c.size * spread, CLOUD_R_MIN, CLOUD_R_MAX);
    const y = clampTo(c.yc + gy * c.size * .6 * spread, -CLOUD_Y, CLOUD_Y);
    return ringPoint(theta, y, r);
  }

  // A few gentle passes that nudge stars sitting almost on top of each other
  // apart, so every orb in a cloud stays its own clickable point.
  const STAR_GAP = .05;
  function spreadApart(ps) {
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
        const a = ps[i], b = ps[j];
        const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= STAR_GAP * STAR_GAP) continue;
        const d = Math.sqrt(d2) || 1e-4, push = (STAR_GAP - d) / 2 / d;
        const ux = d2 ? dx : 1e-4 * (1 + (i % 3)), uy = d2 ? dy : 1e-4 * (1 + (j % 3)), uz = d2 ? dz : 1e-4;
        a.x -= ux * push; a.y -= uy * push; a.z -= uz * push;
        b.x += ux * push; b.y += uy * push; b.z += uz * push;
        moved = true;
      }
      for (const q of ps) {                      // stay inside the interior
        const r = Math.hypot(q.x, q.z), rr = clampTo(r, CLOUD_R_MIN, CLOUD_R_MAX);
        if (rr !== r) { q.x *= rr / r; q.z *= rr / r; }
        q.y = clampTo(q.y, -CLOUD_Y, CLOUD_Y);
      }
      if (!moved) break;
    }
  }

  function layoutGraph(data, arcs) {
    const byGroup = new Map();
    data.nodes.forEach((n) => { if (!byGroup.has(n.group)) byGroup.set(n.group, []); byGroup.get(n.group).push(n); });
    const positions = new Array(data.nodes.length);
    clouds = new Map();
    for (const [group, list] of byGroup) {
      const arc = arcs.get(group);
      if (!arc) continue;
      const c = areaCloud(group, arc, list.length);
      clouds.set(group, c);
      list.forEach((node) => {
        const seed = hash(node.path);
        const fs = hash('folder:' + (node.folder || ''));
        // The folder's knot inside the cloud, then the note inside the knot.
        const ga = gauss(fs) * .7 + gauss(seed) * .6;
        const gr = gauss(fs + 3) * .55 + gauss(seed + 3) * .5;
        const gy = gauss(fs + 5) * .55 + gauss(seed + 5) * .5;
        positions[node.id] = cloudPoint(c, ga, gr, gy);
      });
      spreadApart(list.map((n) => positions[n.id]));
    }
    return positions;
  }

  /* Dust: one grain per file up to the cap. Each grain keeps the same random
     spot inside its area's arc from build to build (the generator is seeded
     by the area's name), so a live rebuild can glide every grain from where
     it was to where its arc now ends up. */
  const DUST_MAX = 30000;
  // Grains per area: one per file, or past the cap each area's fair share of
  // exactly DUST_MAX (largest remainder, so rounding never overshoots), with
  // at least one grain for every area that has files.
  function dustShares(other, arcs) {
    const groups = Object.keys(other).filter((g) => other[g] > 0 && arcs.get(g));
    const total = groups.reduce((sum, g) => sum + other[g], 0);
    const share = {};
    if (total <= DUST_MAX) { for (const g of groups) share[g] = other[g]; return share; }
    const exact = groups.map((g) => [g, other[g] * DUST_MAX / total]);
    let left = DUST_MAX;
    for (const [g, q] of exact) { share[g] = Math.floor(q); left -= share[g]; }
    exact.sort((a, b) => (b[1] % 1) - (a[1] % 1));
    for (let i = 0; left > 0 && i < exact.length; i++, left--) share[exact[i][0]] += 1;
    for (const g of groups) {
      if (share[g]) continue;
      const donor = groups.reduce((a, b) => (share[a] >= share[b] ? a : b));
      if (share[donor] > 1) { share[donor] -= 1; share[g] = 1; }
    }
    return share;
  }
  function buildDust(data, arcs, prevArcs, colorFor) {
    const share = dustShares(data.otherFiles || {}, arcs);
    if (!Object.keys(share).length) return null;
    const pos = [], from = [], col = [], seeds = [];
    for (const [group, grains] of Object.entries(share)) {
      const arc = arcs.get(group);
      const was = prevArcs && prevArcs.get(group);
      const next = prng(hash(group));
      const notes = arc.notes || 0;
      const cl = clouds.get(group) || areaCloud(group, arc, notes);
      const clw = was ? areaCloud(group, was, notes) : cl;
      // Still one grain per file, but a crowded cloud glows as a haze instead
      // of turning solid: grains dim with how tightly their cloud is packed.
      const volume = (2 * cl.half * cl.rc) * (cl.size * 3.4) * (cl.size * 2.7);
      const perUnit = grains / Math.max(.05, volume);
      const c = new THREE.Color(colorFor(group)).multiplyScalar(.55 * Math.max(.08, Math.min(1, 600 / perUnit)));
      const g3 = () => (next() + next() + next() - 1.5) * 1.15;
      for (let i = 0; i < grains; i++) {
        const ga = g3(), gr = g3(), gy = g3();
        const p = cloudPoint(cl, ga, gr, gy, 1.7);
        pos.push(p.x, p.y, p.z);
        const q = was ? cloudPoint(clw, ga, gr, gy, 1.7) : p;
        from.push(q.x, q.y, q.z);
        col.push(c.r, c.g, c.b);
        seeds.push(next());
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('aFrom', new THREE.Float32BufferAttribute(from, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute('aSeed', new THREE.Float32BufferAttribute(seeds, 1));
    const grains = new THREE.Points(geo, mats.dust);
    grains.frustumCulled = false;
    grains.userData.grains = pos.length / 3;
    return grains;
  }

  /* Wikilinks between neighbouring notes run as faint arcs through their clouds.
     Long links — across the ring — stay hidden until their star is hovered or
     selected (showFocusLinks), so the interior never fills with a web. */
  const LINK_OPACITY = .15;   // faint enough that the terrain reads through
  function buildSurfaceLinks(data) {
    const SEG = 10, MAX_DT = .55;
    const pos = [], col = [], tt = [];
    const ca = new THREE.Color(), cb = new THREE.Color();
    for (const link of data.links) {
      const a = nodePositions[link.source], b = nodePositions[link.target];
      if (!a || !b) continue;
      const ta = Math.atan2(a.z, a.x);
      let dt = Math.atan2(b.z, b.x) - ta;
      if (dt > Math.PI) dt -= Math.PI * 2; else if (dt < -Math.PI) dt += Math.PI * 2;
      if (Math.abs(dt) > MAX_DT) continue;
      const ra = Math.hypot(a.x, a.z), rb = Math.hypot(b.x, b.z);
      const lift = .03 + Math.abs(dt) * .12;
      ca.copy(baseColors[link.source] || STAR_COLOR);
      cb.copy(baseColors[link.target] || STAR_COLOR);
      let px = 0, py = 0, pz = 0;
      for (let i = 0; i <= SEG; i++) {
        const t = i / SEG;
        const th = ta + dt * t, y = a.y + (b.y - a.y) * t, r = ra + (rb - ra) * t - lift * Math.sin(Math.PI * t);
        const x = Math.cos(th) * r, z = Math.sin(th) * r;
        if (i) {
          const t0 = (i - 1) / SEG;
          pos.push(px, py, pz, x, y, z);
          col.push(ca.r + (cb.r - ca.r) * t0, ca.g + (cb.g - ca.g) * t0, ca.b + (cb.b - ca.b) * t0,
            ca.r + (cb.r - ca.r) * t, ca.g + (cb.g - ca.g) * t, ca.b + (cb.b - ca.b) * t);
          tt.push(t0, t);
        }
        px = x; py = y; pz = z;
      }
    }
    if (!pos.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute('aT', new THREE.Float32BufferAttribute(tt, 1));
    const lines = new THREE.LineSegments(geo, mats.links);
    lines.frustumCulled = false;
    return lines;
  }

  // Every link of one star: short ones hug the terrain, long ones sweep
  // through the ring's interior, all carrying a pulse away from the star.
  function showFocusLinks(nodeId) {
    if (nodeId === focusLinkFor) return;
    focusLinkFor = nodeId;
    const spinner = haloWorld && haloWorld.userData.spinner;
    if (focusLinks) {
      if (focusLinks.parent) focusLinks.parent.remove(focusLinks);
      focusLinks.geometry.dispose();
      focusLinks = null;
    }
    if (!spinner || nodeId == null || nodeId < 0 || !nodePositions[nodeId]) return;
    const others = (linksByNode.get(nodeId) || []).slice(0, 90);
    if (!others.length) return;
    const SEG = 28;
    const a = nodePositions[nodeId];
    const ca = baseColors[nodeId] || STAR_COLOR;
    const pos = [], col = [], tt = [];
    const c0 = new THREE.Color(), c1 = new THREE.Color();
    for (const id of others) {
      const b = nodePositions[id];
      if (!b) continue;
      const cb = baseColors[id] || STAR_COLOR;
      const mid = a.clone().add(b).multiplyScalar(.5);
      const pull = Math.min(.85, .12 + a.distanceTo(b) / (RING_R * 2.4));
      const ctrl = new THREE.Vector3(mid.x * (1 - pull), mid.y, mid.z * (1 - pull));
      let prev = null;
      for (let i = 0; i <= SEG; i++) {
        const t = i / SEG, u = 1 - t;
        const p = new THREE.Vector3(
          u * u * a.x + 2 * u * t * ctrl.x + t * t * b.x,
          u * u * a.y + 2 * u * t * ctrl.y + t * t * b.y,
          u * u * a.z + 2 * u * t * ctrl.z + t * t * b.z);
        if (prev) {
          const t0 = (i - 1) / SEG;
          pos.push(prev.x, prev.y, prev.z, p.x, p.y, p.z);
          c0.copy(ca).lerp(cb, t0); c1.copy(ca).lerp(cb, t);
          col.push(c0.r, c0.g, c0.b, c1.r, c1.g, c1.b);
          tt.push(t0, t);
        }
        prev = p;
      }
    }
    if (!pos.length) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute('aT', new THREE.Float32BufferAttribute(tt, 1));
    focusLinks = new THREE.LineSegments(geo, mats.focus);
    focusLinks.frustumCulled = false;
    spinner.add(focusLinks);
  }

  // One floating name per arc that is wide enough to carry it.
  function arcLabel(text, count, color) {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 112;
    const g = c.getContext('2d');
    g.font = '600 46px "Segoe UI", -apple-system, sans-serif';
    g.textAlign = 'center';
    g.fillStyle = cssHex(color);
    g.shadowColor = 'rgba(0,0,0,.85)'; g.shadowBlur = 10;
    g.fillText(String(text).toUpperCase().slice(0, 18), 256, 54);
    g.font = '400 30px "Segoe UI", -apple-system, sans-serif';
    g.fillStyle = 'rgba(220,240,255,.82)';
    g.fillText(count, 256, 98);
    const tex = new THREE.CanvasTexture(c);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, opacity: .92 }));
    sprite.scale.set(1.15, .25, 1);
    return sprite;
  }

  // Take the vault layer off the ring. The ring itself, its materials and
  // its baked surface stay.
  function disposeDataLayer() {
    for (const obj of dataObjects) {
      if (obj.parent) obj.parent.remove(obj);
      if (obj.geometry) obj.geometry.dispose();
      if (obj.isSprite && obj.material) {
        if (obj.material.map) obj.material.map.dispose();
        obj.material.dispose();
      }
    }
    dataObjects = [];
    points = dust = linkLines = null;
    focusLinkFor = -2;
    showFocusLinks(-1);
  }

  // The deployed page already carries a complete vault topology in
  // graph-data.js, so the Galaxy view never actually needs the network to
  // exist. Reaching for it here is what keeps the toggle honest when the live
  // core is unreachable.
  function staticGraphData() {
    if (typeof window.cortanaStaticGraph === 'function') {
      try { return window.cortanaStaticGraph(); } catch (_) {}
    }
    return window.CORTANA_STATIC_GRAPH || null;
  }

  // Returns true once a renderable galaxy exists. setView() calls this before
  // deciding, so tapping Galaxy can no longer land on Core in silence.
  function ensureGalaxyBuilt() {
    if (galaxy && points) return true;
    const data = staticGraphData();
    if (!data || !Array.isArray(data.nodes) || !data.nodes.length) return false;
    buildGalaxy(data);
    return !!galaxy;
  }

  const MORPH_S = 1.3;
  let morphStart = -100;

  /* Every client, and every 3D-outreach prospect, gets its own cloud. The core
     files that work under the one FGA-AIOS area; here each
     FGA-AIOS/clients/<client>/ folder and each sales-desk
     3d-site-outreach/prospects/<prospect>/ folder becomes its own area, named
     for the business (prospects marked "· prospect"), added after the existing
     areas so their colours stay put: clients first, then prospects. Only on the
     live core: the public snapshot redacts paths, so business names never appear
     on the open site. Files other than notes stay in the FGA-AIOS haze (the core
     counts them per area, not per business). */
  const BUSINESS_NAMES = {
    'birdies-fleet-service': "Birdie's Fleet Service",
    'justus-entertainment': 'JustUs Entertainment',
    'montana-mac-bbq': 'Montana Mac BBQ',
    'noodles-and-company': 'Noodles & Company',
    'fmc-gunsmithing': 'FMC Gunsmithing',
  };
  const BUSINESS_FOLDERS = [
    { re: /^FGA-AIOS\/clients\/([^/]+)\/./, suffix: '' },
    { re: /^FGA-AIOS\/forever-gold-agency\/forever-gold-ai\/operations\/sales-desk\/3d-site-outreach\/prospects\/([^/]+)\/./, suffix: ' · prospect' },
  ];
  const SMALL_WORDS = new Set(['and', 'of', 'the', 'a']);
  function businessName(slug) {
    return BUSINESS_NAMES[slug] || slug.split('-').map((w, i) => (!w ? w : i && SMALL_WORDS.has(w) ? w : w[0].toUpperCase() + w.slice(1))).join(' ');
  }
  function splitClients(data) {
    if (!data || data.publicSnapshot || !Array.isArray(data.nodes)) return data;
    const counts = Object.assign({}, data.groupCounts || {});
    const added = BUSINESS_FOLDERS.map(() => []);
    let moved = 0;
    const nodes = data.nodes.map((node) => {
      if (node.group !== 'FGA-AIOS') return node;
      const path = String(node.path || '');
      const k = BUSINESS_FOLDERS.findIndex((f) => f.re.test(path));
      if (k < 0) return node;
      const group = businessName(BUSINESS_FOLDERS[k].re.exec(path)[1]) + BUSINESS_FOLDERS[k].suffix;
      if (!added.some((a) => a.includes(group)) && !(data.groups || []).includes(group)) added[k].push(group);
      counts[group] = (counts[group] || 0) + 1;
      moved++;
      return Object.assign({}, node, { group });
    });
    if (!moved) return data;
    if (counts['FGA-AIOS'] != null) counts['FGA-AIOS'] = Math.max(0, counts['FGA-AIOS'] - moved);
    const extra = added.flatMap((a) => a.sort((x, y) => x.localeCompare(y)));
    const out = Object.assign({}, data, { nodes, groups: [...(data.groups || []), ...extra] });
    if (data.groupCounts) out.groupCounts = counts;   // otherwise the legend counts the nodes itself
    return out;
  }

  /* Lay the vault onto the ring. On a live rebuild every star that already
     existed glides from its old spot to its new one, a new note drops in from
     the ring's interior, and anything just written flashes a ring of light. */
  function buildGalaxy(data, opts = {}) {
    ensureWorld();
    data = splitClients(data);
    const spinner = haloWorld.userData.spinner;
    const prevData = graphData;
    const prevPos = new Map();
    if (prevData && nodePositions.length) {
      prevData.nodes.forEach((n) => { if (nodePositions[n.id]) prevPos.set(n.path, nodePositions[n.id]); });
    }
    const prevArcs = lastArcs;
    disposeDataLayer();
    graphData = data;
    hovered = null;
    const arcs = ringArcs(data);
    lastArcs = arcs;
    nodePositions = layoutGraph(data, arcs);

    const groupMap = new Map(data.groups.map((g, i) => [g, COLORS[i % COLORS.length]]));
    const colorFor = (g) => groupMap.get(g) ?? COLORS[0];
    const degree = new Array(data.nodes.length).fill(0);
    linksByNode = new Map();
    for (const link of data.links) {
      if (link.source == null || link.target == null) continue;
      degree[link.source] = (degree[link.source] || 0) + 1;
      degree[link.target] = (degree[link.target] || 0) + 1;
      if (!linksByNode.has(link.source)) linksByNode.set(link.source, []);
      if (!linksByNode.has(link.target)) linksByNode.set(link.target, []);
      linksByNode.get(link.source).push(link.target);
      linksByNode.get(link.target).push(link.source);
    }

    const t = now();
    const isLive = !!prevData && prevPos.size > 0;
    const touched = new Set((opts.changes || []).filter((c) => c.type !== 'unlink').map((c) => c.path));
    const recent = Date.now() - 2 * 24 * 3600 * 1000;
    const pos = [], from = [], colors = [], sizes = [], seeds = [], births = [];
    baseColors = [];
    for (const node of data.nodes) {
      const p = nodePositions[node.id];
      pos.push(p.x, p.y, p.z);
      const before = prevPos.get(node.path);
      const start = before || (isLive ? p.clone().setY(p.y + .9) : p);
      from.push(start.x, start.y, start.z);
      const c = new THREE.Color(colorFor(node.group));
      baseColors[node.id] = c.clone();
      colors.push(c.r, c.g, c.b);
      const modified = Date.parse(node.modified || '');
      sizes.push(.095 + .05 * Math.min(1, Math.log2(1 + (degree[node.id] || 0)) / 6) + (modified > recent ? .02 : 0));
      seeds.push(rand(hash(node.path) + 7));
      births.push(isLive && (!before || touched.has(node.path)) ? t : -1000);
    }
    const pointGeo = new THREE.BufferGeometry();
    pointGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    pointGeo.setAttribute('aFrom', new THREE.Float32BufferAttribute(from, 3));
    nodeColors = new THREE.Float32BufferAttribute(colors, 3);
    pointGeo.setAttribute('color', nodeColors);
    pointGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(sizes, 1));
    pointGeo.setAttribute('aSeed', new THREE.Float32BufferAttribute(seeds, 1));
    pointGeo.setAttribute('aBirth', new THREE.Float32BufferAttribute(births, 1));
    points = new THREE.Points(pointGeo, mats.beacon);
    points.frustumCulled = false;

    // Stars, links, dust and area names float inside the ring and turn with it.
    dust = buildDust(data, arcs, isLive ? prevArcs : null, colorFor);
    if (dust) { spinner.add(dust); dataObjects.push(dust); }
    for (const [group, arc] of arcs) {
      if (arc.span * RING_R < .9) continue;               // too narrow to carry a name
      const label = arcLabel(group, `${arc.notes} notes${arc.other ? ` · ${arc.other.toLocaleString()} files` : ''}`, colorFor(group));
      const c = clouds.get(group);
      label.position.copy(c ? ringPoint(c.theta, c.yc, Math.min(RING_R - .45, c.rc + c.size * 1.15 + .25))
        : ringPoint(arc.start + arc.span / 2, RING_BAND / 2 + .2, RING_R - .32));
      spinner.add(label);
      dataObjects.push(label);
    }
    linkLines = buildSurfaceLinks(data);
    if (linkLines) { spinner.add(linkLines); dataObjects.push(linkLines); }
    spinner.add(points);
    dataObjects.push(points);

    morphStart = isLive ? t : -100;
    const m = isLive ? 0 : 1;
    mats.beacon.uniforms.uMorph.value = m;
    mats.dust.uniforms.uMorph.value = m;
    mats.links.uniforms.uOpacity.value = LINK_OPACITY * m;

    liveSignature = graphSignature(data);
    placeObsidianMarker();
    renderHud();
    renderLegend(data, colorFor);
    closeDrilldown();
  }

  /* A content-only change (same notes, same links, same files): keep the
     layout, refresh the notes' text and flash the stars that were saved. */
  function patchGraph(data, changes) {
    graphData = data;
    const births = points && points.geometry.getAttribute('aBirth');
    if (births) {
      const t = now();
      const byPath = new Map(data.nodes.map((n) => [n.path, n.id]));
      for (const c of changes) {
        const id = byPath.get(c.path);
        if (id != null && c.type !== 'unlink') births.setX(id, t);
      }
      births.needsUpdate = true;
    }
    if (activeNode) activeNode = data.nodes.find((n) => n.path === activeNode.path) || null;
    renderHud();
  }

  function renderLegend(data, colorFor) {
    const box = document.getElementById('legendChips');
    if (!box) return;
    const counts = data.groupCounts || data.nodes.reduce((acc, node) => {
      acc[node.group] = (acc[node.group] || 0) + 1;
      return acc;
    }, {});
    const other = data.otherFiles || {};
    // An area with nothing in it has no business on the legend; an area of
    // only files (scraped manuals, a Desktop mirror) shows its file count.
    const chips = data.groups.filter((g) => (counts[g] || 0) > 0 || (other[g] || 0) > 0).map((g) => {
      const n = counts[g] || 0, f = other[g] || 0;
      const tip = `${n.toLocaleString()} notes${f ? ` · ${f.toLocaleString()} other files` : ''}`;
      return `<button class="legendItem" data-group="${escapeHtml(g)}" title="${escapeHtml(tip)}"><i style="--c:${cssHex(colorFor(g))}"></i>${escapeHtml(g)} <b>${n ? n.toLocaleString() : `${shortCount(f)}<small> files</small>`}</b></button>`;
    });
    box.innerHTML = '<button class="legendItem legendFolders" data-folders="1"><i style="--c:#ffc42e"></i>Folders</button>' + chips.join('');
    document.querySelector('.legendToggle b').textContent = chips.length;
  }

  function zoomToGroup(group) {
    if (graphData && graphData.nodes.some((n) => n.group === group)) { zoomToTopic(group); return; }
    const arc = lastArcs && lastArcs.get(group);
    if (!arc) return;
    setView('galaxy');
    const c = clouds.get(group);
    const frame = c ? ringFraming(ringPoint(c.theta, c.yc, c.rc), Math.min(HOME_DIST - .8, 2.4 + c.size * 2.2))
      : ringFraming(ringPoint(arc.start + arc.span / 2, 0, RING_R - .1), Math.min(HOME_DIST - .8, 2.4 + arc.span * RING_R * .3));
    if (frame) focusOn(frame.world, frame.offset);
    showToast(`${group} · ${arc.other.toLocaleString()} files as dust`, 'save');
  }

  /* ---- HUD: live state, counts, the note open in Obsidian, and a short line
     for each change that just landed ---- */
  const toast = { text: '', kind: '', timer: 0, at: 0 };
  function showToast(text, kind = 'save') {
    toast.text = text; toast.kind = kind; toast.at = Date.now();
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { toast.text = ''; renderHud(); }, 5200);
    renderHud();
  }
  function shortCount(n) {
    return n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  }
  function ago(when) {
    const t = typeof when === 'number' ? when : Date.parse(when || '');
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return `${s}s ago`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  }
  const MODE_LABEL = {
    push: 'Live', poll: 'Sync · every 60 s', reconnecting: 'Reconnecting', snapshot: 'Public snapshot',
    offline: 'Core offline', starting: 'Linking',
  };
  function renderHud() {
    const meta = document.getElementById('galaxyMeta');
    if (!meta || !graphData) return;
    const data = graphData;
    const files = Object.values(data.otherFiles || {}).reduce((sum, n) => sum + n, 0);
    const mode = data.publicSnapshot ? 'snapshot' : live.mode;
    const when = data.publicSnapshot
      ? 'private text stays local'
      : live.lastChangeAt ? `last save ${ago(live.lastChangeAt)}`
        : data.generatedAt ? `indexed ${ago(data.generatedAt)}` : '';
    const focus = live.focus && live.focus.active ? String(live.focus.active) : '';
    const focusNode = focus && data.nodes.find((n) => n.path === focus);
    const focusName = focusNode ? focusNode.label : focus.split('/').pop().replace(/\.md$/i, '');
    meta.dataset.mode = mode;
    meta.innerHTML = `<div class="gmRow"><span class="gmLive"><i></i>${escapeHtml(MODE_LABEL[mode] || 'Live')}</span>${when ? `<span class="gmWhen">${escapeHtml(when)}</span>` : ''}</div>`
      + `<div class="gmCounts">${(data.noteCount ?? data.nodes.length).toLocaleString()} notes · ${files.toLocaleString()} files · ${data.links.length.toLocaleString()} links</div>`
      + (focus ? `<button class="gmFocus" type="button" data-path="${escapeHtml(focus)}" title="Show this note on the ring"><b>Obsidian</b>${escapeHtml(focusName)}</button>` : '')
      + (toast.text ? `<div class="gmToast ${escapeHtml(toast.kind)}">${escapeHtml(toast.text)}</div>` : '');
  }

  function placeObsidianMarker() {
    if (!focusMarker) return;
    const path = live.focus && live.focus.active;
    const node = path && graphData && graphData.nodes.find((n) => n.path === path);
    const p = node && nodePositions[node.id];
    focusMarker.visible = !!p;
    if (p) focusMarker.position.copy(p);
  }

  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

  function setView(name, persist = true) {
    // Build on demand rather than refusing. Previously a null `galaxy` made
    // this silently resolve to Core, so on a phone whose CORE LINK probe had
    // stalled the Galaxy button looked alive and did nothing, every tap.
    if (name === 'galaxy') ensureGalaxyBuilt();
    const useGalaxy = name === 'galaxy' && !!galaxy;
    window.cortanaGalaxyActive = !!useGalaxy;
    document.body.classList.toggle('galaxy-view', !!useGalaxy);
    document.querySelectorAll('.viewBtn').forEach((b) => b.classList.toggle('active', b.dataset.view === (useGalaxy ? 'galaxy' : 'core')));
    if (galaxy) galaxy.visible = !!useGalaxy;
    // Core view uses the articulated Cortana SVG hologram. Keep the legacy
    // orb and its miniature graph hidden; the full Galaxy remains available.
    if (orbCore) orbCore.visible = false;
    if (orbAtmo) orbAtmo.visible = false;
    if (vaultGraph) vaultGraph.visible = false;
    document.getElementById('sourceCard').classList.remove('open');
    hovered = activeNode = null;
    if (!useGalaxy) closeDrilldown();
    if (useGalaxy) {
      goHome();
      setState('idle');
    } else {
      focusAnchor = null;
      zoomDist = HOME_DIST;
      targetCamera.set(0, 0, 3);
      targetLook.set(0, 0, 0);
    }
    if (persist) localStorage.setItem('cortana-view', useGalaxy ? 'galaxy' : 'core');
  }
  window.cortanaSetView = setView;

  // Chief owns the view. Anything the app decides on its own — an answer's
  // citations, an outline match, a vault refresh — may take the camera and the
  // panels only when Galaxy is ALREADY the view on screen. On Core the graph
  // still updates underneath (buildGalaxy leaves the new group hidden, and the
  // source/drilldown panels are absolutely positioned over whatever is showing),
  // but nothing switches views or steals focus off the hologram. One flag, so
  // desktop and mobile behave identically — there is only one Core/Galaxy toggle.
  function autoFocusAllowed() { return !!window.cortanaGalaxyActive; }

  function pickNode(e) {
    if (!window.cortanaGalaxyActive || !points || overUI(e)) return null;
    pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
    pointer.y = -(e.clientY / window.innerHeight) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObject(points)[0];
    return hit ? graphData.nodes[hit.index] : null;
  }

  function showSource(node, cited = false) {
    if (!node) return;
    activeNode = node;
    const card = document.getElementById('sourceCard');
    card.classList.toggle('redacted', !!node.redacted);
    card.querySelector('.sourceEyebrow').textContent = node.redacted
      ? `Private topology · ${node.group}`
      : (cited ? 'Answer source' : `Vault · ${node.group}`);
    card.querySelector('.sourceTitle').textContent = node.label;
    card.querySelector('.sourcePath').textContent = node.redacted ? 'LOCAL FGA-BRAIN VAULT ONLY' : node.path;
    card.querySelector('.sourceExcerpt').textContent = node.excerpt || 'No excerpt available.';
    card.querySelectorAll('.sourceActions button').forEach((button) => { button.disabled = !!node.redacted; });
    card.classList.add('open');
    if (cited) { card.classList.remove('sourcePulse'); void card.offsetWidth; card.classList.add('sourcePulse'); }
  }

  function highlight(ids) {
    if (!nodeColors) return;
    const set = new Set(ids);
    graphData.nodes.forEach((node) => {
      const c = set.has(node.id) ? STAR_COLOR : baseColors[node.id].clone().multiplyScalar(set.size ? .22 : 1);
      nodeColors.setXYZ(node.id, c.r, c.g, c.b);
    });
    nodeColors.needsUpdate = true;
    setTimeout(() => {
      if (!nodeColors) return;
      graphData.nodes.forEach((node) => nodeColors.setXYZ(node.id, baseColors[node.id].r, baseColors[node.id].g, baseColors[node.id].b));
      nodeColors.needsUpdate = true;
    }, 9000);
  }

  /* Stars stand on the ring's INNER surface, so the camera has to come in from
     inside the ring — framing from outside parks it behind the hull. Look from
     toward the ring's centre, lifted along its axis on the side facing home. */
  function ringFraming(localPoint, dist) {
    const spinner = haloWorld && haloWorld.userData.spinner;
    if (!spinner) return null;
    galaxy.updateMatrixWorld(true);
    const world = spinner.localToWorld(localPoint.clone());
    const centre = spinner.localToWorld(new THREE.Vector3(0, localPoint.y, 0));
    const axis = spinner.localToWorld(new THREE.Vector3(0, localPoint.y + 1, 0)).sub(centre).normalize();
    if (axis.dot(HOME_DIR) < 0) axis.negate();
    const inward = centre.clone().sub(world);
    if (inward.lengthSq() < .25) return null;              // already at the hub: the home frame shows it best
    return { world, offset: inward.normalize().multiplyScalar(dist * .82).add(axis.multiplyScalar(dist * .55)) };
  }

  function flyToNode(node, cited = false) {
    if (!node || !nodePositions[node.id]) return;
    setView('galaxy');
    const frame = ringFraming(nodePositions[node.id], 2.6);
    if (frame) focusOn(frame.world, frame.offset);
    highlight([node.id]);
    showSource(node, cited);
  }

  // Topic drill-down / outline — zoom into a legend group ("topic") or a
  // spoken request ("give me all the YouTube videos"), then regroup those
  // notes by Topic / Year / YouTube / Business / Class. All dimensions are
  // best-effort fields computed server-side in buildKnowledgeGraph; every
  // view shows all its tabs, defaulting to whichever one carries the single
  // biggest sub-cluster for THIS set (most nodes under one label wins the
  // opening view — Thomas can still switch tabs manually).
  const DIM_LABELS = { topic: 'Topic', folder: 'Folder', year: 'Year', youtube: 'YouTube', business: 'Business', class: 'Class' };
  const TOPIC_DIMS = ['folder', 'year', 'youtube', 'business', 'class'];
  const OUTLINE_DIMS = ['topic', 'folder', 'year', 'youtube', 'business', 'class'];
  const OUTLINE_NOTE_BUDGET = 300;
  let drilldownState = null; // { mode, title, group, nodeIds, tab, subValue }

  function subClusterKey(node, dimension) {
    if (dimension === 'topic') return node.group || 'Unclassified';
    if (dimension === 'folder') return node.folder || 'Vault root';
    if (dimension === 'year') return node.year || 'Unclassified';
    if (dimension === 'youtube') return node.youtube ? node.youtube.channel : 'No video source';
    if (dimension === 'business') return node.business || 'Unclassified';
    return node.class || 'Unclassified';
  }

  /* The "little ideation" under each note — one readable line of what this
     thing actually is. Vault pages come in two shapes: plain markdown, and
     knowledge-base pages that open with their own title and a FOLDER /
     DESTINATION-ID header block. For the second shape the source video's own
     title is the useful line; otherwise take the first real prose sentence.
     Only real field names end the header run — a bare acronym like "SEO:"
     inside a title must not be mistaken for one. */
  const KB_FIELD = /(?:^|\s)(?:VIDEO|DOCUMENT|DESTINATION|KNOWLEDGE|FOLDER|CHANNEL|CREATOR|SOURCE|CATEGORY|HANDLE|STATUS|TAGS|DATE|URL|LINK|CAPTURED|CREATED|UPDATED|OWNER)\b[A-Z0-9 ]*:/;
  const normKey = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');

  function stripLeadingLabel(text, label) {
    const target = normKey(label);
    if (target.length < 8) return text;
    let seen = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i].toLowerCase();
      if (/[a-z0-9]/.test(ch)) {
        seen += ch;
        if (!target.startsWith(seen)) return text;
        if (seen.length === target.length) return text.slice(i + 1);
      }
    }
    return text;
  }

  /* A field value ends at the next header field. If there is no next field the
     excerpt itself may have been cut short, so say so rather than ending on
     half a word. */
  function untilField(value) {
    const stop = value.search(KB_FIELD);
    if (stop > 0) return value.slice(0, stop).trim();
    const cut = value.trim();
    return /[.!?)"']$/.test(cut) ? cut : cut + '…';
  }

  function nodeIdeation(node) {
    if (!node) return '';
    if (node.redacted) return 'Private topology · open the local core to read this note.';
    if (node.idea) return trimIdea(node.idea);
    const raw = String(node.excerpt || '').replace(/\s+/g, ' ').trim();
    if (!raw) return '';
    const label = String(node.label || '').trim();

    // A field only earns the line if it says something the title doesn't.
    const usable = (value) => value.length > 8
      && !/^https?:/i.test(value)
      && !normKey(value).startsWith(normKey(label).slice(0, 24));

    const titled = raw.match(/\b(?:VIDEO|DOCUMENT)\s+TITLE:\s*(\S.*)$/);
    if (titled) {
      const value = untilField(titled[1]);
      if (usable(value)) return trimIdea(value);
    }
    const sourced = raw.match(/\bSource video:\s*(\S.*)$/i);
    if (sourced) {
      const value = untilField(sourced[1]).replace(/\s*\(YouTube\)\s*…?$/i, '').trim();
      if (usable(value)) return trimIdea(value);
    }

    const lead = /^[\s*·|,:;>)\]"'-]+/;
    let text = stripLeadingLabel(raw, label).replace(/=+/g, ' ').replace(/-{3,}/g, ' ');
    // Skip past a knowledge-base header block to the prose underneath it.
    const header = text.match(/DESTINATION FOLDER ID:\s*\S+/i);
    if (header) text = text.slice(text.indexOf(header[0]) + header[0].length);
    text = stripLeadingLabel(text.replace(lead, '').trim(), label);
    text = text
      .replace(/\*+/g, '')
      .replace(/^\s*FOREVER GOLD AI\s*[—-]?\s*(?:KNOWLEDGE BASE|BUILD)?\s*DOCUMENT\s*/i, '')
      .replace(lead, '')
      // Drop the provenance stamp notes open with; the gist is what follows.
      .replace(/^(?:Source|Captured|Date ingested|Ingested|Added)\s*:?\s*/i, '')
      .replace(/^(?:manual|sync-projects|drive-sync-check|import|Drive|Telegram)\s*[—·-]+\s*\d{4}-\d{2}-\d{2}\.?\s*/i, '')
      .replace(lead, '')
      .replace(/\s+/g, ' ')
      .trim();
    return text.length < 14 || /^https?:/i.test(text) ? '' : trimIdea(text);
  }

  function trimIdea(text, max = 132) {
    const clean = String(text).replace(/\s+/g, ' ').trim();
    if (clean.length <= max) return clean;
    const cut = clean.slice(0, max);
    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(' — '), cut.lastIndexOf(' '));
    return (stop > max * .5 ? cut.slice(0, stop) : cut).replace(/[\s,;:—-]+$/, '') + '…';
  }

  function computeSubClusters(nodeIds, dimension) {
    const byLabel = new Map();
    for (const id of nodeIds) {
      const node = graphData.nodes[id];
      const key = subClusterKey(node, dimension);
      if (!byLabel.has(key)) byLabel.set(key, []);
      byLabel.get(key).push(id);
    }
    return [...byLabel.entries()]
      .map(([label, ids]) => ({ label, ids }))
      .sort((a, b) => b.ids.length - a.ids.length);
  }

  const DRILL_EMPTY_LABELS = new Set(['Unclassified', 'No video source']);
  function bestDimension(nodeIds, dims = TOPIC_DIMS) {
    // Prefer whichever dimension has the biggest REAL sub-cluster — an
    // "Unclassified" catch-all winning by size isn't a useful default tab.
    let best = dims[dims.length - 1], bestCount = -1;
    for (const dim of dims) {
      const clusters = computeSubClusters(nodeIds, dim);
      const top = clusters.find((c) => !DRILL_EMPTY_LABELS.has(c.label)) || clusters[0];
      if (top && top.ids.length > bestCount) { bestCount = top.ids.length; best = dim; }
    }
    return best;
  }

  function flyToCentroid(nodeIds) {
    if (!nodeIds.length) return;
    const center = new THREE.Vector3();
    nodeIds.forEach((id) => { if (nodePositions[id]) center.add(nodePositions[id]); });
    center.divideScalar(nodeIds.length);
    const spread = nodeIds.length > 1 ? 2.15 + Math.sqrt(nodeIds.length) * .16 : 2.5;
    const frame = ringFraming(center, Math.min(spread, HOME_DIST - .8));
    if (frame) focusOn(frame.world, frame.offset);
    else goHome();                                          // spread round the whole ring
  }

  function zoomToTopic(group) {
    if (!graphData) return;
    const nodeIds = graphData.nodes.filter((n) => n.group === group).map((n) => n.id);
    if (!nodeIds.length) return;
    setView('galaxy');
    highlight(nodeIds);
    flyToCentroid(nodeIds);
    openDrilldown(group, nodeIds);
  }

  function openDrilldown(group, nodeIds) {
    folderState = null;
    drilldownState = { mode: 'topic', title: group, group, nodeIds, tab: bestDimension(nodeIds, TOPIC_DIMS), subValue: null };
    document.querySelectorAll('.legendItem').forEach((el) => el.classList.toggle('active', el.dataset.group === group));
    document.getElementById('topicDrilldown').classList.add('open');
    renderDrilldown();
  }

  function openOutline({ title, nodeIds, dimension }) {
    folderState = null;
    const dims = OUTLINE_DIMS;
    drilldownState = {
      mode: 'outline',
      title,
      group: null,
      nodeIds,
      tab: dims.includes(dimension) ? dimension : bestDimension(nodeIds, dims),
      subValue: null,
    };
    document.querySelectorAll('.legendItem').forEach((el) => el.classList.remove('active'));
    document.getElementById('topicDrilldown').classList.add('open');
    renderDrilldown();
  }

  function closeDrilldown() {
    drilldownState = null;
    folderState = null;
    document.querySelectorAll('.legendItem').forEach((el) => el.classList.remove('active'));
    const panel = document.getElementById('topicDrilldown');
    if (panel) panel.classList.remove('open');
  }

  function noteRow(id) {
    const node = graphData.nodes[id];
    const idea = nodeIdeation(node);
    return `<button class="drillNote" data-node="${id}"><span class="dnTitle">${escapeHtml(node.label)}</span>${idea ? `<span class="dnIdea">${escapeHtml(idea)}</span>` : ''}</button>`;
  }

  /* The outline: every note in the set, grouped under its sub-cluster with a
     one-line gist, so "give me all the YouTube videos" reads as a scannable
     list instead of an anonymous cloud of stars. Picking one cluster focuses
     it; picking it again reopens the whole outline. */
  function renderDrilldown() {
    if (!drilldownState) return;
    const panel = document.getElementById('topicDrilldown');
    const { mode, title, nodeIds, tab, subValue } = drilldownState;
    const dims = mode === 'outline' ? OUTLINE_DIMS : TOPIC_DIMS;
    const clusters = computeSubClusters(nodeIds, tab);
    let budget = OUTLINE_NOTE_BUDGET;
    const sections = clusters.map((c) => {
      const open = subValue ? c.label === subValue : true;
      let body = '';
      if (open) {
        const shown = c.ids.slice(0, Math.max(0, budget));
        budget -= shown.length;
        const rest = c.ids.length - shown.length;
        body = `<div class="drillNotes">${shown.map(noteRow).join('')}${rest > 0 ? `<div class="drillMore">+${rest} more — pick this group to focus it</div>` : ''}</div>`;
      }
      return `<div class="drillSection${open ? ' open' : ''}">
        <button class="drillCluster${c.label === subValue ? ' active' : ''}" data-sub="${escapeHtml(c.label)}">${escapeHtml(c.label)} <b>${c.ids.length}</b></button>
        ${body}
      </div>`;
    }).join('');
    panel.innerHTML = `
      <div class="drillHead">
        <button class="drillBack" data-action="drillClose">◄ Full galaxy</button>
        <div class="drillTitle">${escapeHtml(title)} <b>${nodeIds.length}</b></div>
      </div>
      <div class="drillTabs">${dims.map((key) => `<button class="drillTab ${key === tab ? 'active' : ''}" data-tab="${key}">${DIM_LABELS[key]}</button>`).join('')}</div>
      <div class="drillOutline">${sections}</div>
    `;
    panel.querySelector('.drillOutline').scrollTop = 0;
  }

  function handleDrilldownClick(e) {
    // The panel is shared: when a folder is open it owns every click in here.
    if (folderState) { handleFolderClick(e); return; }
    if (!drilldownState) return;
    if (e.target.closest('[data-action="drillClose"]')) {
      closeDrilldown();
      goHome();
      return;
    }
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) { drilldownState.tab = tabBtn.dataset.tab; drilldownState.subValue = null; renderDrilldown(); return; }
    const subBtn = e.target.closest('[data-sub]');
    if (subBtn) {
      const label = subBtn.dataset.sub;
      const wasActive = drilldownState.subValue === label;
      drilldownState.subValue = wasActive ? null : label;
      renderDrilldown();
      if (!wasActive) {
        const cluster = computeSubClusters(drilldownState.nodeIds, drilldownState.tab).find((c) => c.label === label);
        if (cluster) { flyToCentroid(cluster.ids); highlight(cluster.ids); }
      } else {
        flyToCentroid(drilldownState.nodeIds);
        highlight(drilldownState.nodeIds);
      }
      return;
    }
    const noteBtn = e.target.closest('[data-node]');
    if (noteBtn) {
      const node = graphData.nodes[Number(noteBtn.dataset.node)];
      if (node) flyToNode(node);
    }
  }

  /* ---------------------------------------------------------------------
     Folder zoom — the other axis of the Galaxy.

     The drill-down above groups notes by what they're ABOUT. This groups
     them by where they LIVE, so "zoom into my car folders" flies the camera
     to the Cars stars and opens that folder: its subfolders, and its files
     with a snippet and a last-modified date.

     Files are fetched one folder at a time from /api/folder. Cars alone
     holds 17k files, so nothing is pre-loaded and nothing is held in memory
     beyond the folder currently open.
  --------------------------------------------------------------------- */
  let folderState = null;      // { path, data, loading, error }
  let folderTree = null;       // cached /api/folders payload
  let folderTreePromise = null;
  const folderCache = new Map();   // path -> payload, so going back up is instant

  const folderLive = () => !window.CORTANA_STATIC_MODE;

  function loadFolderTree() {
    if (folderTree) return Promise.resolve(folderTree);
    if (!folderTreePromise) {
      folderTreePromise = Promise.race([
        fetch('/api/folders').then((r) => (r.ok ? r.json() : Promise.reject(new Error('offline')))),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Folder index timed out')), 8000)),
      ]).then((data) => { folderTree = data; return data; })
        .catch((err) => { folderTreePromise = null; throw err; });
    }
    return folderTreePromise;
  }

  // Every folder in the tree, flattened once, for name matching and lookups.
  function flatFolders() {
    if (!folderTree || !folderTree.root) return [];
    const out = [];
    (function walk(node) {
      if (node.path) out.push(node);
      (node.children || []).forEach(walk);
    })(folderTree.root);
    return out;
  }

  const inFolder = (nodeFolder, target) => {
    const f = String(nodeFolder || '');
    return target ? (f === target || f.startsWith(`${target}/`)) : true;
  };

  function folderNodeIds(relPath) {
    if (!graphData) return [];
    return graphData.nodes.filter((n) => inFolder(n.folder, relPath)).map((n) => n.id);
  }

  const FILE_ICONS = { md: '◆', txt: '◆', pdf: '▤', docx: '▤', doc: '▤', gdoc: '▤', csv: '▦', json: '▦', canvas: '◇', base: '◇', png: '▣', jpg: '▣', jpeg: '▣', svg: '▣', html: '❯', js: '❯', m4a: '♪', mp3: '♪', mp4: '▶' };

  function relativeDay(iso) {
    if (!iso) return '';
    const then = new Date(iso);
    if (Number.isNaN(then.getTime())) return '';
    const days = Math.floor((Date.now() - then.getTime()) / 86400000);
    if (days <= 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 30) return `${days}d ago`;
    if (days < 365) return `${Math.floor(days / 30)}mo ago`;
    return then.toISOString().slice(0, 10);
  }

  function humanSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  /* Zoom into a folder: take the camera to its stars, then open its contents.
     The camera move and the fetch run together so the flight is never waiting
     on the network — the panel fills in underneath it. */
  async function openFolder(relPath, { fly = true } = {}) {
    const target = String(relPath || '').replace(/^\/+|\/+$/g, '');
    closeDrilldown();
    folderState = { path: target, data: folderCache.get(target) || null, loading: true, error: null };
    document.getElementById('topicDrilldown').classList.add('open');
    renderFolderView();

    if (fly) {
      const ids = folderNodeIds(target);
      if (ids.length) { setView('galaxy'); highlight(ids); flyToCentroid(ids); }
    }

    if (!folderLive()) {
      folderState.loading = false;
      folderState.error = 'Folder contents live on the private FGA-Brain core. Connect it to browse files here.';
      renderFolderView();
      return;
    }
    try {
      const res = await fetch(`/api/folder?path=${encodeURIComponent(target)}`);
      // A core running an older build has no /api/folder. Say that plainly
      // rather than pouring the raw 404 body into the panel — during a deploy
      // the frontend can land before the core restarts.
      if (res.status === 404) throw new Error('This core is running an older build without folder access. Restart the FGA-Brain core to browse folders.');
      if (!res.ok) throw new Error(String(await res.text() || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || 'Folder unavailable');
      const data = await res.json();
      folderCache.set(target, data);
      // A slower fetch must never overwrite a folder Chief has already moved on from.
      if (!folderState || folderState.path !== target) return;
      folderState.data = data;
    } catch (err) {
      if (!folderState || folderState.path !== target) return;
      folderState.error = err.message || 'Folder unavailable';
    } finally {
      if (folderState && folderState.path === target) { folderState.loading = false; renderFolderView(); }
    }
  }

  function closeFolderView() {
    folderState = null;
    const panel = document.getElementById('topicDrilldown');
    if (panel) panel.classList.remove('open');
  }

  function breadcrumb(relPath) {
    const parts = String(relPath || '').split('/').filter(Boolean);
    const crumbs = [{ label: 'FGA-Brain', path: '' }];
    parts.forEach((part, i) => crumbs.push({ label: part, path: parts.slice(0, i + 1).join('/') }));
    return crumbs.map((c, i) => `<button class="fvCrumb${i === crumbs.length - 1 ? ' current' : ''}" data-folder="${escapeHtml(c.path)}">${escapeHtml(c.label)}</button>`)
      .join('<span class="fvCrumbSep">/</span>');
  }

  function renderFolderView() {
    if (!folderState) return;
    const panel = document.getElementById('topicDrilldown');
    const { path: relPath, data, loading, error } = folderState;
    const title = relPath ? relPath.split('/').pop() : 'FGA-Brain';

    let body = '';
    if (error) body = `<div class="fvEmpty">${escapeHtml(error)}</div>`;
    else if (!data) body = `<div class="fvEmpty">Reading ${escapeHtml(title)}…</div>`;
    else {
      const folders = data.folders.length ? `<div class="fvSection">
        <div class="fvSectionHead">Folders <b>${data.folders.length}</b></div>
        <div class="fvFolders">${data.folders.map((f) => `
          <button class="fvFolder" data-folder="${escapeHtml(f.path)}">
            <span class="fvFolderName">${escapeHtml(f.name)}</span>
            <span class="fvFolderMeta">${f.totalFiles.toLocaleString()} file${f.totalFiles === 1 ? '' : 's'}${f.folders ? ` · ${f.folders} folder${f.folders === 1 ? '' : 's'}` : ''}${f.modified ? ` · ${relativeDay(f.modified)}` : ''}</span>
          </button>`).join('')}</div>
      </div>` : '';

      const files = data.files.length ? `<div class="fvSection">
        <div class="fvSectionHead">Files <b>${data.totalFiles.toLocaleString()}</b>${data.truncated ? `<span class="fvCap">newest ${data.files.length} shown</span>` : ''}</div>
        <div class="fvFiles">${data.files.map((f) => `
          <button class="fvFile${f.readable ? '' : ' opaque'}" data-file="${escapeHtml(f.path)}" ${f.readable ? '' : 'disabled'}>
            <span class="fvIcon">${FILE_ICONS[f.ext] || '·'}</span>
            <span class="fvBody">
              <span class="fvName">${escapeHtml(f.name)}</span>
              ${f.snippet ? `<span class="fvSnippet">${escapeHtml(f.snippet)}</span>` : ''}
              <span class="fvMeta">${escapeHtml(f.ext || 'file')} · ${humanSize(f.size)} · ${relativeDay(f.modified)}</span>
            </span>
          </button>`).join('')}</div>
      </div>` : '';

      body = folders + files || '<div class="fvEmpty">This folder is empty.</div>';
    }

    panel.innerHTML = `
      <div class="drillHead">
        <button class="drillBack" data-action="folderClose">◄ Full galaxy</button>
        <div class="drillTitle">${escapeHtml(title)}${data ? ` <b>${data.subtreeFiles.toLocaleString()}</b>` : ''}</div>
      </div>
      <div class="fvCrumbs">${breadcrumb(relPath)}</div>
      <div class="drillOutline fvScroll${loading ? ' loading' : ''}">${body}</div>
    `;
    panel.querySelector('.fvScroll').scrollTop = 0;
  }

  /* Folder clicks ride the panel's single existing delegated listener — see
     handleDrilldownClick, which routes here first whenever a folder is open. */
  function handleFolderClick(e) {
    if (e.target.closest('[data-action="folderClose"]')) { closeFolderView(); goHome(); return true; }
    const crumb = e.target.closest('[data-folder]');
    if (crumb) { openFolder(crumb.dataset.folder); return true; }
    const file = e.target.closest('[data-file]');
    if (file) {
      const relPath = file.dataset.file;
      const node = graphData && graphData.nodes.find((n) => n.path === relPath);
      if (node) flyToNode(node);
      else if (typeof openFile === 'function') openFile(relPath);
      return true;
    }
    return false;
  }

  /* Spoken/typed folder asks — "zoom into Cars", "show me my car folders",
     "open the BMW E30 folder". Matched locally against the real folder tree,
     never a model call, and always more specific than a topic outline, so
     this is tried first. */
  const FOLDER_CUE = /\b(folder|folders|directory|directories|zoom\s+(?:in(?:to)?|to)|open\s+up|drill\s+into|inside)\b/i;
  const FOLDER_STOPWORDS = new Set([
    'folder', 'folders', 'directory', 'directories', 'zoom', 'into', 'in', 'to', 'open', 'up',
    'drill', 'inside', 'show', 'me', 'my', 'the', 'all', 'lets', 'let', 'go', 'take', 'us',
    'pull', 'give', 'what', 'whats', 'and', 'everything', 'stuff', 'cortana', 'chief', 'that',
  ]);

  function resolveFolderZoom(text) {
    const q = String(text || '').toLowerCase();
    if (!FOLDER_CUE.test(q) || !folderTree) return null;
    const terms = q.replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
      .filter((w) => w.length > 2 && !FOLDER_STOPWORDS.has(w));
    if (!terms.length) return null;

    // Score every folder by how much of its name the ask actually contains.
    // Depth breaks ties toward the top-level folder, so "cars" opens Cars/
    // rather than some nested folder that happens to say "car".
    let best = null;
    for (const folder of flatFolders()) {
      const name = folder.name.toLowerCase();
      const bare = name.replace(/[^a-z0-9]+/g, ' ').trim();
      // Singularise BOTH sides. "show me my car folders" has to reach the
      // folder actually named "Cars"; matching only the spoken word against
      // the literal folder name sent it to "Car Detailing" instead.
      const stem = (w) => (w.length > 3 ? w.replace(/s$/, '') : w);
      const bareStem = stem(bare);
      const words = bare.split(' ');
      let score = 0;
      if (q.includes(bare) && bare.length > 2) score += bare.length * 2;
      for (const term of terms) {
        const singular = stem(term);
        if (bareStem === singular) score += 40;
        else if (words.includes(term) || words.map(stem).includes(singular)) score += 18;
        else if (singular.length > 3 && bare.includes(singular)) score += 8;
      }
      if (!score) continue;
      score -= folder.path.split('/').length * 3;
      if (!best || score > best.score) best = { score, folder };
    }
    return best && best.score >= 12 ? best.folder.path : null;
  }

  // Ask for the folder index in the background so the first spoken folder
  // request resolves instantly instead of waiting on a 17k-file walk.
  function primeFolderIndex() {
    if (!folderLive()) return;
    loadFolderTree().catch(() => { /* offline core — folder zoom stays unavailable */ });
  }

  // Test seam: the folder view's real functions, so tests/folder-galaxy.test.mjs
  // drives the shipped code (including the shared panel's click routing)
  // rather than a copy of it.
  window.cortanaGalaxyInternals = {
    handleDrilldownClick, openFolder, resolveFolderZoom, loadFolderTree,
    // The Halo layout (tests/halo-ring.test.mjs).
    buildChrome, buildGalaxy, ringArcs, splitClients, flyToNode, goHome, pollLiveVault: () => pollLiveVault(),
    ring: () => ({ galaxy, points, haloWorld, nodePositions, focusAnchor, targetCamera, targetLook, RING_R, RING_BAND, focusMarker, linkLines }),
    // The live push channel (tests/galaxy-live-sync.test.mjs).
    liveLoop: () => liveLoop(), liveState: () => live, hud: () => ({ toast: toast.text }),
    // Grabbing and spinning the ring (tests/halo-motion.test.mjs).
    bindControls: () => bindControls(),
    motion: () => ({ spinVel, orbitVel: { ...orbitVel }, dragMode, dragging, spinIdleFrom, TILT_LIMIT, SPIN_MAX }),
    haloPictures: () => haloPictures,
    applyHaloPictures: (m, tex) => applyHaloPictures(m, tex),
  };

  window.cortanaOpenFolder = (relPath) => openFolder(relPath);
  window.cortanaFolderQuery = (text) => {
    const match = resolveFolderZoom(text);
    if (match === null) return false;
    if (!autoFocusAllowed()) { highlight(folderNodeIds(match)); return false; }
    openFolder(match);
    return true;
  };

  /* Asking for a kind of thing in conversation ("give me all the YouTube
     videos", "show me every Kraken note") outlines that whole set in the
     Galaxy instead of leaving Thomas to hunt for stars by hand. Matching is
     local and deterministic — it never calls a model — and it only fires on
     a collection-shaped ask so ordinary chat is left alone. */
  const OUTLINE_CUE = /\b(all|every|list|show|give|find|group|outline|where|map|pull\s*up)\b/i;
  const OUTLINE_SET_CUE = /\b(all|every|list|group|outline)\b/i;
  const OUTLINE_STOPWORDS = new Set([
    'all', 'every', 'list', 'show', 'give', 'find', 'group', 'outline', 'where', 'map', 'pull',
    'the', 'them', 'these', 'those', 'that', 'this', 'and', 'for', 'with', 'from', 'about',
    'into', 'have', 'has', 'are', 'was', 'were', 'you', 'your', 'me', 'my', 'our', 'please',
    'cortana', 'chief', 'notes', 'note', 'stuff', 'things', 'thing', 'everything', 'anything',
    'what', 'which', 'got', 'get', 'want', 'need', 'lets', 'let', 'can', 'could', 'would',
  ]);

  function resolveOutline(text) {
    if (!graphData || !graphData.nodes.length) return null;
    const q = String(text || '').toLowerCase();
    if (!OUTLINE_CUE.test(q)) return null;
    const pick = (filter) => graphData.nodes.filter(filter).map((n) => n.id);

    if (/\b(youtube|video|videos|vids|vid)\b/.test(q)) {
      const ids = pick((n) => !!n.youtube);
      if (ids.length > 1) return { title: 'YouTube videos', nodeIds: ids, dimension: 'topic' };
    }
    for (const group of graphData.groups) {
      const name = String(group).toLowerCase();
      if (name.length > 2 && (q.includes(name) || q.includes(name.replace(/s$/, '')))) {
        const ids = pick((n) => n.group === group);
        if (ids.length > 1) return { title: group, nodeIds: ids, dimension: bestDimension(ids, OUTLINE_DIMS) };
      }
    }
    for (const dim of ['business', 'class']) {
      const values = [...new Set(graphData.nodes.map((n) => n[dim]).filter(Boolean))];
      for (const value of values) {
        const name = String(value).toLowerCase();
        if (name.length > 3 && q.includes(name)) {
          const ids = pick((n) => n[dim] === value);
          if (ids.length > 1) return { title: value, nodeIds: ids, dimension: dim === 'business' ? 'class' : 'topic' };
        }
      }
    }
    const year = q.match(/\b(20\d{2})\b/);
    if (year) {
      const ids = pick((n) => n.year === year[1]);
      if (ids.length > 1) return { title: year[1], nodeIds: ids, dimension: 'topic' };
    }
    if (!OUTLINE_SET_CUE.test(q)) return null;
    const terms = q.replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
      .filter((w) => w.length > 3 && !OUTLINE_STOPWORDS.has(w));
    if (!terms.length) return null;
    const ids = pick((n) => {
      const hay = `${n.label} ${n.path} ${n.excerpt || ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    if (ids.length > 2) return { title: `“${terms.join(' ')}”`, nodeIds: ids, dimension: 'topic' };
    return null;
  }

  window.cortanaOutlineQuery = (text) => {
    if (window.cortanaFolderQuery(text)) return true;
    const match = resolveOutline(text);
    if (!match) return false;
    if (!autoFocusAllowed()) { highlight(match.nodeIds); return false; }
    setView('galaxy');
    highlight(match.nodeIds);
    flyToCentroid(match.nodeIds);
    openOutline(match);
    return true;
  };

  window.cortanaTraceSources = (sources) => {
    if (!sources || !sources.length || !graphData) return;
    const nodes = sources.map((src) => graphData.nodes.find((n) => n.path === src.path)).filter(Boolean);
    if (!nodes.length) return;
    // On Core: colour the cited stars in the hidden graph so they're already lit
    // if Chief taps over, and stop there. No view change, no camera, no panel.
    if (!autoFocusAllowed()) { highlight(nodes.map((n) => n.id)); return; }
    setView('galaxy');
    highlight(nodes.map((n) => n.id));
    // An outline Thomas just asked for outranks the answer's own citations —
    // don't yank the panel or the camera out from under it.
    if (drilldownState && drilldownState.mode === 'outline') { showSource(nodes[0], true); return; }
    const groups = new Set(nodes.map((n) => n.group));
    if (groups.size === 1) openDrilldown([...groups][0], nodes.map((n) => n.id));
    else closeDrilldown();
    if (nodes.length < 4) flyToNode(nodes[0], true);
    else {
      goHome();
      showSource(nodes[0], true);
    }
  };

  window.cortanaRemember = async (text) => {
    addMsg(text, 'thomas');
    input.value = ''; input.style.height = 'auto';
    sendBtn.disabled = true;
    setState('thinking');
    try {
      const res = await fetch('/api/remember', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
      const raw = await res.text();
      if (!res.ok) throw new Error(raw || 'Capture failed');
      const data = JSON.parse(raw);
      await refreshGalaxy(data.path);
      const reply = window.CORTANA_STATIC_MODE
        ? `Saved in this browser-only field log, Chief. Connect the private core to make it permanent vault memory.`
        : `Filed in the vault, Chief. Another star joins the mission map; the paperwork remains mercifully terrestrial.`;
      addMsg(reply, 'cortana', { label: 'Local memory', effort: 'no model', reason: 'vault capture' });
      setState('speaking');
      speak(reply);
    } catch (err) {
      addMsg(`⚠ ${err.message}`, 'system');
      doneSpeaking();
    } finally { sendBtn.disabled = false; input.focus(); }
  };

  async function refreshGalaxy(flyPath) {
    const res = await fetch('/api/graph?refresh=1');
    if (!res.ok) throw new Error('Galaxy refresh failed');
    const data = await res.json();
    if (!Array.isArray(data.nodes) || !data.nodes.length) throw new Error('Galaxy refresh failed');
    // A plain refresh (the core just reconnected) is a live update like any
    // other: it waits out an open outline and never yanks the camera.
    if (!flyPath) { applyLiveGraph(data); return; }
    buildGalaxy(data, { changes: [{ path: flyPath, type: 'add' }] });
    noteGraphVersion(data);
    // buildGalaxy leaves a hidden ring hidden, so a Core-view capture is
    // silent — the new star is there waiting whenever Chief opens the Galaxy.
    if (!autoFocusAllowed()) return;
    setView('galaxy');
    const node = data.nodes.find((n) => n.path === flyPath);
    if (node) setTimeout(() => flyToNode(node, true), 180);
  }
  window.cortanaRefreshGalaxy = () => refreshGalaxy().catch(() => {});

  /* ---- Live vault ----
     While the private core is connected, a long-poll to /api/vault/wait
     answers the moment anything in the vault changes on disk (an Obsidian
     save, a sync landing, a lane writing a note) or the note open in Obsidian
     switches. The ring then fetches the new graph and rebuilds only its vault
     layer. A core without that route falls back to re-reading the graph once
     a minute. Nothing here runs in snapshot mode: an /api/ call there can
     raise the login gate. The long-poll is never aborted from this side — the
     CORE LINK shim reads any network error as the core going down. */
  const live = {
    mode: 'starting', version: null, boot: null, focusSeq: -1,
    graphVersion: null, graphBoot: null,
    noteCount: null, fileCount: null, lastChangeAt: null, lastSyncAt: null, watching: null,
    focus: null, recent: [], lastEvent: null,
    running: false, errors: 0, pendingGraph: null, pendingChanges: [], graphTimer: 0, lastGraphAt: 0, lastPushProbe: 0,
  };
  let liveSignature = '';
  function graphSignature(data) {
    const paths = (data.nodes || []).map((n) => n.path).join('\n');
    const links = (data.links || []).map((l) => `${l.source}:${l.target}`).join(',');
    const other = Object.entries(data.otherFiles || {}).sort().map(([g, n]) => `${g}=${n}`).join(',');
    return `${(data.nodes || []).length}|${hash(paths)}|${hash(links)}|${hash(other)}`;
  }
  function noteGraphVersion(data) {
    if (data && data.version != null) { live.graphVersion = data.version; live.graphBoot = data.boot || null; }
  }
  const liveAllowed = () => window.CORTANA_STATIC_MODE !== true;
  const liveBusy = () => dragging || !!drilldownState || !!folderState;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function waitVisible() {
    return new Promise((resolve) => {
      if (!document.hidden) { resolve(); return; }
      const onChange = () => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', onChange);
        resolve();
      };
      document.addEventListener('visibilitychange', onChange);
    });
  }

  // window.cortanaLiveVault + a cortana:vault-sync event: the Core view's
  // live panel reads the same state the Galaxy HUD shows.
  // Newest notes first, for the Core view's live cards. A change seen on the
  // push channel counts at once, before the graph refetch carries its new
  // modified time; a deleted note drops out.
  function latestNotes(limit) {
    if (!graphData || !Array.isArray(graphData.nodes)) return [];
    const seen = new Map();
    for (const ch of live.recent) if (ch && ch.path && !seen.has(ch.path)) seen.set(ch.path, ch);
    const rows = [];
    for (const node of graphData.nodes) {
      if (!node || !node.path || node.redacted) continue;
      const ch = seen.get(node.path);
      if (ch && ch.type === 'unlink') continue;
      const at = Math.max(Date.parse(node.modified || '') || 0, ch ? Date.parse(ch.at || '') || 0 : 0);
      if (at) rows.push({ node, at, change: ch ? ch.type : null });
    }
    rows.sort((a, b) => b.at - a.at);
    return rows.slice(0, limit).map(({ node, at, change }) => ({
      path: node.path,
      label: node.label || node.path.split('/').pop().replace(/\.md$/i, ''),
      group: node.group || '',
      modified: new Date(at).toISOString(),
      change,
      excerpt: String(node.excerpt || '').slice(0, 240),
    }));
  }

  function publishLive() {
    const state = {
      mode: graphData && graphData.publicSnapshot ? 'snapshot' : live.mode,
      version: live.version,
      noteCount: live.noteCount ?? (graphData ? graphData.noteCount ?? graphData.nodes.length : null),
      fileCount: live.fileCount ?? (graphData ? graphData.fileCount ?? null : null),
      lastChangeAt: live.lastChangeAt,
      lastSyncAt: live.lastSyncAt ? new Date(live.lastSyncAt).toISOString() : null,
      watching: live.watching,
      focus: live.focus,
      recent: live.recent.slice(0, 8),
      latest: latestNotes(6),
      lastEvent: live.lastEvent,
    };
    window.cortanaLiveVault = state;
    renderHud();
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try { window.dispatchEvent(new CustomEvent('cortana:vault-sync', { detail: state })); } catch (_) {}
    }
    return state;
  }

  function onLiveSnapshot(snap) {
    live.version = snap.version;
    live.boot = snap.boot || null;
    if (typeof snap.focusSeq === 'number') live.focusSeq = snap.focusSeq;
    if (snap.noteCount != null) live.noteCount = snap.noteCount;
    if (snap.fileCount != null) live.fileCount = snap.fileCount;
    if (snap.lastChangeAt) live.lastChangeAt = snap.lastChangeAt;
    if (snap.watching != null) live.watching = snap.watching;
    live.lastSyncAt = Date.now();
    if (Array.isArray(snap.changes) && snap.changes.length) {
      live.pendingChanges.push(...snap.changes);
      if (live.pendingChanges.length > 300) live.pendingChanges.splice(0, live.pendingChanges.length - 300);
      live.recent = [...snap.changes.slice().reverse(), ...live.recent].slice(0, 12);
    }
    const focus = snap.focus && snap.focus.active ? snap.focus : null;
    const moved = (focus && focus.active) !== (live.focus && live.focus.active);
    live.focus = focus;
    if (moved) placeObsidianMarker();
    if (live.graphVersion !== live.version || live.graphBoot !== live.boot) scheduleGraphFetch();
    publishLive();
  }

  function scheduleGraphFetch() {
    if (live.graphTimer) return;
    // Quick to react, but never more than one graph read per two seconds:
    // a sync storm lands as one rebuild, inside the core's rate limit.
    const wait = Math.max(350, 2000 - (Date.now() - live.lastGraphAt));
    live.graphTimer = setTimeout(fetchLiveGraph, wait);
  }

  async function fetchLiveGraph() {
    live.graphTimer = 0;
    if (!liveAllowed()) return;
    live.lastGraphAt = Date.now();
    try {
      const since = live.graphVersion != null && live.graphBoot
        ? `?since=${live.graphVersion}&boot=${encodeURIComponent(live.graphBoot)}` : '';
      const res = await fetch(`/api/graph${since}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.unchanged) { noteGraphVersion(data); return; }
      if (data.publicSnapshot || !Array.isArray(data.nodes) || !data.nodes.length) return;
      applyLiveGraph(data);
      // The vault moved on while this graph was in flight.
      if (data.version != null && live.version != null && (data.version !== live.version || (data.boot || null) !== live.boot)) scheduleGraphFetch();
    } catch (_) { /* the next push retries */ }
  }

  function applyLiveGraph(data) {
    const changes = live.pendingChanges.splice(0);
    if (graphData && !graphData.publicSnapshot && points && graphSignature(data) === liveSignature) {
      patchGraph(data, changes);
      noteGraphVersion(data);
      announceChanges(changes, null, data);
      return;
    }
    // A rebuild renumbers the stars, so it waits while an outline or folder
    // list (which point at stars by number) is open, or while Chief drags.
    if (liveBusy()) {
      live.pendingGraph = data;
      live.pendingChanges.unshift(...changes);
      return;
    }
    live.pendingGraph = null;
    const prevData = graphData;
    const prevActive = activeNode && activeNode.path;
    const wasVisible = !!(galaxy && galaxy.visible);
    buildGalaxy(data, { changes });
    if (galaxy) galaxy.visible = wasVisible || !!window.cortanaGalaxyActive;
    noteGraphVersion(data);
    if (prevActive) reanchor(prevActive);
    announceChanges(changes, prevData, data);
  }

  // Keep a zoomed-in star framed after the layout moves underneath it.
  function reanchor(path) {
    const node = graphData.nodes.find((n) => n.path === path);
    activeNode = node || null;
    if (!node || !focusAnchor) return;
    const frame = ringFraming(nodePositions[node.id], 2.6);
    if (frame) { focusAnchor.look.copy(frame.world); applyFraming(); }
  }

  function announceChanges(changes, prevData, data) {
    const notesNow = new Set(data.nodes.map((n) => n.path));
    let added = [], removed = [];
    if (prevData && !prevData.publicSnapshot) {
      const before = new Set(prevData.nodes.map((n) => n.path));
      added = data.nodes.filter((n) => !before.has(n.path));
      removed = prevData.nodes.filter((n) => !notesNow.has(n.path));
    }
    const fresh = new Set(added.map((n) => n.path));
    const saved = new Set();
    let files = 0;
    for (const c of changes) {
      if (!c || !c.path) continue;
      if (/\.md$/i.test(c.path)) {
        if (c.type !== 'unlink' && notesNow.has(c.path) && !fresh.has(c.path)) saved.add(c.path);
      } else files++;
    }
    const label = (p) => {
      const n = data.nodes.find((x) => x.path === p);
      return n ? n.label : String(p).split('/').pop().replace(/\.md$/i, '');
    };
    const total = added.length + removed.length + saved.size;
    let text = '';
    if (total === 1) {
      text = added.length ? `+ New note · ${added[0].label}`
        : removed.length ? `− Removed · ${removed[0].label}`
          : `✎ Saved · ${label([...saved][0])}`;
    } else if (total > 1) {
      text = [added.length && `+${added.length} new`, saved.size && `${saved.size} saved`, removed.length && `−${removed.length} removed`]
        .filter(Boolean).join(' · ') + ' · synced';
    } else if (files) {
      text = `${files} vault file${files === 1 ? '' : 's'} synced`;
    }
    if (!text) return;
    live.lastEvent = { text, at: new Date().toISOString() };
    showToast(text, added.length ? 'add' : removed.length ? 'remove' : 'save');
    publishLive();
  }

  async function liveLoop() {
    if (live.running) return;
    live.running = true;
    try {
      while (liveAllowed()) {
        if (document.hidden) { await waitVisible(); continue; }
        const started = Date.now();
        let snap = null;
        try {
          const since = live.version == null ? -1 : live.version;
          const res = await fetch(`/api/vault/wait?since=${since}&boot=${encodeURIComponent(live.boot || '')}&focus=${live.focusSeq}`);
          if (!res.ok) {
            // An older core with no push route: fall back to the minute poll.
            if ([404, 405, 501, 503].includes(res.status)) { live.mode = 'poll'; publishLive(); break; }
            throw new Error(`vault wait ${res.status}`);
          }
          snap = await res.json();
          if (!snap || typeof snap.version !== 'number') { live.mode = 'poll'; publishLive(); break; }
        } catch (_) {
          if (!liveAllowed()) break;
          live.errors++;
          live.mode = 'reconnecting';
          publishLive();
          await sleep(Math.min(30000, 1500 * 2 ** Math.min(5, live.errors - 1)));
          continue;
        }
        live.errors = 0;
        live.mode = 'push';
        onLiveSnapshot(snap);
        const spent = Date.now() - started;
        if (spent < 1200) await sleep(1200 - spent);
      }
    } finally {
      live.running = false;
      if (!liveAllowed()) { live.mode = 'offline'; publishLive(); }
    }
  }

  function startLiveSync() {
    if (!liveAllowed()) {
      live.mode = graphData && graphData.publicSnapshot ? 'snapshot' : 'offline';
      publishLive();
      return;
    }
    if (live.mode === 'poll') { publishLive(); return; }
    liveLoop();
  }

  /* The fallback: re-read the graph once a minute and rebuild only when the
     set of notes, links or files actually changed. Never while Chief is
     zoomed in, browsing a folder or reading an outline, and never in snapshot
     mode (an /api/ call there can raise the login gate). */
  const LIVE_POLL_MS = 60 * 1000;
  async function pollLiveVault() {
    if (window.CORTANA_STATIC_MODE === true || document.hidden || !galaxy) return;
    if (live.mode === 'push') return;                   // the push channel already keeps the ring current
    if (focusAnchor || dragging || drilldownState || folderState) return;
    try {
      const since = live.graphVersion != null && live.graphBoot
        ? `?since=${live.graphVersion}&boot=${encodeURIComponent(live.graphBoot)}` : '';
      const res = await fetch(`/api/graph${since}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.unchanged || data.publicSnapshot || !Array.isArray(data.nodes) || !data.nodes.length) return;
      if (graphSignature(data) !== liveSignature) buildGalaxy(data);
      noteGraphVersion(data);
    } catch (_) { /* the next tick tries again */ }
    // A core restarted with the push route gets picked up within minutes.
    if (live.mode === 'poll' && Date.now() - live.lastPushProbe > 5 * 60 * 1000) {
      live.lastPushProbe = Date.now();
      live.mode = 'starting';
      liveLoop();
    }
  }
  setInterval(pollLiveVault, LIVE_POLL_MS);

  /* The point of the ring under the pointer, if any, in the ring's own frame
     (radius, height along the axis, angle around it). */
  function ringGrabAt(clientX, clientY) {
    const grip = haloWorld && haloWorld.userData.grip;
    if (!grip || !raycaster || !camera) return null;
    pointer.x = (clientX / (window.innerWidth || 1)) * 2 - 1;
    pointer.y = -(clientY / (window.innerHeight || 1)) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObject(grip)[0];
    if (!hit) return null;
    const p = haloWorld.userData.spinner.worldToLocal(hit.point.clone());
    return { r: Math.hypot(p.x, p.z), y: p.y, phi: Math.atan2(p.x, p.z), sx: clientX, sy: clientY };
  }

  // Where the grabbed point would be on screen if the ring were turned to `rot`.
  let _gripA = null;
  let _gripB = null;
  function grabOnScreen(rot, out) {
    const a = spinGrab.phi + rot;
    out.set(spinGrab.r * Math.sin(a), spinGrab.y, spinGrab.r * Math.cos(a)).applyMatrix4(haloWorld.userData.tilt.matrixWorld).project(camera);
    return out;
  }

  /* Turn the ring so the grabbed point follows the pointer along the rim:
     the pointer's motion is measured along the rim's own direction on
     screen, so a drag right on the near side and a drag left on the far side
     both pull the ring the way the hand goes. Where the rim runs straight at
     the viewer, a plain sideways drag turns it instead. */
  function spinBy(clientX, clientY) {
    const spinner = haloWorld.userData.spinner;
    if (!_gripA) { _gripA = new THREE.Vector3(); _gripB = new THREE.Vector3(); }
    const w = window.innerWidth || 1, h = window.innerHeight || 1;
    const p0 = grabOnScreen(spinner.rotation.y, _gripA);
    const p1 = grabOnScreen(spinner.rotation.y + .01, _gripB);
    const tx = (p1.x - p0.x) * w / 2 / .01, ty = -(p1.y - p0.y) * h / 2 / .01;    // px per radian
    const dx = clientX - spinGrab.sx, dy = clientY - spinGrab.sy;
    spinGrab.sx = clientX; spinGrab.sy = clientY;
    const t2 = tx * tx + ty * ty;
    const turn = t2 > 900 ? (dx * tx + dy * ty) / t2 : dx * .006 * (tx < 0 ? -1 : 1);
    spinner.rotation.y += Math.max(-.3, Math.min(.3, turn));
    noteMotion(spinner.rotation.y, 0);
  }

  function noteMotion(a, b) {
    const t = Date.now();
    motionSamples.push({ t, a, b });
    while (motionSamples.length > 2 && t - motionSamples[0].t > 120) motionSamples.shift();
  }

  // How fast the drag was moving when it was let go; zero if it was held still.
  function releaseSpeed() {
    const s = motionSamples;
    motionSamples = [];
    if (s.length < 2 || Date.now() - s[s.length - 1].t > 80) return { a: 0, b: 0 };
    const dt = (s[s.length - 1].t - s[0].t) / 1000;
    if (dt < .012) return { a: 0, b: 0 };
    return { a: (s[s.length - 1].a - s[0].a) / dt, b: (s[s.length - 1].b - s[0].b) / dt };
  }

  function startDrag(clientX, clientY, mode) {
    dragging = true;
    dragStart = { x: clientX, y: clientY };
    rotationStart = { x: galaxy.rotation.x, y: galaxy.rotation.y };
    motionSamples = [];
    dragMode = mode;
    if (mode === 'spin') spinVel = 0;            // a hand on the ring stops its coast, as on a wheel
    else orbitVel = { x: 0, y: 0 };
  }

  function orbitTo(clientX, clientY, sx, sy) {
    galaxy.rotation.y = rotationStart.y + (clientX - dragStart.x) * sx;
    galaxy.rotation.x = clampTilt(rotationStart.x + (clientY - dragStart.y) * sy);
    noteMotion(galaxy.rotation.y, galaxy.rotation.x);
  }

  function endDrag() {
    const v = releaseSpeed();
    if (dragMode === 'spin') {
      spinVel = Math.max(-SPIN_MAX, Math.min(SPIN_MAX, v.a));
      spinIdleFrom = Date.now();
    } else if (dragMode === 'orbit') {
      orbitVel = { x: Math.max(-2, Math.min(2, v.b)), y: Math.max(-2, Math.min(2, v.a)) };
    }
    dragMode = null;
    spinGrab = null;
    dragging = false;
    lastInteraction = Date.now();
  }

  function bindControls() {
    window.addEventListener('resize', updateHomeFrame);
    window.addEventListener('mousemove', (e) => {
      if (!window.cortanaGalaxyActive || !galaxy) return;
      if (dragging) {
        if (dragMode === 'spin' && spinGrab) spinBy(e.clientX, e.clientY);
        else orbitTo(e.clientX, e.clientY, .004, .003);
        lastInteraction = Date.now();
        return;
      }
      hovered = pickNode(e);
      if (hovered) {
        nodeTip.innerHTML = `<span class="ntype">◈ ${escapeHtml(hovered.group)}</span>${escapeHtml(hovered.label)}`;
        nodeTip.className = 'file'; nodeTip.style.display = 'block';
        nodeTip.style.left = Math.min(e.clientX + 14, window.innerWidth - 260) + 'px';
        nodeTip.style.top = (e.clientY - 28) + 'px'; document.body.style.cursor = 'pointer';
      } else if (!overUI(e)) {
        nodeTip.style.display = 'none';
        document.body.style.cursor = ringGrabAt(e.clientX, e.clientY) ? 'grab' : '';
      }
    });
    window.addEventListener('mousedown', (e) => {
      if (!window.cortanaGalaxyActive || !galaxy || overUI(e) || e.button === 2) return;
      spinGrab = ringGrabAt(e.clientX, e.clientY);
      startDrag(e.clientX, e.clientY, spinGrab ? 'spin' : 'orbit');
      if (spinGrab) document.body.style.cursor = 'grabbing';
    });
    window.addEventListener('mouseup', (e) => {
      if (!dragging) return;
      const moved = Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y);
      const wasSpin = dragMode === 'spin';
      endDrag();
      if (wasSpin) document.body.style.cursor = 'grab';
      if (moved < 5) { const node = pickNode(e); if (node) flyToNode(node); }
    });
    // Arrow keys: left and right spin the ring, up and down tip the view.
    window.addEventListener('keydown', (e) => {
      if (!window.cortanaGalaxyActive || !galaxy || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = document.activeElement;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      const nudge = { ArrowLeft: [-.9, 0], ArrowRight: [.9, 0], ArrowUp: [0, -.7], ArrowDown: [0, .7] }[e.key];
      if (!nudge) return;
      spinVel = Math.max(-SPIN_MAX, Math.min(SPIN_MAX, spinVel + nudge[0]));
      orbitVel = { x: Math.max(-2, Math.min(2, orbitVel.x + nudge[1])), y: orbitVel.y };
      lastInteraction = Date.now();
    });
    window.addEventListener('wheel', (e) => {
      if (!window.cortanaGalaxyActive || overUI(e)) return;
      // Multiplicative: N clicks out exactly undo N clicks in, and the last
      // click out always lands back on the Halo-centred home frame.
      zoomDist = clampDist(zoomDist * Math.exp(e.deltaY * .0014));
      applyFraming();
      lastInteraction = Date.now();
    }, { passive: true });
    window.addEventListener('dblclick', (e) => {
      if (!window.cortanaGalaxyActive || overUI(e)) return;
      goHome();
      document.getElementById('sourceCard').classList.remove('open');
      closeDrilldown();
    });

    // Phones and tablets: a finger on the ring spins it, a finger on open
    // space turns the view, two fingers pinch to travel. A tap still arrives
    // as a click, so selecting a star works as before.
    let touch = null;
    const span = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
    window.addEventListener('touchstart', (e) => {
      if (!window.cortanaGalaxyActive || !galaxy || overUI(e)) { touch = null; return; }
      if (e.touches.length === 1) {
        const t = e.touches[0];
        const grab = ringGrabAt(t.clientX, t.clientY);
        touch = { mode: grab ? 'spin' : 'orbit', grab, x: t.clientX, y: t.clientY, moved: false };
      } else if (e.touches.length === 2) {
        if (touch && touch.moved) { dragging = false; dragMode = null; spinGrab = null; motionSamples = []; }
        touch = { mode: 'pinch', d: span(e.touches[0], e.touches[1]), dist: zoomDist };
      }
    }, { passive: true });
    window.addEventListener('touchmove', (e) => {
      if (!touch || !galaxy) return;
      if (e.touches.length === 2) {
        const d = span(e.touches[0], e.touches[1]);
        if (touch.mode !== 'pinch') {
          if (touch.moved) { dragging = false; dragMode = null; spinGrab = null; motionSamples = []; }
          touch = { mode: 'pinch', d, dist: zoomDist };
        }
        zoomDist = clampDist(touch.dist * touch.d / d);
        applyFraming();
        lastInteraction = Date.now();
        return;
      }
      if (touch.mode === 'pinch' || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!touch.moved) {
        if (Math.hypot(t.clientX - touch.x, t.clientY - touch.y) < 6) return;
        touch.moved = true;
        spinGrab = touch.grab;
        startDrag(touch.x, touch.y, touch.mode);
      }
      if (touch.mode === 'spin' && spinGrab) spinBy(t.clientX, t.clientY);
      else orbitTo(t.clientX, t.clientY, .005, .004);
      lastInteraction = Date.now();
    }, { passive: true });
    const endTouch = (e) => {
      if (!touch || e.touches.length) return;
      if (touch.moved && dragMode) endDrag();
      touch = null;
    };
    window.addEventListener('touchend', endTouch, { passive: true });
    window.addEventListener('touchcancel', endTouch, { passive: true });
  }

  let _inv = null;              // allocated on the first frame (the folder test's THREE stub has no Matrix4)
  let _sun = null;
  const bootAt = Date.now();
  let sourceCardEl = null;
  const smooth01 = (x) => { const e = Math.max(0, Math.min(1, x)); return e * e * (3 - 2 * e); };
  window.cortanaGalaxyTick = () => {
    if (!galaxy) return;
    // Everything moves by the clock: dt is the real time since the last
    // frame, held to a sane range so a stall or a background tab never
    // throws the ring forward.
    const tickAt = Date.now();
    const dt = lastTickAt ? Math.max(1 / 240, Math.min(.05, (tickAt - lastTickAt) / 1000)) : 1 / 60;
    lastTickAt = tickAt;
    // The Halo's Gemini pictures load once the WebGL renderer exists and the
    // Galaxy is wanted (or after a couple of seconds of calm after boot),
    // never mid-greeting. If they are missing the ring keeps plain colours.
    if (typeof renderer !== 'undefined' && renderer && !haloPictures
      && (window.cortanaGalaxyActive || tickAt - bootAt > 2500)) loadHaloPictures();
    // A live change that had to wait for Chief to close an outline lands now.
    if (live.pendingGraph && !liveBusy()) applyLiveGraph(live.pendingGraph);
    if (!window.cortanaGalaxyActive) return;
    const spinner = haloWorld && haloWorld.userData.spinner;
    // The ring turns slowly on its own with the vault on it, and a fling
    // coasts down like a heavy wheel. While Chief's hand is on it, the hand
    // turns it (spinBy). It holds its own turn while he is zoomed into a
    // star or dragging the view, so a framed star never drifts out of shot,
    // and after a fling the slow turn eases back in instead of snapping.
    if (spinner && dragMode !== 'spin') {
      spinVel *= Math.exp(-dt / SPIN_COAST_S);
      if (Math.abs(spinVel) < 1e-3) spinVel = 0;          // 3% of the idle turn: nobody can see it go
      const idleTurn = !focusAnchor && !dragging ? SPIN_IDLE * smooth01((tickAt - spinIdleFrom) / 2200) : 0;
      spinner.rotation.y += (idleTurn + spinVel) * dt;
    }
    const idleFor = tickAt - lastInteraction;
    if (!dragging) {
      // A fling of the view coasts down, never past the tilt limits; once
      // idle at home, the view eases into a slow drift of its own.
      const fade = Math.exp(-dt / ORBIT_COAST_S);
      orbitVel.x = Math.abs(orbitVel.x * fade) < 1e-3 ? 0 : orbitVel.x * fade;
      orbitVel.y = Math.abs(orbitVel.y * fade) < 1e-3 ? 0 : orbitVel.y * fade;
      const tilt = galaxy.rotation.x + orbitVel.x * dt;
      galaxy.rotation.x = clampTilt(tilt);
      if (galaxy.rotation.x !== tilt) orbitVel.x = 0;
      const drift = focusAnchor ? 0 : ORBIT_IDLE * smooth01((idleFor - 3500) / 2500);
      galaxy.rotation.y += (orbitVel.y + drift) * dt;
    }
    // Idle breathing only belongs to the home frame — once Thomas has zoomed
    // into something, the camera stays where he parked it.
    if (!dragging && idleFor > 9500 && !focusAnchor) {
      const t = tickAt * .0001;
      targetCamera.set(HOME_LOOK.x + Math.sin(t) * .72, .25 + Math.sin(t * 1.7) * .24, zoomDist - .3 + Math.cos(t * .82) * .7);
      targetLook.set(HOME_LOOK.x + Math.sin(t * .7) * .2, Math.cos(t * .9) * .12, 0);
    }
    // The same glide at any refresh rate (.045 and .055 per frame at 60 Hz).
    camera.position.lerp(targetCamera, 1 - Math.exp(-dt * 2.76));
    lookTarget.lerp(targetLook, 1 - Math.exp(-dt * 3.39));
    camera.lookAt(lookTarget);

    // Feed the shaders: the sun and the camera in the spinner's own frame
    // (where the terrain's shadows are computed), the clock, the morph.
    if (spinner) {
      if (!_inv) { _inv = new THREE.Matrix4(); _sun = new THREE.Vector3(); }
      galaxy.updateMatrixWorld(true);
      _inv.copy(spinner.matrixWorld).invert();
      _sun.copy(SUN_RING).transformDirection(haloWorld.matrixWorld);
      ringUniforms.uSunObj.value.copy(_sun).transformDirection(_inv);
      ringUniforms.uCamObj.value.copy(camera.position).applyMatrix4(_inv);
    }
    const clock = now();
    ringUniforms.uTime.value = clock;
    if (mats.beacon) {
      const raw = Math.max(0, Math.min(1, (clock - morphStart) / MORPH_S));
      const m = 1 - Math.pow(1 - raw, 3);
      mats.beacon.uniforms.uMorph.value = m;
      mats.dust.uniforms.uMorph.value = m;
      mats.links.uniforms.uOpacity.value = LINK_OPACITY * m;
      if (typeof renderer !== 'undefined' && renderer && renderer.getPixelRatio) {
        const pr = renderer.getPixelRatio();
        const scale = (window.innerHeight || 800) * .5 * pr;
        mats.beacon.uniforms.uScale.value = scale;
        mats.dust.uniforms.uScale.value = scale;
        mats.beacon.uniforms.uMaxPx.value = 72 * pr;
        mats.dust.uniforms.uMaxPx.value = 6 * pr;
      }
    }
    // Links of the star under the pointer, or of the one whose note is open.
    if (!sourceCardEl) sourceCardEl = document.getElementById('sourceCard');
    const cardOpen = !!(sourceCardEl && sourceCardEl.classList.contains('open'));
    showFocusLinks(hovered ? hovered.id : activeNode && cardOpen ? activeNode.id : -1);
    if (focusMarker && focusMarker.visible) {
      const s = .27 + .05 * Math.sin(clock * 2.6);
      focusMarker.scale.set(s, s, 1);
      focusMarker.material.opacity = .62 + .3 * Math.sin(clock * 2.6);
    }

    if (galaxyBackdrop) {
      const distance = camera.position.distanceTo(lookTarget);
      const depth = Math.max(0, Math.min(1, (distance - 3.2) / 13.8));
      const bgScale = 1.15 - depth * .12;
      const bgX = -Math.sin(galaxy.rotation.y) * .65;
      const bgY = galaxy.rotation.x * .7;
      galaxyBackdrop.style.setProperty('--galaxy-bg-scale', bgScale.toFixed(4));
      galaxyBackdrop.style.setProperty('--galaxy-bg-x', `${bgX.toFixed(3)}%`);
      galaxyBackdrop.style.setProperty('--galaxy-bg-y', `${bgY.toFixed(3)}%`);
      galaxyBackdrop.style.setProperty('--galaxy-bg-brightness', (.72 + depth * .18).toFixed(3));
      galaxyBackdrop.style.setProperty('--galaxy-bg-blur', `${(1.25 - depth * .95).toFixed(2)}px`);
      galaxyBackdrop.style.setProperty('--galaxy-bg-opacity', (.84 + depth * .12).toFixed(3));
    }
  };

  async function init() {
    buildChrome();
    bindControls();
    updateHomeFrame();
    window.cortanaGalaxyActive = true;
    document.body.classList.add('galaxy-view');
    if (orbCore) orbCore.visible = false;
    if (orbAtmo) orbAtmo.visible = false;
    if (vaultGraph) vaultGraph.visible = false;
    const saved = localStorage.getItem('cortana-view');
    const hour = new Date().getHours();
    const dayPart = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
    const greet = (text) => { if (!booted) { booted = true; addMsg(text, 'cortana'); } };
    const usable = (d) => !!d && Array.isArray(d.nodes) && d.nodes.length > 0;
    // Boot is never held hostage by the network. /api/graph routes through
    // the CORE LINK shim, which can stall on a half-dead tunnel; past this
    // budget the ring comes up on the shipped snapshot — and the live graph
    // still replaces it the moment it lands, rather than being thrown away.
    const graphFetch = fetch('/api/graph').then((res) => {
      if (!res.ok) throw new Error('Graph unavailable');
      return res.json();
    });
    let first = null, failed = false;
    try {
      first = await Promise.race([graphFetch, sleep(8000).then(() => null)]);
    } catch (_) { failed = true; }
    if (usable(first)) {
      buildGalaxy(first);
      noteGraphVersion(first);
      // Core is the hologram front door on Pages; Galaxy stays one tap away.
      setView(saved === 'galaxy' ? 'galaxy' : 'core', false);
      window.cortanaGalaxyReady = true;
      const count = (first.noteCount ?? first.nodes.length).toLocaleString();
      greet(first.publicSnapshot
        ? `Good ${dayPart}, Chief. ${count} notes on the public snapshot; link the private core for the live vault.`
        : `Good ${dayPart}, Chief. ${count} notes indexed and syncing live. Cortana is online and ready for the mission.`);
    } else {
      const built = ensureGalaxyBuilt();
      setView(saved === 'galaxy' && built ? 'galaxy' : 'core', false);
      window.cortanaGalaxyReady = true;
      if (!built) document.getElementById('galaxyMeta').textContent = 'Galaxy offline · core systems remain available';
      if (!failed && liveAllowed()) {
        // Connected, just slow: say so, and switch over when it arrives.
        greet('Core systems online, Chief. The live vault is still streaming in; the Galaxy switches over the moment it lands.');
        graphFetch.then((data) => {
          if (!usable(data) || data.publicSnapshot) return;
          applyLiveGraph(data);
          addMsg(`Live vault linked, Chief. ${(data.noteCount ?? data.nodes.length).toLocaleString()} notes on the ring.`, 'cortana');
        }).catch(() => {});
      } else {
        greet(built
          ? 'Core systems online, Chief. The Galaxy is running on the deployed snapshot until the private core links up.'
          : 'Core systems online, Chief. The galaxy is being temperamental; how very celestial of it.');
      }
    }
    primeFolderIndex();
    window.addEventListener('cortana:remote-connected', () => { live.mode = 'starting'; startLiveSync(); });
    startLiveSync();
  }

  window.addEventListener('DOMContentLoaded', init);
})();
