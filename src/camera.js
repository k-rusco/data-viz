/* global Cesium */
// Camera director: every camera motion that isn't a raw drag lives here.
//
//  • Glide zoom: the mouse wheel feeds a "pending zoom" that is eased out over a few
//    frames. The point under the cursor stays under the cursor (anchored zoom).
//  • Glacier magnet: when zooming IN near a glacier, the anchor is pulled toward that
//    glacier and the camera glides it toward the screen centre. The pull fades as the
//    glacier grows on screen and never applies when zooming out or panning, so you are
//    never trapped.
//  • Altitude-aware tilt: high up the map is near top-down (readable); as you descend
//    the camera tilts toward an oblique, immersive angle. It only moves while you zoom.
//  • Cinematic flights to a glacier, ending with a slow reveal sweep + dolly-in.
//  • Orbit: a slow 360° rotation around the glacier (or whatever is at screen centre).
//    Wheel zoom keeps working during an orbit, aimed at the orbit centre.
//  • Turn & tilt (the 3D part): right-drag, middle-drag, Shift+drag or Ctrl+drag turns
//    and tilts around the point at the screen centre (Cesium's own handler); Shift+wheel or
//    a sideways two-finger swipe turns; the compass widget and the keyboard (Q/E turn,
//    R/F tilt, W/A/S/D or arrows move, +/− zoom, N north, T top-down ↔ 3D) feed a
//    "pending turn/tilt" that is eased out like the glide zoom. Tilt is kept between
//    looking straight down and just above the horizon, and never below the terrain.
//    Once the user tilts by hand, zooming stops changing the tilt (their angle is kept).
//
// All motion is rigid camera rotation/scaling about a world point, applied in preRender,
// so it composes with Cesium's own controls instead of fighting them.

import { VIEWS } from "./views.js?v=20261208p";

const { Cartesian2, Cartesian3, Matrix3, Matrix4, Quaternion, Cartographic, HeadingPitchRange, Ellipsoid } = Cesium;
const toRad = Cesium.Math.toRadians;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const easeOutCubic = (t) => 1 - (1 - t) ** 3;
const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

// tuning
const ZOOM_PER_PIXEL = 0.0017; // log-distance per wheel pixel
const ZOOM_SMOOTH = 8; // higher = snappier glide
const MIN_DIST = 380; // metres to the anchor
const MAX_HEIGHT = 520000;
const PITCH_LOW = -27; // pitch near the ground (deg)
const PITCH_HIGH = -64; // pitch at country scale (deg)
const H_LOW = 12000;
const H_HIGH = 260000;
const MAGNET_STRENGTH = 0.9;
const ORBIT_PERIOD = 40; // seconds per revolution
const SPIN_SMOOTH = 9; // turn/tilt glide (higher = snappier)
const PITCH_MIN = toRad(-89.5); // straight down
const PITCH_MAX = toRad(-6); // just above the horizon
const KEY_TURN = toRad(75); // rad/s while Q/E (or Shift+←/→) is held
const KEY_TILT = toRad(45); // rad/s while R/F (or Shift+↑/↓) is held
const KEY_PAN = 0.9; // × height above ground, per second
const CLEARANCE = 120; // metres the camera keeps above the terrain when tilting

const s1 = new Cartesian3();
const s2 = new Cartesian3();
const s3 = new Cartesian3();
const s4 = new Cartesian3();
const sQ = new Quaternion();
const sM = new Matrix3();

function rotateAround(camera, pivot, axis, angle) {
  if (!angle) return;
  const m = Matrix3.fromQuaternion(Quaternion.fromAxisAngle(axis, angle, sQ), sM);
  const rel = Cartesian3.subtract(camera.position, pivot, s1);
  Matrix3.multiplyByVector(m, rel, rel);
  Cartesian3.add(pivot, rel, camera.position);
  Matrix3.multiplyByVector(m, camera.direction, camera.direction);
  Matrix3.multiplyByVector(m, camera.up, camera.up);
  Matrix3.multiplyByVector(m, camera.right, camera.right);
}

