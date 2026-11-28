import { wsUriForPage } from "./ws_uri.js";
import { HakoniwaFrame } from './frame.js';

console.log("[HakoniwaViewer] main.js loaded");
const drones = new Map();
let currentDroneId = null;
const DEFAULT_THREEJS_ROOT = "/thirdparty/hakoniwa-threejs-drone";
const DEFAULT_VIEWER_CONFIG_NAME = "viewer-config-legacy.json";

function getThreejsRootFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const root = params.get("threejsRoot");
  if (!root || root.trim().length === 0) {
    return DEFAULT_THREEJS_ROOT;
  }
  return root.endsWith("/") ? root.slice(0, -1) : root;
}

function getViewerConfigNameFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const name = params.get("viewerConfigName");
  if (!name || name.trim().length === 0) {
    return DEFAULT_VIEWER_CONFIG_NAME;
  }
  return name;
}

function getViewerConfigPathFromQuery() {
  const value = new URLSearchParams(window.location.search).get("viewerConfigPath");
  return value && value.trim().length > 0 ? value : null;
}

function resolveByBase(baseUrl, pathValue) {
  const absoluteBase = new URL(baseUrl, window.location.href).toString();
  return new URL(pathValue, absoluteBase).toString();
}

function resolvePathForThreejsRoot(threejsRoot, configUrl, pathValue) {
  if (typeof pathValue !== "string" || pathValue.length === 0) {
    return pathValue;
  }
  if (pathValue.startsWith("/")) {
    return new URL(`${threejsRoot}${pathValue}`, window.location.href).toString();
  }
  return resolveByBase(configUrl, pathValue);
}

async function loadThreejsViewerConfig(threejsRoot, viewerConfigName, viewerConfigPath = null) {
  const configUrl = new URL(
    viewerConfigPath || `${threejsRoot}/config/${viewerConfigName}`,
    window.location.href,
  ).toString();
  const res = await fetch(configUrl);
  if (!res.ok) {
    throw new Error(`[HakoniwaViewer] failed to load threejs viewer config: ${configUrl}`);
  }
  const cfg = await res.json();
  if (!cfg?.three?.sceneConfigPath || !cfg?.pdu?.pduDefPath) {
    throw new Error(`[HakoniwaViewer] invalid viewer config: ${configUrl}`);
  }
  const resolver = viewerConfigPath
    ? (value) => resolveByBase(configUrl, value)
    : (value) => resolvePathForThreejsRoot(threejsRoot, configUrl, value);
  const resolvedSceneConfigPath = resolver(cfg.three.sceneConfigPath);
  const resolvedPduDefPath = resolver(cfg.pdu.pduDefPath);
  const normalizedConfig = JSON.parse(JSON.stringify(cfg));
  normalizedConfig.three.sceneConfigPath = resolvedSceneConfigPath;
  normalizedConfig.pdu.pduDefPath = resolvedPduDefPath;
  const wsUri = wsUriForPage(cfg?.pdu?.wsUri ?? "ws://127.0.0.1:8765", window.location.href);
  normalizedConfig.pdu.wsUri = wsUri;
  return {
    configUrl,
    config: normalizedConfig,
    sceneConfigPath: resolvedSceneConfigPath,
    pduDefPath: resolvedPduDefPath,
    wireVersion: cfg?.pdu?.wireVersion ?? "v2",
    wsUri,
  };
}

async function loadThreejsModules(threejsRoot) {
  const viewerModulePath = `${threejsRoot}/src/public/drone_viewer.js`;
  const viewerModule = await import(viewerModulePath);
  return {
    createDroneViewer: viewerModule.createDroneViewer,
  };
}

// Rotor fault / wind panel, shown only when the viewer config names a target.
// Older threejs viewers have no panel module; the map keeps working without it.
async function mountFaultPanelIfConfigured(threejsRoot, viewer) {
  const container = document.getElementById('fault-panel-container');
  if (!container || !viewer.getFaultInjectionConfig?.()) return;
  try {
    const { mountFaultPanel } = await import(`${threejsRoot}/src/fault_injection/fault_panel.js`);
    container.replaceChildren();
    mountFaultPanel(container, viewer);
  } catch (e) {
    console.warn("[HakoniwaViewer] fault panel unavailable:", e);
  }
}

