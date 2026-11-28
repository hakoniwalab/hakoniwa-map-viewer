// src/client/src/hakoniwa/frame.js
const proj4Ref = window.proj4;

export const HakoniwaFrame = (() => {
  // EPSG:6677 を一度だけ登録
  if (!proj4Ref.defs["EPSG:6677"]) {
    proj4Ref.defs(
      "EPSG:6677",
      "+proj=tmerc +lat_0=36 +lon_0=139.8333333333333 " +
        "+k=0.9999 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs"
    );
  }

  function localTangentProjection(originLat, originLon, projection) {
    const a = projection.semi_major_m;
    const inverseFlattening = projection.inverse_flattening;
    if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(inverseFlattening) || inverseFlattening <= 1) {
      throw new TypeError("Invalid local ENU ellipsoid");
    }
    const f = 1 / inverseFlattening;
    const e2 = f * (2 - f);
    const lat0 = deg2rad(originLat);
    const lon0 = deg2rad(originLon);
    const sinLat0 = Math.sin(lat0);
    const cosLat0 = Math.cos(lat0);
    const w0 = Math.sqrt(1 - e2 * sinLat0 ** 2);
    const radius0 = a / w0;
    const eastPerRad = radius0 * cosLat0;
    const northPerRad = a * (1 - e2) / w0 ** 3;

    function project(lat, lon) {
      // Rotate the ECEF difference into the local frame. Envsim computes
      // horizontal coordinates on the ellipsoid at height zero.
      const sinLat = Math.sin(lat);
      const radius = a / Math.sqrt(1 - e2 * sinLat ** 2);
      const radial = radius * Math.cos(lat);
      const dLon = lon - lon0;
      const east = radial * Math.sin(dLon);
      const north = -sinLat0 * (radial * Math.cos(dLon) - eastPerRad) +
        cosLat0 * (1 - e2) * (radius * sinLat - radius0 * sinLat0);
      return [east, north];
    }

    return {
      forward(lat, lon) {
        return project(deg2rad(lat), deg2rad(lon));
      },
      inverse(east, north) {
        // As in Envsim, iterate on the horizontal residual; world Z carries
        // source altitude and cannot be used as topocentric Up.
        let lat = lat0 + north / northPerRad;
        let lon = lon0 + east / eastPerRad;
        for (let step = 0; step < 4; step++) {
          const [e, n] = project(lat, lon);
          lat += (north - n) / northPerRad;
          lon += (east - e) / eastPerRad;
        }
        return [rad2deg(lat), (rad2deg(lon) + 540) % 360 - 180];
      },
    };
  }

  function createProjection(originLat, originLon, projection) {
    if (projection?.type === "local_enu") {
      return localTangentProjection(originLat, originLon, projection);
    }
    const definition = projection === undefined ? "EPSG:6677" : projection?.definition;
    if (projection !== undefined && (projection?.type !== "proj4" || typeof definition !== "string")) {
      throw new TypeError("Invalid horizontal projection");
    }
    const transform = proj4Ref("EPSG:4326", definition);
    const p0 = transform.forward([originLon, originLat]);
    return {
      forward(lat, lon) {
        const p1 = transform.forward([lon, lat]);
        return [p1[0] - p0[0], p1[1] - p0[1]];
      },
      inverse(east, north) {
        const [lon, lat] = transform.inverse([p0[0] + east, p0[1] + north]);
        return [lat, lon];
      },
    };
  }

  function latlonToENU(originLat, originLon, lat, lon, projection) {
    return createProjection(originLat, originLon, projection).forward(lat, lon);
  }

  function ENUToLatLon(originLat, originLon, east, north, projection) {
    return createProjection(originLat, originLon, projection).inverse(east, north);
  }

  function deg2rad(d){ return d * Math.PI / 180; }
  function rad2deg(r){ return r * 180 / Math.PI; }

  function enuToRosFrame(enu_x, enu_y, enu_z) {
    return [enu_y, -enu_x, enu_z];
  }
  function rosToEnuFrame(x_ros, y_ros, z_ros){
    return [-y_ros, x_ros, z_ros];
  }

  return {
    createProjection,
    latlonToENU,
    ENUToLatLon,
    deg2rad,
    rad2deg,
    enuToRosFrame,
    rosToEnuFrame,
  };
})();