function scaleAbout(camera, pivot, k) {
  const rel = Cartesian3.subtract(camera.position, pivot, s1);
  Cartesian3.multiplyByScalar(rel, k, rel);
  Cartesian3.add(pivot, rel, camera.position);
}

function targetPitch(height) {
  const t = clamp((Math.log(height) - Math.log(H_LOW)) / (Math.log(H_HIGH) - Math.log(H_LOW)), 0, 1);
  const s = t * t * (3 - 2 * t);
  return toRad(lerp(PITCH_LOW, PITCH_HIGH, s));
}

const toWindow =
  Cesium.SceneTransforms.worldToWindowCoordinates?.bind(Cesium.SceneTransforms) ??
  Cesium.SceneTransforms.wgs84ToWindowCoordinates.bind(Cesium.SceneTransforms);

export class CameraDirector {
  /**
   * @param viewer   Cesium viewer
   * @param glaciers [{name, lon, lat, area}] candidate glaciers for the zoom magnet
   * @param onOrbitChange (on:boolean) => void
   */
  constructor(viewer, { glaciers = [], onOrbitChange = () => {} } = {}) {
    this.viewer = viewer;
    this.scene = viewer.scene;
    this.camera = viewer.camera;
    this.canvas = viewer.scene.canvas;
    this.onOrbitChange = onOrbitChange;
    this.glaciers = glaciers.map((g) => ({ ...g, carto: Cartographic.fromDegrees(g.lon, g.lat), pos: new Cartesian3() }));

    // zoom state
    this.pending = 0;
    this.anchor = null;
    this.anchorPx = null;
    this.lastWheel = 0;
    this.magnet = null; // {pos, w}

    this.settle = null;
    this.orbit = null; // active rotation
    this.orbitOn = false; // the user's orbit mode (survives flights)
    this.flying = false;

    // turn/tilt state (compass, keyboard, Shift+wheel)
    this.spin = { h: 0, p: 0, pivot: null, at: 0 };
    this.keys = new Set();
    this.panV = new Cartesian3();
    this.userTilted = false; // after a manual tilt, zooming keeps the user's angle
    this.onHeading = () => {};
    this.enabled = true; // false during onboarding: no user zoom/pan/keys (orbit still ticks)

    const ctrl = this.scene.screenSpaceCameraController;
    const T = Cesium.CameraEventType;
    const K = Cesium.KeyboardEventModifier;
    // wheel zoom is ours; pinch zooms; left-drag pans; turning and tilting has every common
    // gesture: right-drag, middle-drag, Shift+drag, Ctrl+drag, two-finger twist/tilt
    ctrl.zoomEventTypes = [T.PINCH];
    ctrl.tiltEventTypes = [T.RIGHT_DRAG, T.MIDDLE_DRAG, T.PINCH, { eventType: T.LEFT_DRAG, modifier: K.SHIFT }, { eventType: T.LEFT_DRAG, modifier: K.CTRL }];
    ctrl.lookEventTypes = undefined; // (Shift+drag used to "look around" from a fixed spot)
    // a drag tilts no further than the buttons and keys do: just above the horizon
    ctrl.maximumTiltAngle = Math.PI / 2 + PITCH_MAX;
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    this.canvas.addEventListener("pointerdown", (e) => {
      if (e.button === 1 || e.button === 2 || e.shiftKey || e.ctrlKey) this.userTilted = true;
    });
    window.addEventListener("keydown", (e) => this.#onKey(e, true));
    window.addEventListener("keyup", (e) => this.#onKey(e, false));
    window.addEventListener("blur", () => this.keys.clear());
    ctrl.inertiaSpin = 0.93;
    ctrl.inertiaTranslate = 0.93;
    ctrl.inertiaZoom = 0.85;

    this.canvas.addEventListener("wheel", (e) => this.#onWheel(e), { passive: false });
    this.canvas.addEventListener("pointerdown", () => this.#onUserGrab());
    this.canvas.addEventListener("touchstart", () => this.#onUserGrab(), { passive: true });

    let last = performance.now();
    this.scene.preRender.addEventListener(() => {
      const now = performance.now();
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      this.#tick(now, dt);
    });
  }

  // ------------------------------------------------------------------ public API

  /** Enable/disable user camera control. Programmatic fly/orbit still work. */
  setEnabled(on) {
    this.enabled = !!on;
    this.scene.screenSpaceCameraController.enableInputs = this.enabled;
    if (!this.enabled) {
      this.pending = 0;
      this.magnet = null;
      this.spin.h = this.spin.p = 0;
      this.keys.clear();
      this.panV = new Cartesian3();
    }
  }

  /** Cinematic flight to a curated view. */
  flyToView(key) {
    const v = VIEWS[key];
    if (!v) return;
    const exag = this.scene.verticalExaggeration;
    const target = Cartesian3.fromDegrees(v.lon, v.lat, v.h * exag);
    this.#flyFrame(target, { heading: v.heading, pitch: v.pitch, range: v.range, sweep: v.sweep });
  }

  /** Frame any glacier from its properties ({_bbox:[w,s,e,n], masl_mean, ...}). */
  frameGlacier(props) {
    const [w, s, e, n] = props._bbox;
    const lat = (s + n) / 2;
    const lon = (w + e) / 2;
    const wm = (e - w) * 111320 * Math.cos(toRad(lat));
    const hm = (n - s) * 110540;
    const diag = Math.hypot(wm, hm);
    const hMean = props.masl_mean ?? ((props.masl_min ?? 2500) + (props.masl_max ?? 3000)) / 2;
    const target = Cartesian3.fromDegrees(lon, lat, hMean * this.scene.verticalExaggeration);
    this.#flyFrame(target, {
      heading: Cesium.Math.toDegrees(this.camera.heading), // keep orientation: no disorienting spin
      pitch: -31,
      range: clamp(diag * 1.35, 2600, 45000),
      sweep: 16,
    });
  }

  /** Smooth zoom toward a screen point (e.g. double-click on bare terrain). */
  zoomAt(px, amount = 1.0) {
    this.#interruptAuto();
    this.anchor = this.#pickGround(px);
    this.anchorPx = px;
    this.magnet = null;
    this.pending = clamp(this.pending + amount, -3, 3);
  }

  /** turn by `deg` degrees (positive = clockwise, like a compass), eased */
  turn(deg) {
    this.#takeOver();
    this.spin.h += toRad(deg);
  }

  /** tilt by `deg` degrees (positive = towards the horizon), eased */
  tilt(deg) {
    this.#takeOver();
    this.userTilted = true;
    this.spin.p += toRad(deg);
  }

  /** zoom in (positive) or out by `amount`, towards the screen centre, eased */
  zoomBy(amount) {
    this.#takeOver();
    this.anchor = this.#pickGround(this.#screenCenter());
    this.anchorPx = null;
    this.magnet = null;
    this.pending = clamp(this.pending + amount, -3, 3);
  }

  /** turn to face north */
  north() {
    this.#takeOver();
    let h = this.camera.heading % (2 * Math.PI);
    if (h > Math.PI) h -= 2 * Math.PI;
    this.spin.h = -h;
  }

  /** switch between a map view (straight down) and the 3D view (oblique) */
  toggleTopDown() {
    this.#takeOver();
    this.userTilted = true;
    const want = this.camera.pitch > toRad(-70) ? PITCH_MIN : toRad(-32);
    this.spin.p = want - this.camera.pitch;
  }

  toggleOrbit(force) {
    const on = force ?? !this.orbitOn;
    if (on === this.orbitOn) return;
    this.orbitOn = on;
    this.onOrbitChange(on);
    if (on) {
      this.settle = null;
      if (!this.flying) this.#startOrbit();
    } else if (this.orbit) {
      this.orbit.stopAt = performance.now(); // ease to a stop
    }
  }

  // ------------------------------------------------------------------ internals

  #pickGround(px) {
    const ray = this.camera.getPickRay(px);
    if (!ray) return null;
    return this.scene.globe.pick(ray, this.scene) ?? this.camera.pickEllipsoid(px) ?? null;
  }

  #screenCenter() {
    return new Cartesian2(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2);
  }

  #interruptAuto() {
    if (this.flying) {
      this.camera.cancelFlight();
      this.flying = false;
    }
    this.settle = null;
  }

