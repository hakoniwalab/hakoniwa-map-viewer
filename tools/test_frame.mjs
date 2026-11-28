import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const calls = [];
function proj4(from, to) {
  return {
    forward(point) {
      calls.push([from, to, point]);
      return [1700, 2700];
    },
    inverse(point) {
      calls.push([to, from, point]);
      return [139.7, 35.7];
    },
  };
}
proj4.defs = (name, definition) => { proj4.defs[name] = definition; };
globalThis.window = { proj4 };

const frameJs = await readFile(new URL("../src/client/src/frame.js", import.meta.url));
const { HakoniwaFrame } = await import(`data:text/javascript;base64,${frameJs.toString("base64")}`);
const origin = [35.689245, 139.690808];
const controls = [
  { enu: [35.7812714479125, -64.80771847649564], geo: [35.6886609, 139.6912033] },
  { enu: [123.29119461456119, 55.68829372942679], geo: [35.6897469, 139.6921701] },
];
const enu = { type: "local_enu", semi_major_m: 6378137, inverse_flattening: 298.257222101 };
for (const { enu: [east, north], geo: [latitude, longitude] } of controls) {
  const [lat, lon] = HakoniwaFrame.ENUToLatLon(...origin, east, north, enu);
  // Each degree spans at most 112 km here. This bounds the error in metres.
  assert.ok(Math.hypot(lat - latitude, lon - longitude) * 112000 < 0.01);
  const [e, n] = HakoniwaFrame.latlonToENU(...origin, latitude, longitude, enu);
  assert.ok(Math.hypot(e - east, n - north) < 0.01);
}
assert.deepEqual(calls, []);

const definition = "+proj=tmerc +lat_0=35.689245 +lon_0=139.690808 +ellps=GRS80 +units=m";
for (const [projection, crs] of [[undefined, "EPSG:6677"], [{ type: "proj4", definition }, definition]]) {
  calls.length = 0;
  assert.deepEqual(HakoniwaFrame.ENUToLatLon(...origin, 35, -65, projection), [35.7, 139.7]);
  assert.deepEqual(calls, [
    ["EPSG:4326", crs, [origin[1], origin[0]]],
    [crs, "EPSG:4326", [1735, 2635]],
  ]);
}
