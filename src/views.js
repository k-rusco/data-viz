/* global Cesium */
// Every view looks (roughly) north, so the map reads north-up like a printed map.
// Each camera sits south of its subject; the glacier recedes "up the page".

const V = (lon, lat, h, headingDeg, pitchDeg, range) => ({ lon, lat, h, headingDeg, pitchDeg, range });

export const VIEWS = {
  overview: V(8.25, 46.62, 0, 0, -62, 300000),
  aletsch: V(8.02, 46.425, 2200, 0, -36, 21000),
  rhone: V(8.38, 46.578, 2200, 0, -38, 8500),
  gorner: V(7.75, 45.975, 2600, 0, -36, 15000),
  morteratsch: V(9.935, 46.428, 2400, 0, -38, 11000),
  plainemorte: V(7.51, 46.38, 2700, 0, -44, 9500),
};

export function flyTo(viewer, key, duration = 2.4) {
  const v = VIEWS[key];
  if (!v) return Promise.resolve();
  return new Promise((resolve) => {
    viewer.camera.flyToBoundingSphere(
      // target height follows the terrain exaggeration so the subject stays centred
      new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(v.lon, v.lat, v.h * viewer.scene.verticalExaggeration), 10),
      {
        offset: new Cesium.HeadingPitchRange(
          Cesium.Math.toRadians(v.headingDeg),
          Cesium.Math.toRadians(v.pitchDeg),
          v.range
        ),
        duration,
        complete: resolve,
        cancel: resolve,
      }
    );
  });
}

export function setView(viewer, key) {
  const v = VIEWS[key];
  viewer.camera.lookAt(
    Cesium.Cartesian3.fromDegrees(v.lon, v.lat, v.h * viewer.scene.verticalExaggeration),
    new Cesium.HeadingPitchRange(Cesium.Math.toRadians(v.headingDeg), Cesium.Math.toRadians(v.pitchDeg), v.range)
  );
  viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
}

/** Move the camera toward/away from the terrain point under the cursor. */
function zoomTowardCursor(viewer, signedAmount, windowPosition, scratchDir) {
  const camera = viewer.camera;
  const scene = viewer.scene;
  const sscc = scene.screenSpaceCameraController;

  let focus = scene.pickPosition(windowPosition);
  if (!Cesium.defined(focus)) {
    const ray = camera.getPickRay(windowPosition);
    if (Cesium.defined(ray)) focus = scene.globe.pick(ray, scene);
  }

  if (!Cesium.defined(focus)) {
    if (signedAmount > 0) camera.zoomIn(signedAmount);
    else camera.zoomOut(-signedAmount);
    return;
  }

  Cesium.Cartesian3.subtract(focus, camera.positionWC, scratchDir);
  const distance = Cesium.Cartesian3.magnitude(scratchDir);
  if (!(distance > 1e-3)) return;
  Cesium.Cartesian3.normalize(scratchDir, scratchDir);

  let amount = signedAmount;
  if (amount > 0) {
    // Don't punch through the surface / min zoom distance
    amount = Math.min(amount, Math.max(0, distance - sscc.minimumZoomDistance));
  } else {
    const height = camera.positionCartographic?.height ?? 0;
    const room = sscc.maximumZoomDistance - height;
    if (room <= 0) return;
    amount = -Math.min(-amount, room);
  }
  if (amount === 0) return;

  // Move along the pick ray so the focus point stays under the cursor
  camera.move(scratchDir, amount);
}

/**
 * Cursor-anchored wheel zoom. Scroll up zooms in, scroll down zooms out.
 * Pinch zoom stays as Cesium default. Optional onAfterZoom receives
 * { windowPosition, zoomingIn, height } after each step.
 */
export function installCursorZoom(viewer, hooks = {}) {
  const controller = viewer.scene.screenSpaceCameraController;
  controller.zoomEventTypes = [Cesium.CameraEventType.PINCH];
  const win = new Cesium.Cartesian2();
  const dir = new Cesium.Cartesian3();

  viewer.canvas.addEventListener(
    "wheel",
    (e) => {
      if (!controller.enableInputs || !controller.enableZoom) return;
      if (hooks.shouldHandle && !hooks.shouldHandle()) return;
      e.preventDefault();

      const height = Math.max(viewer.camera.positionCartographic.height, 200);
      const amount = Math.min(height * 0.35, Math.abs(e.deltaY) * height * 0.0025);
      // Natural: scroll up (deltaY < 0) zooms in
      const zoomingIn = e.deltaY < 0;

      const rect = viewer.canvas.getBoundingClientRect();
      win.x = e.clientX - rect.left;
      win.y = e.clientY - rect.top;

      zoomTowardCursor(viewer, zoomingIn ? amount : -amount, win, dir);
      viewer.scene.requestRender();

      const h = viewer.camera.positionCartographic?.height ?? height;
      hooks.onAfterZoom?.({
        windowPosition: Cesium.Cartesian2.clone(win),
        zoomingIn,
        height: h,
      });
    },
    { passive: false }
  );
}