  /** a turn/tilt/move from a button or key: stop anything automatic (flight, sweep, orbit) */
  #takeOver() {
    this.#interruptAuto();
    this.orbit = null;
    if (this.orbitOn) {
      this.orbitOn = false;
      this.onOrbitChange(false);
    }
  }

  #onKey(e, down) {
    if (!this.enabled) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (t?.closest?.('[role="slider"]')) return; // the timeline uses the arrows itself
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const held = ["q", "e", "r", "f", "w", "a", "s", "d", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "+", "=", "-", "_"];
    if (held.includes(k)) {
      if (down) {
        if (!this.keys.has(k)) this.#takeOver();
        this.keys.add(k);
        this.shiftKeys = e.shiftKey;
      } else this.keys.delete(k);
      if (k.startsWith("Arrow")) e.preventDefault(); // no page scrolling
      return;
    }
    if (!down || e.repeat) return;
    if (k === "n") this.north();
    else if (k === "t") this.toggleTopDown();
  }

  #onUserGrab() {
    if (!this.enabled) return;
    // a deliberate drag takes over: stop everything automatic, immediately
    this.#interruptAuto();
    this.pending = 0;
    this.magnet = null;
    this.orbit = null;
    if (this.orbitOn) {
      this.orbitOn = false;
      this.onOrbitChange(false);
    }
  }

  #flyFrame(target, { heading, pitch, range, sweep = 20, dolly = 0.9 }) {
    const cam = this.camera;
    this.#interruptAuto();
    this.pending = 0;
    this.magnet = null;
    this.orbit = null;
    this.spin.h = this.spin.p = 0;
    this.userTilted = false; // a flight sets a fresh, designed angle
    if (sweep === 0) dolly = 1;

    const dist = Cartesian3.distance(cam.positionWC, target);
    const startRange = range / dolly;
    this.flying = true;
    cam.flyToBoundingSphere(new Cesium.BoundingSphere(target, 1), {
      offset: new HeadingPitchRange(toRad(heading + sweep), toRad(pitch), startRange),
      duration: clamp(1.7 + dist / 70000, 2.2, 4.6),
      maximumHeight: clamp(dist * 0.45, startRange * 1.15, 180000),
      easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
      complete: () => {
        this.flying = false;
        cam.lookAtTransform(Matrix4.IDENTITY);
        if (this.orbitOn) this.#startOrbit(target);
        else if (sweep || dolly !== 1) {
          this.settle = {
            pivot: Cartesian3.clone(target),
            axis: Ellipsoid.WGS84.geodeticSurfaceNormal(target, new Cartesian3()),
            sweep: toRad(sweep),
            dolly,
            t0: performance.now(),
            dur: 5200,
            applied: 0,
            scale: 1,
          };
        }
      },
      cancel: () => {
        this.flying = false;
      },
    });
  }

  #startOrbit(pivot) {
    pivot = pivot ?? this.#pickGround(this.#screenCenter());
    if (!pivot) {
      this.orbitOn = false;
      this.onOrbitChange(false);
      return;
    }
    this.orbit = {
      pivot: Cartesian3.clone(pivot),
      axis: Ellipsoid.WGS84.geodeticSurfaceNormal(pivot, new Cartesian3()),
      t0: performance.now(),
      stopAt: 0,
    };
  }

  #onWheel(e) {
    if (!this.enabled) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    if (this.flying) {
      this.camera.cancelFlight();
      this.flying = false;
    }
    this.settle = null;

    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    // Shift+wheel, or a sideways two-finger swipe on a trackpad: turn instead of zoom
    const dxs = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
    if (!e.ctrlKey && (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.5)) {
      this.orbit = null;
      if (this.orbitOn) {
        this.orbitOn = false;
        this.onOrbitChange(false);
      }
      this.spin.h += clamp(dxs, -120, 120) * toRad(0.18);
      return;
    }
    let dy = e.deltaY * unit;
    if (e.ctrlKey) dy *= 3; // trackpad pinch arrives as small ctrl+wheel deltas
    const amount = clamp(-dy * ZOOM_PER_PIXEL, -0.6, 0.6);
    if (!amount) return;

    const rect = this.canvas.getBoundingClientRect();
    const px = new Cartesian2(e.clientX - rect.left, e.clientY - rect.top);
    const now = performance.now();

    if (this.orbit) {
      // zooming during an orbit aims at the orbit centre so the orbit stays framed
      this.anchor = this.orbit.pivot;
      this.magnet = null;
    } else {
      const newGesture = now - this.lastWheel > 220 || Math.sign(amount) !== Math.sign(this.pending);
      const moved = !this.anchorPx || Cartesian2.distance(px, this.anchorPx) > 24;
      if (newGesture || moved || !this.anchor) {
        this.anchor = this.#pickGround(px);
        this.anchorPx = px;
      }
      // the magnet search is cheap now but still needn't run on every wheel tick
      if (amount <= 0) this.magnet = null;
      else if (!this.magnetAt || now - this.magnetAt > 120 || Cartesian2.distance(px, this.magnetPx) > 20) {
        this.magnet = this.#findMagnet(px);
        this.magnetAt = now;
        this.magnetPx = px;
      }
    }
    this.lastWheel = now;
    this.pending = clamp(this.pending + amount, -3, 3);
  }

  /** W/A/S/D or arrows: glide over the ground, faster when higher up */
  #movePan(dt) {
    const cam = this.camera;
    const K = this.keys;
    let fx = 0;
    let fy = 0;
    if (!this.shiftKeys || !K.size) {
      if (K.has("w") || K.has("ArrowUp")) fy += 1;
      if (K.has("s") || K.has("ArrowDown")) fy -= 1;
      if (K.has("d") || K.has("ArrowRight")) fx += 1;
      if (K.has("a") || K.has("ArrowLeft")) fx -= 1;
    } else {
      if (K.has("w")) fy += 1;
      if (K.has("s")) fy -= 1;
      if (K.has("d")) fx += 1;
      if (K.has("a")) fx -= 1;
    }
    const up = Ellipsoid.WGS84.geodeticSurfaceNormal(cam.positionWC, s3);
    // forward along the ground: the view direction (or, looking straight down, the
    // screen's up) with its vertical part removed
    const fwd = Cartesian3.clone(Math.abs(Cartesian3.dot(cam.directionWC, up)) > 0.97 ? cam.upWC : cam.directionWC, s1);
    Cartesian3.subtract(fwd, Cartesian3.multiplyByScalar(up, Cartesian3.dot(fwd, up), s4), fwd);
    Cartesian3.normalize(fwd, fwd);
    const right = Cartesian3.cross(fwd, up, s2);
    const c = cam.positionCartographic;
    const ground = this.scene.globe.getHeight(c) ?? 0;
    const speed = KEY_PAN * Math.max(400, c.height - ground);
    const want = new Cartesian3();
    Cartesian3.multiplyByScalar(fwd, fy * speed, want);
    Cartesian3.add(want, Cartesian3.multiplyByScalar(right, fx * speed, s4), want);
    // ease in and out of the movement
    Cartesian3.lerp(this.panV, want, 1 - Math.exp(-dt * 8), this.panV);
    if (Cartesian3.magnitude(this.panV) < 0.5) {
      this.panV = new Cartesian3();
      return;
    }
    Cartesian3.add(cam.position, Cartesian3.multiplyByScalar(this.panV, dt, s4), cam.position);
  }

  /** The glacier the cursor is "aiming at", if any, with a pull weight 0–1. */
  #findMagnet(px) {
    const cam = this.camera;
    const globe = this.scene.globe;
    const exag = this.scene.verticalExaggeration;
    const H = this.canvas.clientHeight;
    const minDim = Math.min(this.canvas.clientWidth, H);
    const fovy = cam.frustum.fovy ?? toRad(60);
    const k = (2 * Math.tan(fovy / 2)) / H;
    let best = null;
    let bestScore = 0;
    // Terrain heights are looked up ONCE per glacier and cached (globe.getHeight is a
    // ray-terrain intersection; doing it for 145 glaciers on every wheel tick made zooming
    // stutter). Unknown heights use a typical value, and a few are filled in per call.
    let lookups = 6;
    for (const g of this.glaciers) {
      if (g.h === undefined && lookups > 0) {
        lookups--;
        const h = globe.getHeight(g.carto);
        if (h !== undefined) g.h = h;
      }
      if (g.posH !== (g.h ?? -1)) {
        g.carto.height = g.h ?? 2600 * exag;
        Cartographic.toCartesian(g.carto, Ellipsoid.WGS84, g.pos);
        g.posH = g.h ?? -1;
      }
      // must be in front of the camera
      const rel = Cartesian3.subtract(g.pos, cam.positionWC, s2);
      if (Cartesian3.dot(rel, cam.directionWC) <= 0) continue;
      const win = toWindow(this.scene, g.pos);
      if (!win) continue;
      const d = Cartesian2.distance(win, px);
      const dist = Cartesian3.magnitude(rel);
      const mpp = dist * k; // metres per pixel at the glacier
      const rPx = (Math.sqrt(g.area / Math.PI) * 1000 * 1.3) / mpp;
      const reach = rPx * 1.2 + 90;
      if (d > reach) continue;
      // fade the pull out once the glacier already fills a good part of the screen
      const fade = clamp((0.32 * minDim - rPx) / (0.14 * minDim), 0, 1);
      if (!fade) continue;
      const w = (1 - d / reach) ** 1.4 * fade;
      const score = w * (1 + 0.18 * Math.log1p(g.area));
      if (score > bestScore) {
        bestScore = score;
        best = { pos: Cartesian3.clone(g.pos), w: w * MAGNET_STRENGTH };
      }
    }
    return best;
  }

  #tick(now, dt) {
    const cam = this.camera;

    // ---- held keys: turn, tilt, zoom, move
    if (this.enabled) {
      if (this.keys.size) {
        const K = this.keys;
        const sh = this.shiftKeys;
        const has = (...ks) => ks.some((k) => K.has(k));
        if (has("q") || (sh && has("ArrowLeft"))) this.spin.h -= KEY_TURN * dt;
        if (has("e") || (sh && has("ArrowRight"))) this.spin.h += KEY_TURN * dt;
        if (has("r") || (sh && has("ArrowUp"))) (this.spin.p += KEY_TILT * dt), (this.userTilted = true);
        if (has("f") || (sh && has("ArrowDown"))) (this.spin.p -= KEY_TILT * dt), (this.userTilted = true);
        if (has("+", "=") || has("-", "_")) {
          if (!this.anchor || this.anchorPx) {
            this.anchor = this.#pickGround(this.#screenCenter());
            this.anchorPx = null;
          }
          this.magnet = null;
          this.pending = clamp(this.pending + (has("+", "=") ? 1 : -1) * 1.8 * dt, -3, 3);
        }
      }
      this.#movePan(dt);
    }

    // ---- eased turn/tilt around the point at the screen centre
    if (this.enabled && (Math.abs(this.spin.h) > 1e-5 || Math.abs(this.spin.p) > 1e-5)) {
      const sp = this.spin;
      if (!sp.pivot || now - sp.at > 350) sp.pivot = this.#pickGround(this.#screenCenter());
      sp.at = now;
      const f = 1 - Math.exp(-dt * SPIN_SMOOTH);
      const dh = sp.h * f;
      let dp = sp.p * f;
      sp.h -= dh;
      sp.p -= dp;
      if (sp.pivot) {
        rotateAround(cam, sp.pivot, Ellipsoid.WGS84.geodeticSurfaceNormal(sp.pivot, s3), -dh);
        const p0 = cam.pitch;
        const p1 = clamp(p0 + dp, PITCH_MIN, PITCH_MAX);
        dp = p1 - p0;
        if (Math.abs(dp) > 1e-7) {
          rotateAround(cam, sp.pivot, Cartesian3.clone(cam.right, s2), dp);
          // never tilt into the mountains: undo a step that takes the camera below them
          const c = cam.positionCartographic;
          const g = this.scene.globe.getHeight(c);
          if (g !== undefined && c.height < g + CLEARANCE) {
            rotateAround(cam, sp.pivot, Cartesian3.clone(cam.right, s2), -dp);
            sp.p = 0;
          }
        }
        if ((p1 === PITCH_MIN && sp.p < 0) || (p1 === PITCH_MAX && sp.p > 0)) sp.p = 0;
      } else sp.h = sp.p = 0;
    }
    this.onHeading(cam.heading, cam.pitch);

    // ---- glide zoom
    if (Math.abs(this.pending) > 1e-4) {
      const f = 1 - Math.exp(-dt * ZOOM_SMOOTH);
      let a = this.pending * f;
      this.pending -= a;

      let anchor = this.anchor;
      if (!anchor) {
        anchor = Cartesian3.add(cam.positionWC, Cartesian3.multiplyByScalar(cam.directionWC, cam.positionCartographic.height, s2), new Cartesian3());
      }
      const mag = a > 0 ? this.magnet : null;
      if (mag) anchor = Cartesian3.lerp(anchor, mag.pos, mag.w, new Cartesian3());

      const dist = Cartesian3.distance(cam.position, anchor);
      const height = cam.positionCartographic.height;
      if (a > 0 && dist * Math.exp(-a) < MIN_DIST) a = Math.max(0, Math.log(dist / MIN_DIST));
      if (a < 0 && height > MAX_HEIGHT) a = 0;
      if (!a) this.pending = 0;
      else {
        scaleAbout(cam, anchor, Math.exp(-a));

        // magnet glide: slide the glacier toward the screen centre while zooming in
        if (mag) {
          // where the screen centre meets the glacier's level: a ray–plane intersection,
          // not a terrain pick (that ran every frame and was the main cause of lag)
          const ray = cam.getPickRay(this.#screenCenter());
          const plane = Cesium.Plane.fromPointNormal(mag.pos, Ellipsoid.WGS84.geodeticSurfaceNormal(mag.pos, s3));
          const c = ray && Cesium.IntersectionTests.rayPlane(ray, plane, s4);
          if (c) {
            const shift = Cartesian3.subtract(mag.pos, c, new Cartesian3());
            const up = Ellipsoid.WGS84.geodeticSurfaceNormal(mag.pos, s2);
            Cartesian3.subtract(shift, Cartesian3.multiplyByScalar(up, Cartesian3.dot(shift, up), s2), shift);
            Cartesian3.multiplyByScalar(shift, Math.min(1, a * mag.w * 0.9), shift);
            Cartesian3.add(cam.position, shift, cam.position);
            if (this.anchor) Cartesian3.add(this.anchor, shift, this.anchor);
          }
        }

        // altitude-aware tilt, only as a side effect of zooming (and not once the user
        // has chosen an angle by hand)
        const want = targetPitch(cam.positionCartographic.height);
        const cur = cam.pitch;
        if (!this.userTilted && ((a > 0 && cur < want) || (a < 0 && cur > want))) {
          const delta = (want - cur) * Math.min(1, Math.abs(a) * 1.15);
          rotateAround(cam, anchor, Cartesian3.clone(cam.right, s2), delta);
        }
      }
    }

    // ---- reveal sweep after a flight
    const st = this.settle;
    if (st) {
      const t = clamp((now - st.t0) / st.dur, 0, 1);
      const k = easeOutCubic(t);
      const ang = st.sweep * k;
      rotateAround(cam, st.pivot, st.axis, ang - st.applied);
      st.applied = ang;
      const sc = 1 - (1 - st.dolly) * k;
      scaleAbout(cam, st.pivot, sc / st.scale);
      st.scale = sc;
      if (t >= 1) this.settle = null;
    }

    // ---- orbit
    const ob = this.orbit;
    if (ob) {
      let speed = easeInOut(clamp((now - ob.t0) / 1600, 0, 1));
      if (ob.stopAt) {
        const s = 1 - (now - ob.stopAt) / 900;
        if (s <= 0) {
          this.orbit = null;
          return;
        }
        speed *= easeInOut(s);
      }
      rotateAround(cam, ob.pivot, ob.axis, -((2 * Math.PI) / ORBIT_PERIOD) * speed * dt);
    }
  }
}