const QUERY = new URLSearchParams(window.location.search);
const QUERY_ORIGIN_LAT = QUERY.has("originLat") ? Number(QUERY.get("originLat")) : NaN;
const QUERY_ORIGIN_LON = QUERY.has("originLon") ? Number(QUERY.get("originLon")) : NaN;
let ORIGIN_LAT = Number.isFinite(QUERY_ORIGIN_LAT) ? QUERY_ORIGIN_LAT : 35.6625;
let ORIGIN_LON = Number.isFinite(QUERY_ORIGIN_LON) ? QUERY_ORIGIN_LON : 139.70625;
let horizontalProjection;
let mapProjection;
try {
  horizontalProjection = QUERY.has("horizontalProjection")
    ? JSON.parse(QUERY.get("horizontalProjection")) : undefined;
  mapProjection = HakoniwaFrame.createProjection(ORIGIN_LAT, ORIGIN_LON, horizontalProjection);
} catch (error) {
  console.warn("[HakoniwaViewer] invalid horizontalProjection:", error);
  horizontalProjection = undefined;
  mapProjection = HakoniwaFrame.createProjection(ORIGIN_LAT, ORIGIN_LON);
}
// マップ初期化
const map = L.map('map').setView([ORIGIN_LAT, ORIGIN_LON], 17);
// The map container can be resized or shown later (splitter, phone toggles).
window.addEventListener('hakoniwa-layout-changed', () => map.invalidateSize());
const SELECTED_TRAIL_KEEP_MS = 4000;
const FLEET_TRAIL_KEEP_MS = 1200;
let followMode = true;        // 自動スクロールON/OFF

// A fixed camera shot from the URL: cameraEnu=east,north,up&lookAtEnu=east,north,up
// (Urban ENU metres) and optionally cameraFov=degrees. null without one.
function getCameraPoseFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const parse = (name) => {
    const values = (params.get(name) || '').split(',').map(Number);
    return values.length === 3 && values.every(Number.isFinite) ? values : null;
  };
  const position = parse('cameraEnu');
  const target = parse('lookAtEnu');
  if (!position || !target) return null;
  const fov = Number(params.get('cameraFov'));
  return { position, target, ...(Number.isFinite(fov) && fov > 0 ? { fov } : {}) };
}
let fleetDroneCount = 1;

function fleetMarkerSize(droneCount) {
  if (droneCount <= 16) return 28;
  if (droneCount <= 64) return 20;
  if (droneCount <= 128) return 14;
  return 10;
}

const DRONE_ICON_URL = new URL("../../../images/drone.svg", import.meta.url).toString();
const CAR_ICON_URL = new URL("../../../images/car.svg", import.meta.url).toString();