/** Focus framing: higher pitch (Y) + closer range (X); heading (Z) stays as-is. */
const FOCUS_PITCH_DEG = -60;
const FOCUS_RANGE_MULT = 3.3;
const FOCUS_RANGE_MIN = 7000;

/**
 * Fly to a glacier polygon, then slowly orbit until the user takes over.
 * @returns {{ focusEntity: (entity) => Promise<void>, stop: () => void }}
 */
export function createOrbitController(viewer, { onTick } = {}) {
  let animId = 0;
  let inputHandler = null;
  let generation = 0;

  function stop() {
    generation++;
    if (animId) {
      cancelAnimationFrame(animId);
      animId = 0;
    }
    if (inputHandler) {
      inputHandler.destroy();
      inputHandler = null;
    }
    viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
  }

  function sphereFromEntity(entity) {
    const now = Cesium.JulianDate.now();
    const hierarchy = entity.polygon?.hierarchy?.getValue?.(now) ?? entity.polygon?.hierarchy;
    const positions = hierarchy?.positions;
    if (positions?.length) return Cesium.BoundingSphere.fromPoints(positions);

    const pos = entity.position?.getValue?.(now) ?? entity.position;
    if (pos) return new Cesium.BoundingSphere(pos, 2500);
    return null;
  }

  function startOrbit(center, range, gen) {
    const pitch = Cesium.Math.toRadians(FOCUS_PITCH_DEG);
    let h = viewer.camera.heading;
    const p = pitch;
    const r = Cesium.Cartesian3.distance(viewer.camera.positionWC, center) || range;

    viewer.camera.lookAt(center, new Cesium.HeadingPitchRange(h, p, r));

    let last = performance.now();
    const tick = (now) => {
      if (gen !== generation) return;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      h += dt * 0.14; // ~8°/s
      viewer.camera.lookAt(center, new Cesium.HeadingPitchRange(h, p, r));
      onTick?.();
      animId = requestAnimationFrame(tick);
    };
    animId = requestAnimationFrame(tick);

    // Any drag / wheel / pinch hands control back to the user
    inputHandler = new Cesium.ScreenSpaceEventHandler(viewer.canvas);
    const release = () => {
      if (gen !== generation) return;
      stop();
    };
    inputHandler.setInputAction(release, Cesium.ScreenSpaceEventType.LEFT_DOWN);
    inputHandler.setInputAction(release, Cesium.ScreenSpaceEventType.RIGHT_DOWN);
    inputHandler.setInputAction(release, Cesium.ScreenSpaceEventType.MIDDLE_DOWN);
    inputHandler.setInputAction(release, Cesium.ScreenSpaceEventType.WHEEL);
    inputHandler.setInputAction(release, Cesium.ScreenSpaceEventType.PINCH_START);
  }

  async function focusEntity(entity) {
    const sphere = sphereFromEntity(entity);
    if (!sphere) return false;

    stop();
    const gen = ++generation;

    const radius = Math.max(sphere.radius, 500);
    // Closer on the approach axis (X); leave lateral heading (Z) as-is
    const range = Math.min(Math.max(radius * FOCUS_RANGE_MULT, FOCUS_RANGE_MIN), 100000);
    const pitch = Cesium.Math.toRadians(FOCUS_PITCH_DEG);
    const heading = viewer.camera.heading;

    await new Promise((resolve) => {
      viewer.camera.flyToBoundingSphere(sphere, {
        offset: new Cesium.HeadingPitchRange(heading, pitch, range),
        duration: 2.4,
        complete: resolve,
        cancel: resolve,
      });
    });
    if (gen !== generation) return false;

    startOrbit(Cesium.Cartesian3.clone(sphere.center), range, gen);
    return true;
  }

  return { focusEntity, stop };
}
