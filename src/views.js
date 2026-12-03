/* global Cesium */
// Curated viewpoints. Each glacier is framed from below its snout, looking UP the glacier
// along its flow line: the tongue sits in the foreground, the accumulation basin and the
// peaks that feed it fill the back of the frame. A moderate oblique pitch (≈ −30°) keeps
// the whole ice surface readable for data draped on it, while still showing relief.
//
//   lon/lat/h  target point (h in real metres; multiplied by the terrain exaggeration)
//   heading    camera look direction, degrees clockwise from north
//   pitch      degrees (negative = looking down)
//   range      metres from the target
//   sweep      degrees of slow "reveal" rotation after arriving (0 = none)

const V = (o) => ({ sweep: 20, ...o });

export const VIEWS = {
  overview: V({ lon: 8.25, lat: 46.62, h: 0, heading: 0, pitch: -62, range: 300000, sweep: 0 }),
  // flows N → S from Konkordiaplatz: look north up the tongue toward the Jungfrau
  aletsch: V({ sgi: "B36-26", lon: 8.02, lat: 46.448, h: 2500, heading: 12, pitch: -31, range: 31000 }),
  // flows N → S into the Gletsch valley: look north at the icefall and the Dammastock
  rhone: V({ sgi: "B43-03", lon: 8.392, lat: 46.598, h: 2500, heading: 8, pitch: -33, range: 15500 }),
  // flows E → W toward Zermatt: look east at the Monte Rosa massif
  gorner: V({ sgi: "B56-07", lon: 7.772, lat: 45.962, h: 2500, heading: 98, pitch: -34, range: 22500 }),
  // flows S → N toward Pontresina: look south at Piz Bernina
  morteratsch: V({ sgi: "E22-03", lon: 9.93, lat: 46.426, h: 2300, heading: 188, pitch: -33, range: 15000 }),
  // flat plateau glacier: look NNW across the ice toward the Wildstrubel
  plainemorte: V({ sgi: "A55f-03", lon: 7.513, lat: 46.385, h: 2700, heading: 340, pitch: -34, range: 9000 }),
};

export const viewKeyForSgi = (sgi) => Object.keys(VIEWS).find((k) => VIEWS[k].sgi === sgi) ?? null;

/** Jump (no animation) to a view. */
export function setView(viewer, key) {
  const v = VIEWS[key];
  viewer.camera.lookAt(
    Cesium.Cartesian3.fromDegrees(v.lon, v.lat, v.h * viewer.scene.verticalExaggeration),
    new Cesium.HeadingPitchRange(Cesium.Math.toRadians(v.heading), Cesium.Math.toRadians(v.pitch), v.range)
  );
  viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
}