function markerIconFor(droneId, kind = "drone") {
  const baseSize = fleetMarkerSize(fleetDroneCount);
  const selected = String(droneId) === String(currentDroneId);
  const size = selected ? Math.min(28, baseSize + 6) : baseSize;
  return L.icon({
    iconUrl: kind === "vehicle" ? CAR_ICON_URL : DRONE_ICON_URL,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

function refreshFleetPresentation() {
  drones.forEach((state, droneId) => {
    const selected = String(droneId) === String(currentDroneId);
    state.marker?.setIcon(markerIconFor(droneId, state.kind));
    state.trailPolyline?.setStyle({
      weight: selected ? 2.5 : 1,
      opacity: selected ? 0.7 : 0.25,
    });
  });
}

// OSMタイル
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 20,
  attribution: '&copy; OpenStreetMap contributors',
}).addTo(map);

console.log("[HakoniwaViewer] Map initialized");

function getOrCreateDroneState(id) {
  let st = drones.get(id);
  if (!st) {
    st = {
      marker: null,
      kind: "drone",
      trail: [],
      trailPolyline: null,
      lastState: null, // { x_ros, y_ros, z_ros, roll, pitch, yaw }
    };
    drones.set(id, st);
  }
  return st;
}
// プロパティ表示用 DOM
const propElems = {
  x:        document.getElementById('prop-x'),
  y:        document.getElementById('prop-y'),
  z:        document.getElementById('prop-z'),
  rollDeg:  document.getElementById('prop-roll'),
  pitchDeg: document.getElementById('prop-pitch'),
  yawDeg:   document.getElementById('prop-yaw'),
};

function setText(elem, value) {
  if (elem) elem.textContent = value;
}

// 選択中の機体の状態だけ表示
function updateDroneProperties(droneId, x_ros, y_ros, z_ros, rollDeg, pitchDeg, yawDeg) {
  if (String(droneId) !== String(currentDroneId)) return;

  setText(propElems.x, x_ros.toFixed(3));
  setText(propElems.y, y_ros.toFixed(3));
  setText(propElems.z, z_ros.toFixed(3));


  setText(propElems.rollDeg,  rollDeg.toFixed(1));
  setText(propElems.pitchDeg, pitchDeg.toFixed(1));
  setText(propElems.yawDeg,   yawDeg.toFixed(1));
}

function updateDroneMarker(droneId, lat, lon, yawDeg, kind = "drone") {
  const st = getOrCreateDroneState(droneId);
  st.kind = kind;
  const latlng = [lat, lon];

  if (!st.marker) {
    // 最初だけ作成
    st.marker = L.marker(latlng, {
      icon: markerIconFor(droneId, kind),
      // rotatedMarker 使うなら:
      // rotationAngle: HakoniwaFrame.rad2deg(yawRad),
      // rotationOrigin: 'center center'
    }).addTo(map);
  } else {
    st.marker.setLatLng(latlng);
    // rotatedMarker 使うなら:
    st.marker.setRotationAngle(-yawDeg);
  }

  if (followMode && String(droneId) === String(currentDroneId)) {
    map.panTo(latlng);
  }
}
function updateDroneTrail(droneId, lat, lon) {
  const st = getOrCreateDroneState(droneId);
  const now = Date.now();
  st.trail.push({ lat, lon, t: now });

  // デバッグ用ログ
  // console.log("trail push:", lat.toFixed(7), lon.toFixed(7));

  // 古い点を削除
  const selected = String(droneId) === String(currentDroneId);
  const keepMs = selected ? SELECTED_TRAIL_KEEP_MS : FLEET_TRAIL_KEEP_MS;
  const cutoff = now - keepMs;
  st.trail = st.trail.filter(p => p.t >= cutoff);

  // 2点未満なら線は見えないのでここで終わり
  if (st.trail.length < 2) {
    return;
  }

  const latlngs = st.trail.map(p => [p.lat, p.lon]);
  if (!st.trailPolyline) {
    const color = 'red';
    st.trailPolyline = L.polyline(latlngs, {
      color,
      weight: selected ? 2.5 : 1,
      opacity: selected ? 0.7 : 0.25,
    }).addTo(map);
  } else {
    st.trailPolyline.setLatLngs(latlngs);
  }
}


document.addEventListener('DOMContentLoaded', () => {
  let viewer = null;
  let started = false;

  const wsUriInput = document.getElementById('ws-uri-input');
  const viewerConfigNameInput = document.getElementById('viewer-config-name');
  const connectBtn = document.getElementById('connect-btn');
  const droneSelect = document.getElementById("drone-select");
  const followCheckbox = document.getElementById('follow-checkbox');
  const nightModeCheckbox = document.getElementById('night-mode-checkbox');
  const flightPathRow = document.getElementById('flight-path-row');
  const flightPathCheckbox = document.getElementById('flight-path-checkbox');
  const trailRow = document.getElementById('trail-row');
  const trailCheckbox = document.getElementById('trail-checkbox');
  const trailClearBtn = document.getElementById('trail-clear-btn');
  const trailPinBtn = document.getElementById('trail-pin-btn');
  const trailUnpinBtn = document.getElementById('trail-unpin-btn');
  const latInput = document.getElementById('origin-lat');
  const lonInput = document.getElementById('origin-lon');
  const applyOriginBtn = document.getElementById('apply-origin-btn');
  let wsUriEdited = false;
  wsUriInput?.addEventListener('input', () => {
    wsUriEdited = true;
  });

  latInput.value = ORIGIN_LAT;
  lonInput.value = ORIGIN_LON;

  function applyNightMode(enabled) {
    document.body.classList.toggle('night-mode', !!enabled);
    if (viewer && typeof viewer.setNightMode === 'function') {
      viewer.setNightMode(!!enabled);
    }
  }
  applyNightMode(nightModeCheckbox?.checked ?? false);

  // The planned flight paths (viewer config flightPaths), drawn on request.
  function applyFlightPaths() {
    // hasPlannedPaths covers vehicle routes too; older viewers have only the flight paths.
    const planned = typeof viewer?.hasPlannedPaths === 'function';
    const available = planned ? viewer.hasPlannedPaths()
      : typeof viewer?.hasFlightPaths === 'function' && viewer.hasFlightPaths();
    if (flightPathRow) flightPathRow.hidden = !available;
    if (!available) return;
    if (planned) viewer.setPlannedPathsVisible(!!flightPathCheckbox?.checked);
    else viewer.setFlightPathsVisible(!!flightPathCheckbox?.checked);
  }

  // The actual tracks: recorded by the viewer all along, shown on request.
  function applyTrails() {
    const available = typeof viewer?.setTrailsVisible === 'function';
    if (trailRow) trailRow.hidden = !available;
    if (available) viewer.setTrailsVisible(!!trailCheckbox?.checked);
    // Pinned (kept) tracks: only with a viewer that has them.
    const pinnable = typeof viewer?.pinTrails === 'function';
    if (trailPinBtn) trailPinBtn.hidden = !pinnable;
    if (trailUnpinBtn) trailUnpinBtn.hidden = !pinnable;
  }

  function trackedEntities() {
    const droneEntities = (viewer?.getDrones?.() ?? []).map((item, index) => ({
      id: item.droneId ?? index,
      name: item.name ?? String(item.droneId ?? index),
      kind: "drone",
      item,
    }));
    const vehicleEntities = (viewer?.getVehicles?.() ?? []).map((item, index) => ({
      id: item.vehicleId ?? index,
      name: item.config?.name ?? String(item.vehicleId ?? index),
      kind: "vehicle",
      item,
    }));
    return [...droneEntities, ...vehicleEntities];
  }

  function populateDroneSelect() {
    const ds = trackedEntities();
    fleetDroneCount = Math.max(1, ds.length);
    droneSelect.innerHTML = "";

    ds.forEach((entity) => {
      const opt = document.createElement("option");
      opt.value = entity.id;
      opt.textContent = entity.name;
      droneSelect.appendChild(opt);
    });

    if (ds.length > 0) {
      currentDroneId = String(ds[0].id);
      droneSelect.value = currentDroneId;
    }
    refreshFleetPresentation();
  }
  droneSelect.addEventListener("change", () => {
    currentDroneId = droneSelect.value;
    refreshFleetPresentation();

    if (viewer) {
      viewer.focusDroneById(currentDroneId);
    }

    if (followMode) {
      const st = drones.get(String(currentDroneId));
      if (st?.marker) map.panTo(st.marker.getLatLng());
    }
  });
  // --- 選択中ドローンを取得 ---
  function getSelectedDrone() {
    const drones = viewer ? viewer.getDrones() : [];
    if (!drones.length) return null;

    const selId = droneSelect.value;
    if (!selId) return drones[0];

    const found = drones.find(d => String(d.droneId) === selId);
    return found || drones[0];
  }

  if (!connectBtn) {
    console.warn("connect-btn not found");
    return;
  }

  connectBtn.addEventListener('click', async () => {
    connectBtn.disabled = true;
    connectBtn.textContent = "connecting...";
    let wsUri = (wsUriInput?.value || "").trim() || "ws://127.0.0.1:8765";

    try {
      if (!viewer) {
        const threejsRoot = getThreejsRootFromQuery();
        const viewerConfigName = getViewerConfigNameFromQuery();
        const modules = await loadThreejsModules(threejsRoot);
        const viewerConfig = await loadThreejsViewerConfig(
          threejsRoot,
          viewerConfigName,
          getViewerConfigPathFromQuery(),
        );
        viewer = modules.createDroneViewer();
        viewer.configure(viewerConfig.config);
        console.log("[HakoniwaViewer] threejsRoot:", threejsRoot);
        console.log("[HakoniwaViewer] viewerConfig:", viewerConfig.configUrl, viewerConfig.config);
        await viewer.initialize({
          droneConfigPath: viewerConfig.sceneConfigPath,
        });
        applyNightMode(nightModeCheckbox?.checked ?? false);
        applyFlightPaths();
        applyTrails();
        if (viewerConfigNameInput) {
          viewerConfigNameInput.value = viewerConfigName;
        }
        if (!wsUriEdited) {
          wsUri = viewerConfig.wsUri;
          if (wsUriInput) wsUriInput.value = wsUri;
        }
      }
      if (!started) {
        started = true;
        populateDroneSelect();
        // For tools and the console (e.g. viewer.getCameraPose()).
        window.hakoniwaViewer = viewer;
        // attachedCameras=off: no picture-in-picture of a vehicle's own camera (screenshots).
        if (new URLSearchParams(window.location.search).get('attachedCameras') === 'off') {
          viewer.setAttachedCamerasEnabled?.(false);
        }
        const cameraPose = getCameraPoseFromQuery();
        if (cameraPose && typeof viewer.setCameraPose === 'function') {
          // A fixed shot from the URL (cameraEnu / lookAtEnu): do not follow.
          followMode = false;
          if (followCheckbox) followCheckbox.checked = false;
          viewer.setCameraPose(cameraPose);
        } else {
          viewer.setFollowSelectedEnabled(followMode);
          if (currentDroneId && viewer) {
            viewer.focusDroneById(currentDroneId);
          }
        }
      }
      // ② PDU 接続
      connectBtn.textContent = "connecting...";
      const ok = await viewer.connectPdu({ wsUri });
      if (!ok) throw new Error("Hakoniwa.connect() failed");

      // ③ 各 Drone の PDU 初期化
      await viewer.initDronePdu();
      wsUriInput.disabled = true; 
      if (viewerConfigNameInput) {
        viewerConfigNameInput.disabled = true;
      }
      connectBtn.textContent = "connected";
      startPduPolling();
      await mountFaultPanelIfConfigured(getThreejsRootFromQuery(), viewer);
    } catch (e) {
      console.error(e);
      connectBtn.textContent = "error";
      connectBtn.disabled = false;
    }
  });
  if (QUERY.get("autoConnect") === "true") {
    connectBtn.click();
  }
  if (applyOriginBtn) {
    applyOriginBtn.addEventListener('click', () => {
      const lat = parseFloat(latInput.value);
      const lon = parseFloat(lonInput.value);

      if (isNaN(lat) || isNaN(lon)) {
        alert("緯度・経度の入力が正しくありません");
        return;
      }

      ORIGIN_LAT = lat;
      ORIGIN_LON = lon;
      mapProjection = HakoniwaFrame.createProjection(lat, lon, horizontalProjection);

      console.log("[HakoniwaViewer] New ORIGIN:", ORIGIN_LAT, ORIGIN_LON);

      // マップの中心を変更
      map.panTo([ORIGIN_LAT, ORIGIN_LON]);
    });
  }
  followCheckbox.addEventListener('change', () => {
    followMode = followCheckbox.checked;
    if (viewer) {
      viewer.setFollowSelectedEnabled(followMode);
    }
  });
  nightModeCheckbox?.addEventListener('change', () => {
    applyNightMode(nightModeCheckbox.checked);
  });
  flightPathCheckbox?.addEventListener('change', applyFlightPaths);
  trailCheckbox?.addEventListener('change', applyTrails);
  trailClearBtn?.addEventListener('click', () => viewer?.clearTrails?.());
  trailPinBtn?.addEventListener('click', () => viewer?.pinTrails?.());
  trailUnpinBtn?.addEventListener('click', () => viewer?.clearPinnedTrails?.());

  function startPduPolling() {
    setInterval(() => {
      if (!viewer) return;
      const drones = viewer.getDrones();
      drones.forEach(drone => {
        if (!drone.latestPose) return;
        const [rosX, rosY, rosZ] = drone.latestPose.rosPos;
        const [ rollDeg, pitchDeg, yawDeg ] = drone.latestPose.rosRpyDeg;
        updateDroneProperties(drone.droneId, rosX, rosY, rosZ, rollDeg, pitchDeg, yawDeg);

        const [enu_x, enu_y, enu_z] = HakoniwaFrame.rosToEnuFrame(rosX, rosY, rosZ);
        const [lat, lon] = mapProjection.inverse(enu_x, enu_y);

        updateDroneMarker(drone.droneId, lat, lon, yawDeg);
        updateDroneTrail(drone.droneId, lat, lon);

      });
      const vehicles = viewer.getVehicles?.() ?? [];
      vehicles.forEach(vehicle => {
        const transform = vehicle.latestPose;
        const translation = transform?.translation;
        const rotation = transform?.rotation;
        if (!translation || !rotation) return;
        // Vehicle state uses the MuJoCo world frame X=North,Y=-East,Z=Up.
        const east = -translation.y;
        const north = translation.x;
        const [lat, lon] = mapProjection.inverse(east, north);
        const yawMujoco = Math.atan2(
          2 * (rotation.w * rotation.z + rotation.x * rotation.y),
          1 - 2 * (rotation.y * rotation.y + rotation.z * rotation.z),
        );
        const yawEnuDeg = yawMujoco * 180 / Math.PI + 90;
        updateDroneMarker(vehicle.vehicleId, lat, lon, yawEnuDeg, "vehicle");
        updateDroneTrail(vehicle.vehicleId, lat, lon);
      });
    },  100);
  }
});
