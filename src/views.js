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

/** Rotate to north-up around the point at the screen centre, keeping distance and tilt. */
export function northUp(viewer) {
  const scene = viewer.scene;
  const cam = viewer.camera;
  const center = new Cesium.Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2);
  const target = scene.pickPosition(center) || cam.pickEllipsoid(center);
  if (!target) {
    cam.flyTo({ destination: cam.positionWC, orientation: { heading: 0, pitch: cam.pitch, roll: 0 }, duration: 0.8 });
    return;
  }
  const range = Cesium.Cartesian3.distance(cam.positionWC, target);
  cam.flyToBoundingSphere(new Cesium.BoundingSphere(target, 1), {
    offset: new Cesium.HeadingPitchRange(0, cam.pitch, range),
    duration: 0.9,
  });
}
