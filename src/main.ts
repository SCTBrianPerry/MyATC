import "./styles.css";
import {
  AIRCRAFT_LIST_CATEGORY_ORDER,
  type AircraftListCategory,
  computeAircraftTagPlacement,
  fitAircraftTagWidths,
  getAircraftTagOffsetYForCategory,
  renderAircraftSymbolForCategory,
  renderAircraftTag,
  resolveAircraftListCategory,
} from "./aircraft-symbols";

const CONFIG_KEY = "myatc.config.v1";
const COLLAPSED_OPERATORS_KEY = "myatc.collapsedOperators.v1";
const COLLAPSED_CATEGORIES_KEY = "myatc.collapsedCategories.v1";
const TRACKED_FLIGHT_KEY = "myatc.trackedFlight.v1";
const LOCAL_PROXY_PORT = "8787";
const HEARTBEAT_INTERVAL_MS = 10_000;
/** No live road-traffic layer (unlike navigation-night-v1). */
const MAPBOX_STYLE = "mapbox/dark-v11";
const EARTH_RADIUS_KM = 6371;
const EARTH_RADIUS_M = 6378137;
const REFRESH_OPTIONS = [0.5, 1, 3, 5, 15] as const;
const FLIGHT_TRACK_OUT_OF_RANGE_MIN_MS = 5 * 60 * 1000;
const CARDINALS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
const UNKNOWN_OPERATOR = "Unknown operator";
const OUTSIDE_RING_GROUP = "Outside range ring";
const PPI_DISC_RADIUS = 48;
const TRAIL_RETENTION_MS = 86_400_000;
const TRAIL_MAX_POINTS = 1440;
const TRAIL_LABEL_MIN_INTERVAL_MS = 12 * 60_000;
const TRAIL_LABEL_MIN_MOVE_UNITS = 1.2;
const TRAIL_LABEL_BASE_OFFSET = { x: 1.4, y: -1.4 };
const TRAIL_LABEL_NUDGE_STEP = 1.2;
const TRAIL_LABEL_MAX_NUDGE_TRIES = 8;

type RefreshMinutes = (typeof REFRESH_OPTIONS)[number];
type Route = "display" | "config";
type Units = "km" | "nm";
type TrackedFlightStatus = "idle" | "searching" | "tracking" | "not_found";

interface AppConfig {
  version: 1;
  centerMode: "address" | "latlon";
  address: string;
  resolvedAddress: string;
  lat: number | null;
  lon: number | null;
  radius: number;
  units: Units;
  refreshMinutes: RefreshMinutes;
  mapboxToken: string;
  openskyClientId: string;
  openskyClientSecret: string;
  mapCacheDays: number;
  aircraftCacheDays: number;
}

interface Aircraft {
  icao24: string;
  callsign: string;
  originCountry: string;
  longitude: number;
  latitude: number;
  altitudeFt: number | null;
  speedKt: number | null;
  track: number | null;
  squawk: string;
  sampleTime: number;
  registration?: string;
  icaoTypeCode?: string;
  typeDescription?: string;
  manufacturer?: string;
  registeredOwners?: string;
  operatorFlagCode?: string;
  routeDestination?: string;
}

interface TrailPoint {
  latitude: number;
  longitude: number;
  sampleTime: number;
}

interface MetadataRecord {
  icao24: string;
  fetchedAt: number;
  expiresAt: number;
  status: "hit" | "not_found";
  registration?: string;
  icaoTypeCode?: string;
  typeDescription?: string;
  manufacturer?: string;
  registeredOwners?: string;
  operatorFlagCode?: string;
}

interface RouteRecord {
  callsign: string;
  fetchedAt: number;
  expiresAt: number;
  status: "hit" | "not_found";
  destination?: string;
  origin?: string;
}

interface AppState {
  route: Route;
  config: AppConfig;
  aircraft: Aircraft[];
  selectedIcao: string | null;
  trails: Map<string, TrailPoint[]>;
  mapObjectUrl: string | null;
  status: "idle" | "configured" | "loading" | "error";
  statusMessage: string;
  lastPullAt: number | null;
  nextPullAt: number | null;
  timerId: number | null;
  countdownId: number | null;
  countdownText: string;
  sweepKey: number;
  collapsedOperators: Set<string>;
  collapsedCategories: Set<AircraftListCategory>;
  localProxyAvailable: boolean;
  trackedFlightQuery: string | null;
  trackedAircraft: Aircraft | null;
  trackedFlightStatus: TrackedFlightStatus;
  effectiveRefreshMs: number | null;
}

/** Empty = same-origin; otherwise absolute base (e.g. file:// → http://127.0.0.1:8787). */
let localProxyBase = "";

const appRoot = document.querySelector<HTMLDivElement>("#app");
if (!appRoot) {
  throw new Error("Missing #app mount point");
}
const app = appRoot;

const defaultConfig = (): AppConfig => ({
  version: 1,
  centerMode: "latlon",
  address: "Portland International Airport, Portland, OR",
  resolvedAddress: "Portland International Airport (PDX)",
  lat: 45.5898,
  lon: -122.5951,
  radius: 20,
  units: "nm",
  refreshMinutes: 1,
  mapboxToken: "",
  openskyClientId: "",
  openskyClientSecret: "",
  mapCacheDays: 7,
  aircraftCacheDays: 30,
});

function normalizeConfig(partial: Partial<AppConfig>): AppConfig {
  const base = defaultConfig();
  const merged = { ...base, ...partial, version: 1 as const };

  let lat = merged.lat;
  let lon = merged.lon;
  if (lat !== null && Number.isFinite(lat)) lat = clamp(lat, -90, 90);
  else lat = base.lat;
  if (lon !== null && Number.isFinite(lon)) lon = clamp(lon, -180, 180);
  else lon = base.lon;

  const units: Units = merged.units === "km" ? "km" : "nm";
  const refreshMinutes = REFRESH_OPTIONS.includes(merged.refreshMinutes as RefreshMinutes)
    ? merged.refreshMinutes
    : base.refreshMinutes;

  return {
    ...merged,
    centerMode: merged.centerMode === "address" ? "address" : "latlon",
    address: merged.address.trim(),
    resolvedAddress: merged.resolvedAddress.trim(),
    lat,
    lon,
    radius: clamp(merged.radius, 1, 250),
    units,
    refreshMinutes,
    mapboxToken: merged.mapboxToken.trim(),
    openskyClientId: merged.openskyClientId.trim(),
    openskyClientSecret: merged.openskyClientSecret.trim(),
    mapCacheDays: Math.max(7, merged.mapCacheDays),
    aircraftCacheDays: Math.max(7, merged.aircraftCacheDays),
  };
}

interface AirspaceView {
  radiusKm: number;
  onDisc: Aircraft[];
  beyondDisc: Aircraft[];
}

let airspaceView: AirspaceView | null = null;

function invalidateAirspaceView(): void {
  airspaceView = null;
}

function getAirspaceView(): AirspaceView {
  airspaceView ??= {
    radiusKm: radiusKmFromConfig(state.config),
    ...partitionAircraft(state.aircraft),
  };
  return airspaceView;
}

const state: AppState = {
  route: routeFromHash(),
  config: loadConfig(),
  aircraft: [],
  selectedIcao: null,
  trails: new Map(),
  mapObjectUrl: null,
  status: "idle",
  statusMessage: "Ready",
  lastPullAt: null,
  nextPullAt: null,
  timerId: null,
  countdownId: null,
  countdownText: "--:--",
  sweepKey: 0,
  collapsedOperators: loadCollapsedOperators(),
  collapsedCategories: loadCollapsedCategories(),
  localProxyAvailable: false,
  trackedFlightQuery: loadTrackedFlightQuery(),
  trackedAircraft: null,
  trackedFlightStatus: loadTrackedFlightQuery() ? "searching" : "idle",
  effectiveRefreshMs: null,
};

let heartbeatId: number | null = null;
let lastAircraftListKey = "";
let lastAutoExpandSelectedIcao: string | null = null;

window.addEventListener("hashchange", () => {
  state.route = routeFromHash();
  render();
});

window.addEventListener("pagehide", () => {
  stopHeartbeat();
});

document.addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() === "f" && state.route === "display") {
    void toggleFullscreen();
  }
});

render();

function routeFromHash(): Route {
  return location.hash === "#/config" ? "config" : "display";
}

function loadConfig(): AppConfig {
  const stored = localStorage.getItem(CONFIG_KEY);
  if (!stored) return defaultConfig();

  try {
    return normalizeConfig({ ...defaultConfig(), ...(JSON.parse(stored) as Partial<AppConfig>) });
  } catch {
    return defaultConfig();
  }
}

function saveConfig(config: AppConfig): void {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
}

function defaultCollapsedOperators(): Set<string> {
  return new Set([OUTSIDE_RING_GROUP, UNKNOWN_OPERATOR]);
}

function loadCollapsedOperators(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_OPERATORS_KEY);
    if (!raw) return defaultCollapsedOperators();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return defaultCollapsedOperators();
    return new Set(parsed.filter((key): key is string => typeof key === "string"));
  } catch {
    return defaultCollapsedOperators();
  }
}

function persistCollapsedOperators(): void {
  localStorage.setItem(COLLAPSED_OPERATORS_KEY, JSON.stringify([...state.collapsedOperators]));
}

function loadCollapsedCategories(): Set<AircraftListCategory> {
  try {
    const raw = localStorage.getItem(COLLAPSED_CATEGORIES_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const allowed = new Set<string>(AIRCRAFT_LIST_CATEGORY_ORDER);
    return new Set(parsed.filter((key): key is AircraftListCategory => typeof key === "string" && allowed.has(key)));
  } catch {
    return new Set();
  }
}

function persistCollapsedCategories(): void {
  localStorage.setItem(COLLAPSED_CATEGORIES_KEY, JSON.stringify([...state.collapsedCategories]));
}

function hasRequiredConfig(config: AppConfig): boolean {
  const hasCenter = Number.isFinite(config.lat) && Number.isFinite(config.lon);
  const hasMap = Boolean(config.mapboxToken.trim());
  const hasOpenSky = Boolean(config.openskyClientId.trim() && config.openskyClientSecret.trim());
  return hasCenter && hasMap && (isFileOrigin() || hasOpenSky);
}

function isFileOrigin(): boolean {
  return location.protocol === "file:";
}

function isLocalProxy(): boolean {
  return state.localProxyAvailable;
}

function apiUrl(path: string): string {
  if (!localProxyBase) return path;
  return `${localProxyBase}${path}`;
}

async function detectLocalProxy(): Promise<void> {
  const candidates: string[] = [];
  if (isFileOrigin()) {
    candidates.push(`http://127.0.0.1:${LOCAL_PROXY_PORT}`);
  } else if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
    candidates.push(location.origin);
  }

  for (const origin of candidates) {
    try {
      const response = await fetch(`${origin}/api/health`);
      if (!response.ok) continue;
      state.localProxyAvailable = true;
      localProxyBase = origin === location.origin ? "" : origin;
      return;
    } catch {
      // try next candidate
    }
  }

  state.localProxyAvailable = false;
  localProxyBase = "";
}

function startHeartbeat(): void {
  if (!isLocalProxy()) return;
  stopHeartbeat();
  const ping = () => {
    void fetch(apiUrl("/api/heartbeat"), { method: "POST" }).catch(() => undefined);
  };
  ping();
  heartbeatId = window.setInterval(ping, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat(): void {
  if (heartbeatId !== null) window.clearInterval(heartbeatId);
  heartbeatId = null;
}

function render(): void {
  stopLoops();
  stopHeartbeat();

  if (state.route === "config" || !hasRequiredConfig(state.config)) {
    app.innerHTML = configTemplate(state.config, !hasRequiredConfig(state.config));
    bindConfig();
    return;
  }

  app.innerHTML = displayTemplate();
  lastAircraftListKey = "";
  lastAutoExpandSelectedIcao = null;
  bindDisplay();
  void hydrateDisplay();
}

async function hydrateDisplay(): Promise<void> {
  invalidateAirspaceView();
  await detectLocalProxy();
  if (isLocalProxy()) startHeartbeat();

  state.status = "configured";
  state.statusMessage = "Display linked";
  await loadMapBackground();
  await refreshTelemetry();
  startLoops();
  drawDynamicLayers();
}

function configRefreshIntervalMs(config: AppConfig = state.config): number {
  return config.refreshMinutes * 60 * 1000;
}

function isTrackedFlightInLocalFeed(): boolean {
  const query = state.trackedFlightQuery;
  if (!query) return false;
  return Boolean(findAircraftByFlightQuery(query, state.aircraft));
}

function isFlightTrackOutOfRangeMode(): boolean {
  return Boolean(state.trackedFlightQuery && !isTrackedFlightInLocalFeed());
}

function effectiveRefreshIntervalMs(): number {
  const configMs = configRefreshIntervalMs();
  if (isFlightTrackOutOfRangeMode()) {
    return Math.max(configMs, FLIGHT_TRACK_OUT_OF_RANGE_MIN_MS);
  }
  return configMs;
}

function refreshOptionLabel(minutes: RefreshMinutes): string {
  return minutes === 0.5 ? "30 sec" : `${minutes} min`;
}

function formatRefreshIntervalLabel(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} sec`;
  const minutes = ms / 60_000;
  if (Number.isInteger(minutes)) return `${minutes} min`;
  return `${Math.round(ms / 1000)} sec`;
}

function maybeRestartRefreshLoop(): void {
  const nextMs = effectiveRefreshIntervalMs();
  if (state.effectiveRefreshMs === nextMs) return;
  state.effectiveRefreshMs = nextMs;
  if (state.timerId === null && state.countdownId === null) return;
  stopLoops();
  startLoops();
}

function stopLoops(): void {
  if (state.timerId !== null) window.clearTimeout(state.timerId);
  if (state.countdownId !== null) window.clearInterval(state.countdownId);
  state.timerId = null;
  state.countdownId = null;
}

function startLoops(): void {
  const intervalMs = effectiveRefreshIntervalMs();
  state.effectiveRefreshMs = intervalMs;
  syncSweepAnimation(true);
  state.nextPullAt = Date.now() + intervalMs;
  state.countdownId = window.setInterval(() => {
    state.countdownText = formatCountdown(Math.max(0, (state.nextPullAt ?? Date.now()) - Date.now()));
    updateStatusFields();
  }, 1000);
  state.timerId = window.setTimeout(async () => {
    state.sweepKey += 1;
    await refreshTelemetry();
    startLoops();
  }, intervalMs);
  state.countdownText = formatCountdown(intervalMs);
  updateStatusFields();
}

function syncSweepAnimation(reset = false): void {
  const sweep = document.querySelector<HTMLElement>(".sweep");
  if (!sweep) return;
  const sweepSeconds = effectiveRefreshIntervalMs() / 1000;
  sweep.style.animationDuration = `${sweepSeconds}s`;
  if (!reset) return;
  sweep.style.animation = "none";
  void sweep.offsetWidth;
  sweep.style.animation = "";
  sweep.style.animationDuration = `${sweepSeconds}s`;
}

async function loadMapBackground(): Promise<void> {
  const { lat, lon } = state.config;
  if (lat === null || lon === null) return;

  const size = Math.min(
    1280,
    Math.max(640, Math.round((document.querySelector(".radar")?.clientWidth ?? 900) / 128) * 128),
  );
  const radiusKm = radiusKmFromConfig(state.config);
  const zoom = calculateZoom(lat, radiusKm, size);
  const cacheKey = `myatc-map-${lat.toFixed(4)}-${lon.toFixed(4)}-${radiusKm.toFixed(1)}-${size}-${MAPBOX_STYLE}`;
  const staticUrl = `https://api.mapbox.com/styles/v1/${MAPBOX_STYLE}/static/${lon},${lat},${zoom.toFixed(2)},0,0/${size}x${size}@2x?access_token=${encodeURIComponent(state.config.mapboxToken)}`;

  try {
    const cachedBlob = await readCachedMap(cacheKey);
    if (cachedBlob) {
      setMapObjectUrl(cachedBlob);
      return;
    }

    const response = await fetch(staticUrl);
    if (!response.ok) throw new Error(`Mapbox returned ${response.status}`);
    const blob = await response.blob();
    await writeCachedMap(cacheKey, blob);
    setMapObjectUrl(blob);
  } catch (error) {
    state.status = "error";
    state.statusMessage = error instanceof Error ? error.message : "Map load failed";
    updateStatusFields();
  }
}

async function readCachedMap(cacheKey: string): Promise<Blob | null> {
  if (!("caches" in window)) return null;

  try {
    const cache = await caches.open("myatc-map-v1");
    const cached = await cache.match(cacheKey);
    if (!cached) return null;

    const expiresAt = Number(cached.headers.get("x-myatc-expires-at") ?? 0);
    if (expiresAt <= Date.now()) {
      await cache.delete(cacheKey);
      return null;
    }
    return cached.blob();
  } catch {
    return null;
  }
}

async function writeCachedMap(cacheKey: string, blob: Blob): Promise<void> {
  if (!("caches" in window)) return;

  try {
    const cache = await caches.open("myatc-map-v1");
    const headers = new Headers();
    headers.set("x-myatc-expires-at", String(Date.now() + state.config.mapCacheDays * 86_400_000));
    await cache.put(cacheKey, new Response(blob, { headers }));
  } catch {
    state.statusMessage = "Map loaded without persistent cache";
  }
}

function setMapObjectUrl(blob: Blob): void {
  if (state.mapObjectUrl) URL.revokeObjectURL(state.mapObjectUrl);
  state.mapObjectUrl = URL.createObjectURL(blob);
  const layer = document.querySelector<HTMLElement>(".map-layer");
  if (layer) layer.style.backgroundImage = `url("${state.mapObjectUrl}")`;
}

async function refreshTelemetry(): Promise<void> {
  const { lat, lon } = state.config;
  if (lat === null || lon === null) return;

  if (isFileOrigin() && !isLocalProxy()) {
    state.status = "error";
    state.statusMessage = "Use the MyATC desktop shortcut for live telemetry";
    state.aircraft = [];
    invalidateAirspaceView();
    state.lastPullAt = null;
    drawDynamicLayers();
    updateStatusFields();
    return;
  }

  state.status = "loading";
  state.statusMessage = isLocalProxy() ? "Pulling OpenSky (local proxy)" : "Pulling OpenSky";
  updateStatusFields();
  invalidateAirspaceView();

  try {
    const sampleTime = Date.now();
    const normalized = await fetchOpenSkyTelemetry(lat, lon, sampleTime);

    state.aircraft = await mergeMetadata(normalized);
    invalidateAirspaceView();
    updateTrails(state.aircraft, sampleTime);
    await resolveTrackedFlight();
    if (state.trackedAircraft) {
      updateTrails([state.trackedAircraft], sampleTime);
    }
    pruneStaleTrails(sampleTime);
    state.lastPullAt = sampleTime;
    state.status = "configured";
    state.statusMessage = isLocalProxy() ? "Telemetry current (local proxy)" : "Telemetry current (OpenSky)";
    drawDynamicLayers();
  } catch (error) {
    state.status = "error";
    state.statusMessage = error instanceof Error ? error.message : "Telemetry pull failed";
  } finally {
    maybeRestartRefreshLoop();
    updateStatusFields();
  }
}

async function fetchOpenSkyTelemetry(lat: number, lon: number, sampleTime: number): Promise<Aircraft[]> {
  const token = await getOpenSkyToken();
  const radiusKm = getAirspaceView().radiusKm;
  const bbox = boundingBox(lat, lon, radiusKm);
  const params = new URLSearchParams({
    lamin: String(bbox.lamin),
    lomin: String(bbox.lomin),
    lamax: String(bbox.lamax),
    lomax: String(bbox.lomax),
  });
  const statesUrl = isLocalProxy()
    ? apiUrl(`/api/opensky/states/all?${params}`)
    : `https://opensky-network.org/api/states/all?${params}`;
  const response = await fetch(statesUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`OpenSky returned ${response.status}`);

  const payload = (await response.json()) as { states?: unknown[][] };
  return (payload.states ?? [])
    .map((row) => normalizeOpenSkyState(row, sampleTime))
    .filter((aircraft): aircraft is Aircraft => Boolean(aircraft))
    .filter((aircraft) => haversineKm(lat, lon, aircraft.latitude, aircraft.longitude) <= radiusKm);
}

async function fetchOpenSkyGlobalStates(sampleTime: number): Promise<Aircraft[]> {
  const token = await getOpenSkyToken();
  const statesUrl = isLocalProxy()
    ? apiUrl("/api/opensky/states/all")
    : "https://opensky-network.org/api/states/all";
  const response = await fetch(statesUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`OpenSky global states returned ${response.status}`);

  const payload = (await response.json()) as { states?: unknown[][] };
  return (payload.states ?? [])
    .map((row) => normalizeOpenSkyState(row, sampleTime))
    .filter((aircraft): aircraft is Aircraft => Boolean(aircraft));
}

function normalizeOpenSkyState(row: unknown[], sampleTime: number): Aircraft | null {
  const icao24 = String(row[0] ?? "")
    .trim()
    .toUpperCase();
  const longitude = asNumber(row[5]);
  const latitude = asNumber(row[6]);
  if (!icao24 || longitude === null || latitude === null) return null;

  return {
    icao24,
    callsign: String(row[1] ?? "").trim() || icao24,
    originCountry: String(row[2] ?? "").trim(),
    longitude,
    latitude,
    altitudeFt: metersToFeet(asNumber(row[7]) ?? asNumber(row[13])),
    speedKt: metersPerSecondToKnots(asNumber(row[9])),
    track: normalizeHeading(asNumber(row[10])),
    squawk: String(row[14] ?? "").trim(),
    sampleTime,
  };
}

async function getOpenSkyToken(): Promise<string> {
  const tokenKey = "myatc.openskyToken.v1";
  const cached = localStorage.getItem(tokenKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached) as { accessToken?: string; expiresAt?: number };
      if (
        typeof parsed.accessToken === "string" &&
        Number.isFinite(parsed.expiresAt) &&
        parsed.expiresAt! > Date.now() + 30_000
      ) {
        return parsed.accessToken;
      }
    } catch {
      // fall through to refresh
    }
    localStorage.removeItem(tokenKey);
  }

  const payload = isLocalProxy() ? await fetchOpenSkyTokenViaProxy() : await fetchOpenSkyTokenDirect();
  localStorage.setItem(
    tokenKey,
    JSON.stringify({
      accessToken: payload.access_token,
      expiresAt: Date.now() + (payload.expires_in ?? 1800) * 1000,
    }),
  );
  return payload.access_token;
}

async function fetchOpenSkyTokenDirect(): Promise<{ access_token: string; expires_in?: number }> {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: state.config.openskyClientId,
    client_secret: state.config.openskyClientSecret,
  });
  const response = await fetch(
    "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
  );
  if (!response.ok) throw new Error(`OpenSky auth returned ${response.status}`);
  return (await response.json()) as { access_token: string; expires_in?: number };
}

async function fetchOpenSkyTokenViaProxy(): Promise<{ access_token: string; expires_in?: number }> {
  const response = await fetch(apiUrl("/api/opensky/token"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: state.config.openskyClientId,
      clientSecret: state.config.openskyClientSecret,
    }),
  });
  if (!response.ok) {
    const errorBody = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(errorBody?.error ?? `Local proxy auth returned ${response.status}`);
  }
  return (await response.json()) as { access_token: string; expires_in?: number };
}

async function mergeMetadata(aircraft: Aircraft[]): Promise<Aircraft[]> {
  const db = await metadataDb();
  const now = Date.now();
  const merged = await Promise.all(
    aircraft.map(async (target) => {
      const record = await getMetadata(db, target.icao24);
      if (record && record.expiresAt > now && record.status === "hit") {
        return { ...target, ...metadataToAircraft(record) };
      }
      if (!record || record.expiresAt <= now) {
        void enqueueMetadataLookup(target.icao24);
      }
      return target;
    }),
  );
  return merged;
}

const metadataInFlight = new Set<string>();

async function enqueueMetadataLookup(icao24: string): Promise<void> {
  if (!isLocalProxy()) return;
  if (metadataInFlight.has(icao24)) return;
  metadataInFlight.add(icao24);
  try {
    const response = await fetch(apiUrl(`/api/hexdb/aircraft/${encodeURIComponent(icao24)}`));
    const db = await metadataDb();
    const now = Date.now();
    if (response.status === 404) {
      await putMetadata(db, {
        icao24,
        fetchedAt: now,
        expiresAt: now + Math.max(7, state.config.aircraftCacheDays) * 86_400_000,
        status: "not_found",
      });
      return;
    }
    if (!response.ok) return;
    const data = (await response.json()) as Record<string, string | undefined>;
    const record: MetadataRecord = {
      icao24,
      fetchedAt: now,
      expiresAt: now + Math.max(7, state.config.aircraftCacheDays) * 86_400_000,
      status: "hit",
      registration: data.Registration,
      icaoTypeCode: data.ICAOTypeCode,
      typeDescription: data.Type,
      manufacturer: data.Manufacturer,
      registeredOwners: data.RegisteredOwners,
      operatorFlagCode: data.OperatorFlagCode,
    };
    await putMetadata(db, record);
    state.aircraft = state.aircraft.map((target) =>
      target.icao24 === icao24 ? { ...target, ...metadataToAircraft(record) } : target,
    );
    if (state.trackedAircraft?.icao24 === icao24) {
      state.trackedAircraft = { ...state.trackedAircraft, ...metadataToAircraft(record) };
    }
    drawDynamicLayers();
    if (icao24 === state.selectedIcao || state.trackedAircraft?.icao24 === icao24) {
      const target =
        state.aircraft.find((t) => t.icao24 === icao24) ?? state.trackedAircraft ?? null;
      if (target) void enqueueRouteLookup(target.callsign);
    }
  } finally {
    metadataInFlight.delete(icao24);
  }
}

function metadataToAircraft(record: MetadataRecord): Partial<Aircraft> {
  return {
    registration: record.registration,
    icaoTypeCode: record.icaoTypeCode,
    typeDescription: record.typeDescription,
    manufacturer: record.manufacturer,
    registeredOwners: record.registeredOwners,
    operatorFlagCode: record.operatorFlagCode,
  };
}

function routeToAircraft(record: RouteRecord): Partial<Aircraft> {
  return record.status === "hit" && record.destination
    ? { routeDestination: record.destination }
    : {};
}

function normalizeCallsignForRoute(callsign: string): string | null {
  const normalized = normalizeFlightQuery(callsign);
  return normalized || null;
}

function routeCacheTtlMs(): number {
  return Math.max(7, state.config.aircraftCacheDays) * 86_400_000;
}

function parseHexdbRoute(data: { route?: string }): { origin?: string; destination?: string } | null {
  const route = String(data.route ?? "").trim();
  if (!route) return null;
  const parts = route.split("-").map((part) => part.trim().toUpperCase()).filter(Boolean);
  if (parts.length < 2) return null;
  const destination = parts[parts.length - 1];
  const origin = parts[0];
  if (!destination) return null;
  return { origin, destination };
}

function parseAdsbdbRoute(data: unknown): { origin?: string; destination?: string } | null {
  const flightroute = (data as { response?: { flightroute?: Record<string, unknown> } })?.response
    ?.flightroute;
  if (!flightroute || typeof flightroute !== "object") return null;
  const pickCode = (airport: unknown): string | undefined => {
    if (!airport || typeof airport !== "object") return undefined;
    const row = airport as { iata_code?: string; icao_code?: string };
    const iata = String(row.iata_code ?? "").trim();
    const icao = String(row.icao_code ?? "").trim();
    return (iata || icao || undefined)?.toUpperCase();
  };
  const destination = pickCode(flightroute.destination);
  const origin = pickCode(flightroute.origin);
  if (!destination) return null;
  return { origin, destination };
}

async function fetchRouteFromHexdb(callsign: string): Promise<{ origin?: string; destination?: string } | null> {
  const response = await fetch(
    apiUrl(`/api/hexdb/route/icao/${encodeURIComponent(callsign)}`),
  );
  if (response.status === 404) return null;
  if (!response.ok) return null;
  try {
    const data = (await response.json()) as { route?: string };
    return parseHexdbRoute(data);
  } catch {
    return null;
  }
}

async function fetchRouteFromAdsbdb(callsign: string): Promise<{ origin?: string; destination?: string } | null> {
  const response = await fetch(
    apiUrl(`/api/adsbdb/callsign/${encodeURIComponent(callsign)}`),
  );
  if (response.status === 404) return null;
  if (!response.ok) return null;
  try {
    const data = await response.json();
    return parseAdsbdbRoute(data);
  } catch {
    return null;
  }
}

async function fetchRouteDestination(
  callsign: string,
): Promise<{ origin?: string; destination?: string } | null> {
  const fromHexdb = await fetchRouteFromHexdb(callsign);
  if (fromHexdb?.destination) return fromHexdb;
  return fetchRouteFromAdsbdb(callsign);
}

function applyRouteToState(callsign: string, destination?: string): void {
  const key = normalizeCallsignForRoute(callsign);
  if (!key) return;
  const patch: Partial<Aircraft> = destination ? { routeDestination: destination } : {};
  state.aircraft = state.aircraft.map((target) =>
    normalizeCallsignForRoute(target.callsign) === key ? { ...target, ...patch } : target,
  );
  if (state.trackedAircraft && normalizeCallsignForRoute(state.trackedAircraft.callsign) === key) {
    state.trackedAircraft = { ...state.trackedAircraft, ...patch };
  }
}

function formatRouteDestinationDisplay(aircraft: Aircraft): string {
  return aircraft.routeDestination?.trim() || "—";
}

function targetTrackHeadLabel(aircraft: Aircraft): string {
  return aircraft.registration?.trim() || aircraft.callsign.trim() || aircraft.icao24;
}

const routeInFlight = new Set<string>();

async function enqueueRouteLookup(callsign: string): Promise<void> {
  if (!isLocalProxy()) return;
  const key = normalizeCallsignForRoute(callsign);
  if (!key) return;
  if (routeInFlight.has(key)) return;

  const db = await metadataDb();
  const now = Date.now();
  const cached = await getRouteRecord(db, key);
  if (cached && cached.expiresAt > now) {
    if (cached.status === "hit" && cached.destination) {
      applyRouteToState(key, cached.destination);
      drawDynamicLayers();
    }
    return;
  }

  routeInFlight.add(key);
  try {
    const route = await fetchRouteDestination(key);
    const record: RouteRecord = {
      callsign: key,
      fetchedAt: now,
      expiresAt: now + routeCacheTtlMs(),
      status: route?.destination ? "hit" : "not_found",
      destination: route?.destination,
      origin: route?.origin,
    };
    await putRouteRecord(db, record);
    if (record.status === "hit" && record.destination) {
      applyRouteToState(key, record.destination);
      drawDynamicLayers();
    }
  } finally {
    routeInFlight.delete(key);
  }
}

async function mergeRouteFromCache(callsign: string): Promise<Partial<Aircraft>> {
  const key = normalizeCallsignForRoute(callsign);
  if (!key || !isLocalProxy()) return {};
  const db = await metadataDb();
  const record = await getRouteRecord(db, key);
  const now = Date.now();
  if (record && record.expiresAt > now && record.status === "hit") {
    return routeToAircraft(record);
  }
  return {};
}

let metadataDbPromise: Promise<IDBDatabase> | null = null;

function metadataDb(): Promise<IDBDatabase> {
  metadataDbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("myatc", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("aircraftMetadata")) {
        db.createObjectStore("aircraftMetadata", { keyPath: "icao24" });
      }
      if (!db.objectStoreNames.contains("routeMetadata")) {
        db.createObjectStore("routeMetadata", { keyPath: "callsign" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return metadataDbPromise;
}

function getMetadata(db: IDBDatabase, icao24: string): Promise<MetadataRecord | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("aircraftMetadata", "readonly");
    const request = tx.objectStore("aircraftMetadata").get(icao24);
    request.onsuccess = () => resolve(request.result as MetadataRecord | undefined);
    request.onerror = () => reject(request.error);
  });
}

function putMetadata(db: IDBDatabase, record: MetadataRecord): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("aircraftMetadata", "readwrite");
    tx.objectStore("aircraftMetadata").put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function getRouteRecord(db: IDBDatabase, callsign: string): Promise<RouteRecord | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("routeMetadata", "readonly");
    const request = tx.objectStore("routeMetadata").get(callsign);
    request.onsuccess = () => resolve(request.result as RouteRecord | undefined);
    request.onerror = () => reject(request.error);
  });
}

function putRouteRecord(db: IDBDatabase, record: RouteRecord): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("routeMetadata", "readwrite");
    tx.objectStore("routeMetadata").put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function clearMetadataCache(): Promise<void> {
  return metadataDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(["aircraftMetadata", "routeMetadata"], "readwrite");
        tx.objectStore("aircraftMetadata").clear();
        tx.objectStore("routeMetadata").clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      }),
  );
}

function trimTrailPoints(trail: TrailPoint[], now: number): TrailPoint[] {
  const cutoff = now - TRAIL_RETENTION_MS;
  let kept = trail.filter((point) => point.sampleTime >= cutoff);
  if (kept.length > TRAIL_MAX_POINTS) kept = kept.slice(-TRAIL_MAX_POINTS);
  return kept;
}

function updateTrails(aircraft: Aircraft[], now = Date.now()): void {
  for (const target of aircraft) {
    const trail = state.trails.get(target.icao24) ?? [];
    trail.push({ latitude: target.latitude, longitude: target.longitude, sampleTime: target.sampleTime });
    state.trails.set(target.icao24, trimTrailPoints(trail, now));
  }
}

function pruneStaleTrails(now = Date.now()): void {
  for (const [icao24, trail] of state.trails) {
    const kept = trimTrailPoints(trail, now);
    if (kept.length === 0) state.trails.delete(icao24);
    else state.trails.set(icao24, kept);
  }
}

function operatorLabel(aircraft: Aircraft): string {
  return aircraft.registeredOwners?.trim() || aircraft.operatorFlagCode?.trim() || UNKNOWN_OPERATOR;
}

function viewBoxPosition(lat: number, lon: number): { x: number; y: number } {
  const centerLat = state.config.lat ?? 0;
  const centerLon = state.config.lon ?? 0;
  const radiusMeters = radiusKmFromConfig(state.config) * 1000;
  const metersPerUnit = radiusMeters / PPI_DISC_RADIUS;
  const center = mercator(centerLat, centerLon);
  const point = mercator(lat, lon);
  return {
    x: 50 + (point.x - center.x) / metersPerUnit,
    y: 50 - (point.y - center.y) / metersPerUnit,
  };
}

function isInsidePpiDisc(lat: number, lon: number): boolean {
  const pos = viewBoxPosition(lat, lon);
  const dx = pos.x - 50;
  const dy = pos.y - 50;
  return dx * dx + dy * dy <= PPI_DISC_RADIUS * PPI_DISC_RADIUS;
}

function partitionAircraft(aircraft: Aircraft[]): { onDisc: Aircraft[]; beyondDisc: Aircraft[] } {
  const onDisc: Aircraft[] = [];
  const beyondDisc: Aircraft[] = [];
  for (const target of aircraft) {
    if (isInsidePpiDisc(target.latitude, target.longitude)) onDisc.push(target);
    else beyondDisc.push(target);
  }
  return { onDisc, beyondDisc };
}

function sortAircraftByCallsign(a: Aircraft, b: Aircraft): number {
  const left = (a.callsign.trim() || a.icao24).toUpperCase();
  const right = (b.callsign.trim() || b.icao24).toUpperCase();
  return left.localeCompare(right) || a.icao24.localeCompare(b.icao24);
}

function formatDistanceFromCenter(aircraft: Aircraft): string {
  const centerLat = state.config.lat ?? 0;
  const centerLon = state.config.lon ?? 0;
  const km = haversineKm(centerLat, centerLon, aircraft.latitude, aircraft.longitude);
  if (state.config.units === "nm") return `${(km / 1.852).toFixed(1)} nm`;
  return `${km.toFixed(1)} km`;
}

function operatorGroupKey(aircraft: Aircraft, beyondDisc: Aircraft[]): string {
  return beyondDisc.some((target) => target.icao24 === aircraft.icao24) ? OUTSIDE_RING_GROUP : operatorLabel(aircraft);
}

/** PPI only draws on-disc targets; respects collapsed category and operator groups. */
function isAircraftVisibleOnRadar(aircraft: Aircraft): boolean {
  return (
    !state.collapsedCategories.has(resolveAircraftListCategory(aircraft)) &&
    !state.collapsedOperators.has(operatorLabel(aircraft))
  );
}

function aircraftListRenderKey(onDisc: Aircraft[], beyondDisc: Aircraft[]): string {
  const groups = new Map<string, number>();
  for (const target of onDisc) {
    const operator = operatorLabel(target);
    groups.set(operator, (groups.get(operator) ?? 0) + 1);
  }
  const counts = [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([operator, count]) => `${operator}:${count}`)
    .join("|");
  const selected = state.selectedIcao
    ? state.aircraft.find((aircraft) => aircraft.icao24 === state.selectedIcao)
    : null;
  const selDetail = selected ? `${selected.altitudeFt ?? ""}|${selected.speedKt ?? ""}|${selected.sampleTime}` : "";
  return `${counts}|beyond:${beyondDisc.length}|sel:${state.selectedIcao ?? ""}|${selDetail}`;
}

function normalizeFlightQuery(input: string): string {
  return input.replace(/\s+/g, "").toUpperCase();
}

function callsignMatchesQuery(callsign: string, query: string): boolean {
  const normalizedCallsign = callsign.replace(/\s+/g, "").toUpperCase();
  const normalizedQuery = normalizeFlightQuery(query);
  if (!normalizedQuery) return false;
  return normalizedCallsign === normalizedQuery;
}

function findAircraftByFlightQuery(query: string, aircraft: Aircraft[]): Aircraft | null {
  const matches = aircraft.filter((target) => callsignMatchesQuery(target.callsign, query));
  if (matches.length === 0) return null;
  return matches.reduce((best, target) => (target.sampleTime >= best.sampleTime ? target : best));
}

function loadTrackedFlightQuery(): string | null {
  try {
    const raw = localStorage.getItem(TRACKED_FLIGHT_KEY);
    if (!raw) return null;
    const query = normalizeFlightQuery(raw);
    return query || null;
  } catch {
    return null;
  }
}

function persistTrackedFlightQuery(query: string | null): void {
  if (query) localStorage.setItem(TRACKED_FLIGHT_KEY, query);
  else localStorage.removeItem(TRACKED_FLIGHT_KEY);
}

async function enrichTrackedAircraft(aircraft: Aircraft): Promise<Aircraft> {
  const [merged] = await mergeMetadata([aircraft]);
  const routePatch = await mergeRouteFromCache(merged.callsign);
  const enriched = { ...merged, ...routePatch };
  void enqueueRouteLookup(enriched.callsign);
  return enriched;
}

function clearFlightTrack(): void {
  state.trackedFlightQuery = null;
  state.trackedAircraft = null;
  state.trackedFlightStatus = "idle";
  persistTrackedFlightQuery(null);
  maybeRestartRefreshLoop();
}

async function resolveTrackedFlight(): Promise<void> {
  const query = state.trackedFlightQuery;
  if (!query) {
    state.trackedAircraft = null;
    state.trackedFlightStatus = "idle";
    return;
  }

  const local = findAircraftByFlightQuery(query, state.aircraft);
  if (local) {
    state.trackedAircraft = await enrichTrackedAircraft(local);
    state.trackedFlightStatus = "tracking";
    return;
  }

  if (isFileOrigin() && !isLocalProxy()) {
    state.trackedAircraft = null;
    state.trackedFlightStatus = "not_found";
    return;
  }

  try {
    const sampleTime = Date.now();
    const globalAircraft = await fetchOpenSkyGlobalStates(sampleTime);
    const match = findAircraftByFlightQuery(query, globalAircraft);
    if (match) {
      state.trackedAircraft = await enrichTrackedAircraft(match);
      state.trackedFlightStatus = "tracking";
      return;
    }
  } catch (error) {
    console.warn("Global flight track lookup failed", error);
  }

  state.trackedAircraft = null;
  state.trackedFlightStatus = "not_found";
}

function refreshFlightTrackUi(): void {
  drawPpiLayers();
  renderFlightTrackPanel();
  updateStatusFields();
}

async function applyFlightTrackQuery(rawInput: string): Promise<void> {
  const query = normalizeFlightQuery(rawInput);
  if (!query) {
    clearFlightTrack();
    refreshFlightTrackUi();
    return;
  }

  state.trackedFlightQuery = query;
  persistTrackedFlightQuery(query);
  state.trackedFlightStatus = "searching";
  state.trackedAircraft = null;
  refreshFlightTrackUi();

  await resolveTrackedFlight();
  if (state.trackedAircraft) {
    updateTrails([state.trackedAircraft], Date.now());
  }
  maybeRestartRefreshLoop();
  refreshFlightTrackUi();
}

function renderFlightTrackPanel(): void {
  const panel = document.querySelector<HTMLElement>(".flight-track-panel");
  const body = document.querySelector<HTMLElement>(".flight-track-body");
  const dismiss = document.querySelector<HTMLButtonElement>(".flight-track-dismiss");
  const input = document.querySelector<HTMLInputElement>(".flight-track-input");
  if (!panel || !body || !dismiss || !input) return;

  const showDismiss =
    state.trackedFlightStatus === "tracking" ||
    state.trackedFlightStatus === "searching" ||
    state.trackedFlightStatus === "not_found";
  dismiss.hidden = !showDismiss;

  if (state.trackedFlightQuery && input.value.trim().toUpperCase() !== state.trackedFlightQuery) {
    input.value = state.trackedFlightQuery;
  }

  if (state.trackedFlightStatus === "idle") {
    body.innerHTML = `<p class="muted flight-track-hint">Enter a flight number (callsign), e.g. UAL123, then click Track.</p>`;
    return;
  }

  if (state.trackedFlightStatus === "searching") {
    body.innerHTML = `<p class="flight-track-status">Searching ${escapeHtml(state.trackedFlightQuery ?? "")}…</p>`;
    return;
  }

  if (state.trackedFlightStatus === "not_found") {
    body.innerHTML = `<p class="flight-track-status flight-track-status-warn">${escapeHtml(state.trackedFlightQuery ?? "")} not found. Check the callsign or wait until the flight is airborne and transmitting.</p>`;
    return;
  }

  const aircraft = state.trackedAircraft;
  if (!aircraft) {
    body.innerHTML = `<p class="muted flight-track-hint">No target data.</p>`;
    return;
  }

  const label = aircraft.callsign.trim() || aircraft.icao24;
  const destination = formatRouteDestinationDisplay(aircraft);
  body.innerHTML = `
    <div class="flight-track-target-head">
      ${aircraftListSymbolHtml(aircraft)}
      <div class="flight-track-target-title">
        <span class="flight-track-callsign">${escapeHtml(label)}</span>
        <span class="flight-track-destination">${escapeHtml(destination)}</span>
      </div>
    </div>
    ${aircraftListInfoBarsHtml(aircraft)}
  `;
}

function autoExpandSelectedInList(selected: Aircraft | null, beyondDisc: Aircraft[]): void {
  const icao = state.selectedIcao;
  if (!icao || !selected) {
    lastAutoExpandSelectedIcao = null;
    return;
  }
  if (icao === lastAutoExpandSelectedIcao) return;
  lastAutoExpandSelectedIcao = icao;

  const expandedKey = operatorGroupKey(selected, beyondDisc);
  if (state.collapsedOperators.delete(expandedKey)) persistCollapsedOperators();
  const expandedCategory = resolveAircraftListCategory(selected);
  if (state.collapsedCategories.delete(expandedCategory)) persistCollapsedCategories();
}

function drawPpiLayers(): void {
  const aircraftLayer = document.querySelector<SVGElement>(".aircraft-layer");
  const trailLayer = document.querySelector<SVGElement>(".trail-layer");
  const trackedLayer = document.querySelector<SVGElement>(".tracked-layer");
  const trackedTrailLayer = document.querySelector<SVGElement>(".tracked-trail-layer");
  const flightTrackLayer = document.querySelector<SVGElement>(".flight-track-layer");
  const flightTrackTrailLayer = document.querySelector<SVGElement>(".flight-track-trail-layer");
  if (
    !aircraftLayer ||
    !trailLayer ||
    !trackedLayer ||
    !trackedTrailLayer ||
    !flightTrackLayer ||
    !flightTrackTrailLayer
  ) {
    return;
  }

  const { onDisc, beyondDisc } = getAirspaceView();
  const selected = state.selectedIcao
    ? state.aircraft.find((aircraft) => aircraft.icao24 === state.selectedIcao)
    : null;
  const flight = state.trackedAircraft;
  const excludeIcao = new Set(
    [selected?.icao24, flight?.icao24].filter((icao): icao is string => Boolean(icao)),
  );

  autoExpandSelectedInList(selected ?? null, beyondDisc);

  if (selected) void enqueueRouteLookup(selected.callsign);
  if (flight) void enqueueRouteLookup(flight.callsign);

  if (selected) {
    trackedLayer.innerHTML = aircraftSvg(selected, 1);
    trackedTrailLayer.innerHTML = trailSvg(selected.icao24);
  } else {
    trackedLayer.innerHTML = "";
    trackedTrailLayer.innerHTML = "";
  }

  if (flight) {
    flightTrackLayer.innerHTML = aircraftSvg(flight, 1, "is-flight-tracked");
    flightTrackTrailLayer.innerHTML = trailSvg(flight.icao24);
  } else {
    flightTrackLayer.innerHTML = "";
    flightTrackTrailLayer.innerHTML = "";
  }

  trailLayer.innerHTML = "";
  const selectionOnlyMode = Boolean(selected) && !flight;
  if (selectionOnlyMode) {
    aircraftLayer.innerHTML = "";
  } else {
    const aircraftToDraw = onDisc
      .filter((aircraft) => isAircraftVisibleOnRadar(aircraft))
      .filter((aircraft) => !excludeIcao.has(aircraft.icao24));
    aircraftLayer.innerHTML = aircraftToDraw.map((aircraft) => aircraftSvg(aircraft, 1)).join("");
  }

  fitAircraftTagWidths(aircraftLayer);
  fitAircraftTagWidths(trackedLayer);
  fitAircraftTagWidths(flightTrackLayer);

  bindAircraftClicks();
  renderDetailPanel(selected ?? null);
  renderFlightTrackPanel();
}

function drawDynamicLayers(): void {
  const { onDisc, beyondDisc } = getAirspaceView();
  drawPpiLayers();
  const listKey = aircraftListRenderKey(onDisc, beyondDisc);
  if (listKey !== lastAircraftListKey) {
    lastAircraftListKey = listKey;
    renderAircraftMasterList(onDisc, beyondDisc);
  } else {
    syncAircraftListSelection();
  }
  updateStatusFields();
  renderFlightTrackPanel();
}

function syncAircraftListSelection(): void {
  const list = document.querySelector<HTMLElement>(".aircraft-master-list");
  if (!list) return;
  list.querySelectorAll<HTMLButtonElement>(".aircraft-list-row").forEach((row) => {
    const selected = row.dataset.icao === state.selectedIcao;
    row.classList.toggle("is-selected", selected);
    row.classList.toggle("is-expanded", selected);
    row.setAttribute("aria-selected", String(selected));
  });
  syncSelectedListRowContent();
}

function syncSelectedListRowContent(): void {
  if (!state.selectedIcao) return;
  const aircraft = state.aircraft.find((target) => target.icao24 === state.selectedIcao);
  if (!aircraft) return;
  const row = document.querySelector<HTMLButtonElement>(
    `.aircraft-list-row[data-icao="${CSS.escape(state.selectedIcao)}"]`,
  );
  if (!row) return;

  const label = aircraft.callsign.trim() || aircraft.icao24;
  row.querySelector(".aircraft-list-callsign")!.textContent = label;
  row.querySelector(".aircraft-list-alt")!.textContent = formatNumber(aircraft.altitudeFt, " ft");
  row.querySelector(".aircraft-list-spd")!.textContent = formatNumber(aircraft.speedKt, " kt");
  row.querySelector(".aircraft-list-rng")!.textContent = formatDistanceFromCenter(aircraft);

  const infobars = row.querySelector(".aircraft-list-infobars");
  if (!infobars) {
    row.insertAdjacentHTML("beforeend", aircraftListInfoBarsHtml(aircraft));
    return;
  }
  infobars.outerHTML = aircraftListInfoBarsHtml(aircraft);
}

function aircraftSvg(aircraft: Aircraft, opacity = 1, extraClass = ""): string {
  const pos = projectToViewBox(aircraft.latitude, aircraft.longitude);
  const track = aircraft.track ?? 0;
  const category = resolveAircraftListCategory(aircraft);
  const tagOffset = computeAircraftTagPlacement(pos, getAircraftTagOffsetYForCategory(category, aircraft));
  const tag = `${escapeHtml(aircraft.callsign)} · ${cardinal(track)} · ${formatNumber(aircraft.altitudeFt, " ft")} · ${formatNumber(aircraft.speedKt, " kt")}`;
  const className = extraClass ? `aircraft-target ${extraClass}` : "aircraft-target";
  return `
    <g class="${className}" data-icao="${aircraft.icao24}" style="opacity:${opacity}" transform="translate(${pos.x.toFixed(2)} ${pos.y.toFixed(2)})">
      ${renderAircraftSymbolForCategory(category, track, aircraft)}
      ${renderAircraftTag(tag, tagOffset)}
    </g>`;
}

function formatTrailTimeLabel(sampleTime: number): string {
  return new Date(sampleTime).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function estimateTrailTimeLabelWidth(text: string): number {
  return Math.max(5.5, text.length * 0.95 + 1.6);
}

function trailLabelIndices(trail: TrailPoint[], points: { x: number; y: number }[]): number[] {
  if (trail.length === 0) return [];
  const indices: number[] = [0];
  let lastLabelIndex = 0;
  for (let index = 1; index < trail.length; index++) {
    const isLast = index === trail.length - 1;
    const timeDelta = trail[index].sampleTime - trail[lastLabelIndex].sampleTime;
    const move = Math.hypot(
      points[index].x - points[lastLabelIndex].x,
      points[index].y - points[lastLabelIndex].y,
    );
    if (isLast || timeDelta >= TRAIL_LABEL_MIN_INTERVAL_MS || move >= TRAIL_LABEL_MIN_MOVE_UNITS) {
      if (isLast && indices[indices.length - 1] !== index) indices.push(index);
      else if (!isLast) indices.push(index);
      lastLabelIndex = index;
    }
  }
  return indices;
}

interface TrailLabelPlacement {
  index: number;
  x: number;
  y: number;
  text: string;
  width: number;
}

function layoutTrailTimeLabels(trail: TrailPoint[], points: { x: number; y: number }[]): TrailLabelPlacement[] {
  const indices = trailLabelIndices(trail, points);
  const placed: { x1: number; y1: number; x2: number; y2: number }[] = [];
  const nudgeDirs = [
    { dx: 0, dy: 0 },
    { dx: 0, dy: -TRAIL_LABEL_NUDGE_STEP },
    { dx: 0, dy: TRAIL_LABEL_NUDGE_STEP },
    { dx: TRAIL_LABEL_NUDGE_STEP, dy: 0 },
    { dx: -TRAIL_LABEL_NUDGE_STEP, dy: 0 },
    { dx: TRAIL_LABEL_NUDGE_STEP, dy: -TRAIL_LABEL_NUDGE_STEP },
    { dx: -TRAIL_LABEL_NUDGE_STEP, dy: -TRAIL_LABEL_NUDGE_STEP },
    { dx: TRAIL_LABEL_NUDGE_STEP, dy: TRAIL_LABEL_NUDGE_STEP },
  ];
  const labelHeight = 2.4;
  const placements: TrailLabelPlacement[] = [];

  for (const index of indices) {
    const pos = points[index];
    const text = formatTrailTimeLabel(trail[index].sampleTime);
    const width = estimateTrailTimeLabelWidth(text);
    const baseX = pos.x + TRAIL_LABEL_BASE_OFFSET.x;
    const baseY = pos.y + TRAIL_LABEL_BASE_OFFSET.y;

    for (let attempt = 0; attempt < TRAIL_LABEL_MAX_NUDGE_TRIES; attempt++) {
      const dir = nudgeDirs[Math.min(attempt, nudgeDirs.length - 1)];
      const x = baseX + dir.dx;
      const y = baseY + dir.dy;
      const box = { x1: x - 0.2, y1: y - labelHeight, x2: x + width + 0.2, y2: y + 0.35 };
      const overlaps = placed.some(
        (other) => !(box.x2 < other.x1 || box.x1 > other.x2 || box.y2 < other.y1 || box.y1 > other.y2),
      );
      if (!overlaps) {
        placed.push(box);
        placements.push({ index, x, y, text, width });
        break;
      }
    }
  }

  return placements;
}

function renderTrailTimeLabel(placement: TrailLabelPlacement): string {
  const padX = 0.35;
  const rectY = placement.y - 1.85;
  return `<g class="trail-time-group">
      <rect class="trail-time-bg" x="${placement.x.toFixed(2)}" y="${rectY.toFixed(2)}" width="${(placement.width + padX * 2).toFixed(2)}" height="2.1" rx="0.12" />
      <text class="trail-time" x="${(placement.x + padX).toFixed(2)}" y="${placement.y.toFixed(2)}">${escapeHtml(placement.text)}</text>
    </g>`;
}

function trailSvg(icao24: string): string {
  const trail = state.trails.get(icao24) ?? [];
  if (trail.length < 2) return "";
  const points = trail.map((point) => projectToViewBox(point.latitude, point.longitude));
  const segments = points.slice(1).map((point, index) => {
    const previous = points[index];
    const opacity = 0.2 + (index / Math.max(1, points.length - 2)) * 0.7;
    return `<line x1="${previous.x}" y1="${previous.y}" x2="${point.x}" y2="${point.y}" class="trail-segment" opacity="${opacity.toFixed(2)}" />`;
  });
  const labels = layoutTrailTimeLabels(trail, points).map(renderTrailTimeLabel);
  return [...segments, ...labels].join("");
}

function bindAircraftClicks(): void {
  document
    .querySelectorAll<SVGGElement>(".aircraft-layer .aircraft-target, .tracked-layer .aircraft-target")
    .forEach((node) => {
      node.addEventListener("click", (event) => {
        event.stopPropagation();
        state.selectedIcao = node.dataset.icao ?? null;
        drawDynamicLayers();
      });
    });
}

function renderDetailPanel(aircraft: Aircraft | null): void {
  const panel = document.querySelector<HTMLElement>(".detail-panel");
  if (!panel) return;
  if (!aircraft) {
    panel.innerHTML = `<h3>Track Aircraft</h3><p class="muted">Click an in-range target to track it and show all samples from the last 24 hours.</p>`;
    return;
  }
  panel.innerHTML = `
    <div class="detail-panel-head">
      <span class="detail-panel-registration">${escapeHtml(targetTrackHeadLabel(aircraft))}</span>
      <span class="detail-panel-destination">${escapeHtml(formatRouteDestinationDisplay(aircraft))}</span>
    </div>
    ${detailRow("Callsign", aircraft.callsign.trim() || "--")}
    ${detailRow("ICAO24", aircraft.icao24)}
    ${detailRowType(aircraft)}
    ${detailRow("Category", resolveAircraftListCategory(aircraft))}
    ${detailRow("Operator", operatorLabel(aircraft))}
    ${detailRow("Origin", aircraft.originCountry || "--")}
    ${detailRow("Squawk", aircraft.squawk || "--")}
    ${detailRow("Heading", `${formatNumber(aircraft.track, "°")} (${cardinal(aircraft.track ?? 0)})`)}
    ${detailRow("Last sample", new Date(aircraft.sampleTime).toLocaleString())}
    <div class="detail-panel-actions">
      <button class="btn clear-selection" type="button">Clear selection</button>
    </div>
  `;
  panel.querySelector(".clear-selection")?.addEventListener("click", () => {
    state.selectedIcao = null;
    drawDynamicLayers();
  });
}

function listBarFillRatio(value: number, max: number): number {
  if (!Number.isFinite(value) || max <= 0) return 0;
  return Math.min(1, Math.max(0, value / max));
}

function listProgressBar(fillRatio: number): string {
  const pct = Math.round(Math.min(1, Math.max(0, fillRatio)) * 100);
  return `<div class="aircraft-list-progress" role="presentation"><div class="aircraft-list-progress-fill" style="width:${pct}%"></div></div>`;
}

function aircraftListSymbolHtml(aircraft: Aircraft): string {
  const category = resolveAircraftListCategory(aircraft);
  const track = aircraft.track ?? 0;
  return `<svg class="aircraft-list-symbol" viewBox="-2 -2 4 4" aria-hidden="true">${renderAircraftSymbolForCategory(category, track, aircraft)}</svg>`;
}

function aircraftListInfoBarsHtml(aircraft: Aircraft): string {
  const centerLat = state.config.lat ?? 0;
  const centerLon = state.config.lon ?? 0;
  const rngKm = haversineKm(centerLat, centerLon, aircraft.latitude, aircraft.longitude);
  const maxRng = radiusKmFromConfig(state.config);
  const track = aircraft.track ?? 0;
  return `<div class="aircraft-list-infobars" aria-label="Target telemetry">
    <div class="aircraft-list-info-row">
      <span class="aircraft-list-info-label">ALT</span>
      ${listProgressBar(listBarFillRatio(aircraft.altitudeFt ?? 0, 45000))}
      <span class="aircraft-list-info-value">${escapeHtml(formatNumber(aircraft.altitudeFt, " ft"))}</span>
    </div>
    <div class="aircraft-list-info-row">
      <span class="aircraft-list-info-label">SPD</span>
      ${listProgressBar(listBarFillRatio(aircraft.speedKt ?? 0, 550))}
      <span class="aircraft-list-info-value">${escapeHtml(formatNumber(aircraft.speedKt, " kt"))}</span>
    </div>
    <div class="aircraft-list-info-row">
      <span class="aircraft-list-info-label">RNG</span>
      ${listProgressBar(listBarFillRatio(rngKm, maxRng))}
      <span class="aircraft-list-info-value">${escapeHtml(formatDistanceFromCenter(aircraft))}</span>
    </div>
    <div class="aircraft-list-info-row aircraft-list-info-row-text">
      <span class="aircraft-list-info-label">HDG</span>
      <span class="aircraft-list-info-value">${escapeHtml(formatNumber(aircraft.track, "°"))} ${escapeHtml(cardinal(track))}</span>
    </div>
  </div>`;
}

function aircraftListRowHtml(aircraft: Aircraft): string {
  const label = aircraft.callsign.trim() || aircraft.icao24;
  const selected = state.selectedIcao === aircraft.icao24;
  return `<button type="button" class="aircraft-list-row${selected ? " is-selected is-expanded" : ""}" data-icao="${escapeAttribute(aircraft.icao24)}" aria-selected="${selected}">
    <div class="aircraft-list-row-head">
      ${aircraftListSymbolHtml(aircraft)}
      <span class="aircraft-list-callsign">${escapeHtml(label)}</span>
      <span class="aircraft-list-alt">${escapeHtml(formatNumber(aircraft.altitudeFt, " ft"))}</span>
      <span class="aircraft-list-spd">${escapeHtml(formatNumber(aircraft.speedKt, " kt"))}</span>
      <span class="aircraft-list-rng">${escapeHtml(formatDistanceFromCenter(aircraft))}</span>
    </div>
    ${selected ? aircraftListInfoBarsHtml(aircraft) : ""}
  </button>`;
}

function groupContainsSelected(aircraft: Aircraft[]): boolean {
  return Boolean(state.selectedIcao && aircraft.some((target) => target.icao24 === state.selectedIcao));
}

function aircraftListCategoryHtml(category: AircraftListCategory, groups: Map<string, Aircraft[]>): string {
  const categoryAircraft = [...groups.values()].flat();
  const open = !state.collapsedCategories.has(category) || groupContainsSelected(categoryAircraft);
  const operators = [...groups.keys()].sort((left, right) => {
    if (left === UNKNOWN_OPERATOR) return 1;
    if (right === UNKNOWN_OPERATOR) return -1;
    return left.localeCompare(right);
  });
  const total = operators.reduce((sum, operator) => sum + groups.get(operator)!.length, 0);
  const categoryToggle = categoryToggleCopy(category);
  const body = operators.map((operator) => aircraftListGroupHtml(operator, groups.get(operator)!)).join("");
  return `<details class="aircraft-list-category" data-category="${escapeAttribute(category)}"${open ? " open" : ""}>
    <summary class="aircraft-list-category-head">
      <span class="aircraft-list-category-label">${escapeHtml(category)}</span>
      <span class="aircraft-list-group-count">${total}</span>
      <button type="button" class="btn aircraft-list-category-toggle-all" data-category="${escapeAttribute(category)}" title="${escapeAttribute(categoryToggle.title)}">${categoryToggle.label}</button>
      <span class="aircraft-list-group-chevron" aria-hidden="true"></span>
    </summary>
    <div class="aircraft-list-category-body">${body}</div>
  </details>`;
}

function aircraftListGroupHtml(operator: string, aircraft: Aircraft[], warn = false): string {
  const open = !state.collapsedOperators.has(operator) || groupContainsSelected(aircraft);
  const sorted = [...aircraft].sort(sortAircraftByCallsign);
  const warnClass = warn ? " aircraft-list-group-warn" : "";
  return `<details class="aircraft-list-group${warnClass}" data-operator="${escapeAttribute(operator)}"${open ? " open" : ""}>
    <summary class="aircraft-list-group-head">
      <span class="aircraft-list-group-label">${escapeHtml(operator)}</span>
      <span class="aircraft-list-group-count">${sorted.length}</span>
      <span class="aircraft-list-group-chevron" aria-hidden="true"></span>
    </summary>
    <div class="aircraft-list-group-body">${sorted.map(aircraftListRowHtml).join("")}</div>
  </details>`;
}

function operatorGroupKeys(onDisc: Aircraft[], beyondDisc: Aircraft[]): string[] {
  const keys = new Set<string>();
  for (const target of onDisc) keys.add(operatorLabel(target));
  if (beyondDisc.length > 0) keys.add(OUTSIDE_RING_GROUP);
  return [...keys];
}

function operatorsInCategory(category: AircraftListCategory, onDisc: Aircraft[]): string[] {
  const operators = new Set<string>();
  for (const target of onDisc) {
    if (resolveAircraftListCategory(target) === category) operators.add(operatorLabel(target));
  }
  return [...operators];
}

function isCategorySubtreeCollapsed(category: AircraftListCategory): boolean {
  if (!state.collapsedCategories.has(category)) return false;
  const { onDisc } = getAirspaceView();
  const keys = operatorsInCategory(category, onDisc);
  if (keys.length === 0) return true;
  return keys.every((operator) => state.collapsedOperators.has(operator));
}

function categoryBulkWillCollapse(category: AircraftListCategory): boolean {
  return !isCategorySubtreeCollapsed(category);
}

function categoryToggleCopy(category: AircraftListCategory): { label: string; title: string } {
  const expand = isCategorySubtreeCollapsed(category);
  return {
    label: expand ? "Expand all" : "Collapse all",
    title: expand
      ? `Expand ${category} and all operators`
      : `Collapse ${category} and all operators`,
  };
}

function listFullyCollapsed(): boolean {
  if (state.aircraft.length === 0) return false;
  const { onDisc, beyondDisc } = getAirspaceView();
  for (const category of AIRCRAFT_LIST_CATEGORY_ORDER) {
    const hasCategory = onDisc.some((target) => resolveAircraftListCategory(target) === category);
    if (hasCategory && !state.collapsedCategories.has(category)) return false;
  }
  for (const key of operatorGroupKeys(onDisc, beyondDisc)) {
    if (!state.collapsedOperators.has(key)) return false;
  }
  return true;
}

function listToggleCopy(): { label: string; title: string } {
  const expand = listFullyCollapsed();
  return {
    label: expand ? "Expand all" : "Collapse all",
    title: expand
      ? "Expand all category and operator groups"
      : "Collapse all category and operator groups",
  };
}

function syncCollapseControls(): void {
  const globalCopy = listToggleCopy();
  const globalButton = document.querySelector<HTMLButtonElement>(".aircraft-list-collapse-all");
  if (globalButton) {
    globalButton.textContent = globalCopy.label;
    globalButton.title = globalCopy.title;
  }
  document.querySelectorAll<HTMLDetailsElement>(".aircraft-list-category").forEach((categoryEl) => {
    const category = categoryEl.dataset.category as AircraftListCategory | undefined;
    if (!category) return;
    const copy = categoryToggleCopy(category);
    const toggle = categoryEl.querySelector<HTMLButtonElement>(".aircraft-list-category-toggle-all");
    if (toggle) {
      toggle.textContent = copy.label;
      toggle.title = copy.title;
    }
  });
}

function afterCollapseChange(): void {
  drawPpiLayers();
  syncAircraftListSelection();
  updateStatusFields();
  syncCollapseControls();
}

function applyCategorySubtreeCollapse(category: AircraftListCategory, collapse: boolean): void {
  const { onDisc } = getAirspaceView();
  const keys = operatorsInCategory(category, onDisc);
  if (collapse) {
    state.collapsedCategories.add(category);
    for (const operator of keys) state.collapsedOperators.add(operator);
  } else {
    state.collapsedCategories.delete(category);
    for (const operator of keys) state.collapsedOperators.delete(operator);
  }
  persistCollapsedCategories();
  persistCollapsedOperators();

  const categoryEl = document.querySelector<HTMLDetailsElement>(
    `.aircraft-list-category[data-category="${CSS.escape(category)}"]`,
  );
  if (collapse) categoryEl?.removeAttribute("open");
  else categoryEl?.setAttribute("open", "");
  categoryEl?.querySelectorAll<HTMLDetailsElement>(".aircraft-list-group").forEach((group) => {
    const operator = group.dataset.operator;
    if (!operator || !keys.includes(operator)) return;
    if (collapse) group.removeAttribute("open");
    else group.setAttribute("open", "");
  });

  afterCollapseChange();
}

function applyOperatorCollapse(operator: string, collapse: boolean): void {
  if (collapse) {
    state.collapsedOperators.add(operator);
  } else {
    state.collapsedOperators.delete(operator);
  }
  persistCollapsedOperators();

  const group = document.querySelector<HTMLDetailsElement>(
    `.aircraft-list-group[data-operator="${CSS.escape(operator)}"]`,
  );
  if (collapse) group?.removeAttribute("open");
  else group?.setAttribute("open", "");

  afterCollapseChange();
}

function collapseAllListGroups(): void {
  const { onDisc, beyondDisc } = getAirspaceView();
  for (const category of AIRCRAFT_LIST_CATEGORY_ORDER) state.collapsedCategories.add(category);
  for (const key of operatorGroupKeys(onDisc, beyondDisc)) state.collapsedOperators.add(key);
  persistCollapsedCategories();
  persistCollapsedOperators();
  document.querySelectorAll<HTMLDetailsElement>(".aircraft-master-list .aircraft-list-category").forEach((group) => {
    group.removeAttribute("open");
  });
  document.querySelectorAll<HTMLDetailsElement>(".aircraft-master-list .aircraft-list-group").forEach((group) => {
    group.removeAttribute("open");
  });
  afterCollapseChange();
}

function expandAllListGroups(): void {
  state.collapsedCategories.clear();
  state.collapsedOperators.clear();
  persistCollapsedCategories();
  persistCollapsedOperators();
  document.querySelectorAll<HTMLDetailsElement>(".aircraft-master-list .aircraft-list-category").forEach((group) => {
    group.setAttribute("open", "");
  });
  document.querySelectorAll<HTMLDetailsElement>(".aircraft-master-list .aircraft-list-group").forEach((group) => {
    group.setAttribute("open", "");
  });
  afterCollapseChange();
}

function toggleAllListGroups(): void {
  if (listFullyCollapsed()) expandAllListGroups();
  else collapseAllListGroups();
}

function toggleCategoryOperators(category: AircraftListCategory): void {
  applyCategorySubtreeCollapse(category, categoryBulkWillCollapse(category));
}

function renderAircraftMasterList(onDisc: Aircraft[], beyondDisc: Aircraft[]): void {
  const list = document.querySelector<HTMLElement>(".aircraft-master-list");
  if (!list) return;

  if (state.aircraft.length === 0) {
    lastAircraftListKey = "";
    list.innerHTML = `<p class="muted aircraft-list-empty">No targets in range.</p>`;
    return;
  }

  const byCategory = new Map<AircraftListCategory, Map<string, Aircraft[]>>();
  for (const target of onDisc) {
    const category = resolveAircraftListCategory(target);
    const operator = operatorLabel(target);
    const categoryBucket = byCategory.get(category) ?? new Map<string, Aircraft[]>();
    const operatorBucket = categoryBucket.get(operator) ?? [];
    operatorBucket.push(target);
    categoryBucket.set(operator, operatorBucket);
    byCategory.set(category, categoryBucket);
  }

  const parts: string[] = [];
  if (onDisc.length > 0) {
    parts.push(
      `<div class="aircraft-list-columns"><span></span><span>CALLSIGN</span><span>ALT</span><span>SPD</span><span>RNG</span></div>`,
    );
    for (const category of AIRCRAFT_LIST_CATEGORY_ORDER) {
      const groups = byCategory.get(category);
      if (!groups || groups.size === 0) continue;
      parts.push(aircraftListCategoryHtml(category, groups));
    }
  }
  if (beyondDisc.length > 0) {
    parts.push(aircraftListGroupHtml(OUTSIDE_RING_GROUP, beyondDisc, true));
  }

  list.innerHTML = parts.join("") || `<p class="muted aircraft-list-empty">No targets on disc.</p>`;
  syncCollapseControls();
}

function bindDisplay(): void {
  document.querySelector(".refresh-now")?.addEventListener("click", async () => {
    stopLoops();
    state.sweepKey += 1;
    await refreshTelemetry();
    startLoops();
  });
  document.querySelector(".cycle-refresh")?.addEventListener("click", () => {
    const currentIndex = REFRESH_OPTIONS.indexOf(state.config.refreshMinutes);
    state.config.refreshMinutes = REFRESH_OPTIONS[(currentIndex + 1) % REFRESH_OPTIONS.length];
    saveConfig(state.config);
    stopLoops();
    state.sweepKey += 1;
    startLoops();
    drawDynamicLayers();
  });
  document.querySelector(".fullscreen")?.addEventListener("click", () => void toggleFullscreen());

  bindFlightTrackControls();

  document.querySelector(".aircraft-list-collapse-all")?.addEventListener("click", () => {
    toggleAllListGroups();
  });

  const masterList = document.querySelector<HTMLElement>(".aircraft-master-list");
  masterList?.addEventListener("click", (event) => {
    const categoryToggle = (event.target as HTMLElement).closest<HTMLButtonElement>(
      ".aircraft-list-category-toggle-all",
    );
    if (categoryToggle) {
      event.preventDefault();
      event.stopPropagation();
      const category = categoryToggle.dataset.category as AircraftListCategory | undefined;
      if (category) toggleCategoryOperators(category);
      return;
    }

    const categorySummary = (event.target as HTMLElement).closest("summary.aircraft-list-category-head");
    if (categorySummary) {
      const group = categorySummary.parentElement;
      if (!(group instanceof HTMLDetailsElement) || !group.classList.contains("aircraft-list-category")) return;
      const category = group.dataset.category as AircraftListCategory | undefined;
      if (!category) return;
      event.preventDefault();
      applyCategorySubtreeCollapse(category, group.open);
      return;
    }

    const summary = (event.target as HTMLElement).closest("summary.aircraft-list-group-head");
    if (summary) {
      const group = summary.parentElement;
      if (!(group instanceof HTMLDetailsElement) || !group.classList.contains("aircraft-list-group")) return;
      const operator = group.dataset.operator;
      if (!operator) return;
      event.preventDefault();
      applyOperatorCollapse(operator, group.open);
      return;
    }

    const row = (event.target as HTMLElement).closest<HTMLButtonElement>(".aircraft-list-row");
    if (!row) return;
    event.stopPropagation();
    state.selectedIcao = row.dataset.icao ?? null;
    drawDynamicLayers();
  });
}

function bindFlightTrackControls(): void {
  const input = document.querySelector<HTMLInputElement>(".flight-track-input");
  const apply = document.querySelector<HTMLButtonElement>(".flight-track-apply");
  const dismiss = document.querySelector<HTMLButtonElement>(".flight-track-dismiss");
  if (!input || !apply || !dismiss) return;

  const runTrack = () => void applyFlightTrackQuery(input.value);

  apply.addEventListener("click", runTrack);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      runTrack();
    }
  });
  dismiss.addEventListener("click", () => {
    clearFlightTrack();
    input.value = "";
    refreshFlightTrackUi();
  });
}

function bindConfig(): void {
  const form = document.querySelector<HTMLFormElement>(".config-form");
  if (!form) return;

  form.querySelectorAll<HTMLButtonElement>(".help-trigger").forEach((btn) => {
    btn.addEventListener("click", () => {
      const drawerId = btn.getAttribute("aria-controls") ?? "";
      const drawer = document.getElementById(drawerId);
      if (!drawer) return;
      const open = !drawer.classList.contains("is-open");
      if (open) {
        drawer.hidden = false;
        requestAnimationFrame(() => drawer.classList.add("is-open"));
      } else {
        drawer.classList.remove("is-open");
        drawer.hidden = true;
      }
      btn.setAttribute("aria-expanded", String(open));
    });
  });

  form.querySelector<HTMLInputElement>(".opensky-json-input")?.addEventListener("change", async (event) => {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    try {
      const credentials = extractOpenSkyCredentials(JSON.parse(await file.text()));
      form.querySelector<HTMLInputElement>('[name="openskyClientId"]')!.value = credentials.clientId;
      form.querySelector<HTMLInputElement>('[name="openskyClientSecret"]')!.value = credentials.clientSecret;
      setFormMessage(`Loaded OpenSky credentials from ${file.name}. Save to store them in this browser.`);
    } catch (error) {
      setFormMessage(error instanceof Error ? error.message : "Unable to read OpenSky credentials JSON.", true);
    } finally {
      input.value = "";
    }
  });

  form.addEventListener("change", () => {
    const mode = new FormData(form).get("centerMode");
    form.querySelector<HTMLElement>(".address-fields")?.classList.toggle("hidden", mode !== "address");
    form.querySelector<HTMLElement>(".latlon-fields")?.classList.toggle("hidden", mode !== "latlon");
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const next = configFromForm(data);
    setFormMessage("Saving configuration...");

    try {
      if (next.centerMode === "address") {
        if (!next.mapboxToken) throw new Error("Mapbox token is required to geocode an address.");
        const geocoded = await geocodeAddress(next.address, next.mapboxToken);
        next.lat = geocoded.lat;
        next.lon = geocoded.lon;
        next.resolvedAddress = geocoded.label;
      }
      const normalized = normalizeConfig(next);
      saveConfig(normalized);
      state.config = normalized;
      invalidateAirspaceView();
      state.route = "display";
      location.hash = "#/";
      render();
    } catch (error) {
      setFormMessage(error instanceof Error ? error.message : "Unable to save configuration.", true);
    }
  });

  document.querySelector(".clear-metadata")?.addEventListener("click", async () => {
    await clearMetadataCache();
    setFormMessage("Aircraft and route metadata cache cleared.");
  });
}

function extractOpenSkyCredentials(json: unknown): { clientId: string; clientSecret: string } {
  const candidates = flattenCredentialFields(json);
  const clientId = findCredentialValue(candidates, [
    "client_id",
    "clientid",
    "client-id",
    "openskyclientid",
    "resource",
  ]);
  const clientSecret = findCredentialValue(candidates, [
    "client_secret",
    "clientsecret",
    "client-secret",
    "openskyclientsecret",
    "secret",
  ]);

  if (!clientId || !clientSecret) {
    throw new Error("That JSON did not contain both an OpenSky client ID and client secret.");
  }

  return { clientId, clientSecret };
}

function flattenCredentialFields(value: unknown, prefix = ""): Map<string, string> {
  const fields = new Map<string, string>();
  if (!value || typeof value !== "object") return fields;

  for (const [key, raw] of Object.entries(value)) {
    const normalizedKey = normalizeCredentialKey(key);
    const compoundKey = prefix ? `${prefix}.${normalizedKey}` : normalizedKey;
    if (typeof raw === "string" && raw.trim()) {
      fields.set(normalizedKey, raw.trim());
      fields.set(compoundKey, raw.trim());
    } else if (raw && typeof raw === "object") {
      for (const [childKey, childValue] of flattenCredentialFields(raw, compoundKey)) {
        fields.set(childKey, childValue);
      }
    }
  }

  return fields;
}

function findCredentialValue(fields: Map<string, string>, names: string[]): string | null {
  for (const name of names.map(normalizeCredentialKey)) {
    const exact = fields.get(name);
    if (exact) return exact;
  }

  for (const [key, value] of fields) {
    if (names.some((name) => key.endsWith(`.${normalizeCredentialKey(name)}`))) return value;
  }

  return null;
}

function normalizeCredentialKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function configFromForm(data: FormData): AppConfig {
  const mode = data.get("centerMode") === "address" ? "address" : "latlon";
  const refresh = Number(data.get("refreshMinutes"));

  return normalizeConfig({
    ...state.config,
    centerMode: mode,
    address: String(data.get("address") ?? ""),
    lat: mode === "latlon" ? Number(data.get("lat")) : state.config.lat,
    lon: mode === "latlon" ? Number(data.get("lon")) : state.config.lon,
    radius: Number(data.get("radius") || state.config.radius),
    units: data.get("units") === "nm" ? "nm" : "km",
    refreshMinutes: REFRESH_OPTIONS.includes(refresh as RefreshMinutes)
      ? (refresh as RefreshMinutes)
      : state.config.refreshMinutes,
    mapboxToken: String(data.get("mapboxToken") ?? ""),
    openskyClientId: String(data.get("openskyClientId") ?? ""),
    openskyClientSecret: String(data.get("openskyClientSecret") ?? ""),
    mapCacheDays: Number(data.get("mapCacheDays") || state.config.mapCacheDays),
    aircraftCacheDays: Number(data.get("aircraftCacheDays") || state.config.aircraftCacheDays),
  });
}

async function geocodeAddress(address: string, token: string): Promise<{ lat: number; lon: number; label: string }> {
  const params = new URLSearchParams({ q: address, limit: "1", access_token: token });
  const response = await fetch(`https://api.mapbox.com/search/geocode/v6/forward?${params}`);
  if (!response.ok) throw new Error(`Mapbox geocoding returned ${response.status}`);
  const payload = (await response.json()) as {
    features?: Array<{
      geometry?: { coordinates?: [number, number] };
      properties?: { full_address?: string; name?: string };
    }>;
  };
  const feature = payload.features?.[0];
  const coordinates = feature?.geometry?.coordinates;
  if (!coordinates) throw new Error("No geocoding result found. Previous center was preserved.");
  return {
    lon: coordinates[0],
    lat: coordinates[1],
    label: feature.properties?.full_address ?? feature.properties?.name ?? address,
  };
}

function updateFlightTrackRefreshUi(): void {
  const row = document.querySelector<HTMLElement>(".flight-track-refresh");
  const countdownEl = document.querySelector<HTMLElement>(".flight-track-countdown");
  const pollMode = document.querySelector<HTMLElement>(".flight-track-poll-mode");
  if (!row || !countdownEl || !pollMode) return;

  const active = state.trackedFlightStatus !== "idle";
  row.hidden = !active;
  if (!active) return;

  countdownEl.textContent = state.countdownText;
  const intervalLabel = formatRefreshIntervalLabel(effectiveRefreshIntervalMs());
  pollMode.textContent = isTrackedFlightInLocalFeed()
    ? `In range · polling every ${intervalLabel}`
    : `Out of range · polling every ${intervalLabel}`;
}

function updateStatusFields(): void {
  const status = document.querySelector<HTMLElement>(".status-text");
  const count = document.querySelector<HTMLElement>(".aircraft-count");
  const airspaceCount = document.querySelector<HTMLElement>(".airspace-aircraft-count");
  const airspaceBeyond = document.querySelector<HTMLElement>(".airspace-beyond-ring");
  const airspaceSelected = document.querySelector<HTMLElement>(".airspace-selected");
  const airspaceFlightTrack = document.querySelector<HTMLElement>(".airspace-flight-track");
  const lastPull = document.querySelector<HTMLElement>(".last-pull");
  const countdown = document.querySelector<HTMLElement>(".countdown");
  const interval = document.querySelector<HTMLElement>(".interval");
  const { beyondDisc } = getAirspaceView();
  if (status) status.textContent = state.statusMessage;
  if (count) count.textContent = String(state.aircraft.length);
  if (airspaceCount) airspaceCount.textContent = String(state.aircraft.length);
  if (airspaceBeyond) airspaceBeyond.textContent = String(beyondDisc.length);
  if (airspaceSelected) airspaceSelected.textContent = state.selectedIcao ?? "--";
  if (airspaceFlightTrack) {
    airspaceFlightTrack.textContent =
      state.trackedFlightStatus === "tracking" && state.trackedAircraft
        ? state.trackedAircraft.callsign.trim() || state.trackedFlightQuery || "--"
        : state.trackedFlightQuery && state.trackedFlightStatus === "not_found"
          ? `${state.trackedFlightQuery} (—)`
          : "--";
  }
  if (lastPull) lastPull.textContent = state.lastPullAt ? new Date(state.lastPullAt).toLocaleTimeString() : "--";
  if (countdown) countdown.textContent = state.countdownText;
  if (interval) interval.textContent = formatRefreshIntervalLabel(effectiveRefreshIntervalMs());
  updateFlightTrackRefreshUi();
}

function displayTemplate(): string {
  const { config } = state;
  const center =
    config.lat !== null && config.lon !== null ? `${config.lat.toFixed(4)}, ${config.lon.toFixed(4)}` : "Not set";
  const radiusLabel = `${config.radius} ${config.units.toUpperCase()}`;
  const sweepDuration = `${effectiveRefreshIntervalMs() / 1000}s`;
  const intervalLabel = formatRefreshIntervalLabel(effectiveRefreshIntervalMs());
  return `
    <main class="app-shell">
      <header class="status-strip">
        <div class="brand">MYATC</div>
        <div class="field"><label>Center</label><span>${escapeHtml(config.resolvedAddress || center)}</span></div>
        <div class="field"><label>Coords</label><span>${center}</span></div>
        <div class="field"><label>Radius</label><span class="ppi">${radiusLabel}</span></div>
        <button class="field field-button cycle-refresh" type="button"><label>Refresh / Sweep</label><span class="interval">${intervalLabel}</span><small>click to cycle</small></button>
        <div class="field"><label>Next Pull</label><span class="countdown">${state.countdownText}</span></div>
        <div class="field"><label>Last Pull</label><span class="last-pull">--</span></div>
        <div class="field"><label>In Range</label><span class="aircraft-count">0</span></div>
        <div class="field"><label>Link</label><span class="status-text">${state.statusMessage}</span></div>
        <div class="spacer"></div>
        <button class="btn refresh-now" type="button">Refresh Now</button>
        <button class="btn fullscreen" type="button">Fullscreen</button>
        <a class="btn" href="#/config">Config</a>
      </header>
      <section class="main-grid">
        <aside class="instrument-col">
          ${instrument("Station", [
            ["Route", "#/"],
            ["Map", MAPBOX_STYLE],
            ["Units", config.units.toUpperCase()],
            ["Cache", `${config.mapCacheDays} days`],
          ])}
          <div class="instrument bracket"><h3>Telemetry Log</h3><div class="log"><p class="new">System armed.</p><p>OpenSky pull follows sweep completion.</p><p>hexdb enrichment runs asynchronously.</p><p>Route destination loads for tracked targets.</p></div></div>
        </aside>
        <section class="hero" id="display-root">
          <aside class="detail-panel"></aside>
          <div class="radar">
            <div class="map-layer"></div>
            <div class="sweep" style="animation-duration:${sweepDuration}; --sweep-key:${state.sweepKey}"></div>
            <span class="radius-label">${radiusLabel}</span>
            <svg class="ppi-grid" viewBox="0 0 100 100" aria-hidden="true">
              <circle cx="50" cy="50" r="37.5"></circle>
              <circle cx="50" cy="50" r="25"></circle>
              <line x1="50" y1="2" x2="50" y2="98"></line>
              <line x1="2" y1="50" x2="98" y2="50"></line>
              <line x1="16" y1="16" x2="84" y2="84"></line>
              <line x1="84" y1="16" x2="16" y2="84"></line>
              <text x="50" y="6">N</text><text x="94" y="52">E</text><text x="50" y="97">S</text><text x="4" y="52">W</text>
            </svg>
            <div class="crt"></div>
            <svg class="trail-layer" viewBox="0 0 100 100"></svg>
            <svg class="ppi-range" viewBox="0 0 100 100" aria-hidden="true">
              <circle cx="50" cy="50" r="48"></circle>
            </svg>
            <svg class="aircraft-layer" viewBox="0 0 100 100"></svg>
            <svg class="tracked-trail-layer" viewBox="0 0 100 100" aria-hidden="true"></svg>
            <svg class="tracked-layer" viewBox="0 0 100 100" aria-hidden="true"></svg>
            <svg class="flight-track-trail-layer" viewBox="0 0 100 100" aria-hidden="true"></svg>
            <svg class="flight-track-layer" viewBox="0 0 100 100" aria-hidden="true"></svg>
          </div>
        </section>
        <aside class="instrument-col">
          ${instrument("Airspace", [
            ["Aircraft", "0", "airspace-aircraft-count"],
            ["Beyond ring", "0", "airspace-beyond-ring"],
            ["Selected", "--", "airspace-selected"],
            ["Flight track", "--", "airspace-flight-track"],
            ["Trail Depth", "24 hours"],
            ["Metadata TTL", `${config.aircraftCacheDays} days`],
          ])}
          <div class="instrument bracket flight-track-panel">
            <div class="flight-track-head">
              <h3>Flight Track</h3>
              <button type="button" class="btn flight-track-dismiss" hidden>Dismiss</button>
            </div>
            <div class="flight-track-controls">
              <input type="text" class="flight-track-input" maxlength="8" placeholder="e.g. UAL123" autocomplete="off" spellcheck="false" />
              <button type="button" class="btn flight-track-apply">Track</button>
            </div>
            <div class="flight-track-refresh" hidden>
              <span class="flight-track-refresh-label">Next refresh</span>
              <span class="flight-track-countdown">${state.countdownText}</span>
              <small class="flight-track-poll-mode"></small>
            </div>
            <div class="flight-track-body">
              <p class="muted flight-track-hint">Enter a flight number (callsign), e.g. UAL123, then click Track.</p>
            </div>
          </div>
          <div class="instrument bracket aircraft-list-panel">
            <div class="aircraft-list-head">
              <h3>Aircraft</h3>
              <button type="button" class="btn aircraft-list-collapse-all" title="Collapse all category and operator groups">Collapse all</button>
            </div>
            <div class="aircraft-master-list" role="listbox" aria-label="In-range aircraft">
              <p class="muted aircraft-list-empty">No targets in range.</p>
            </div>
          </div>
        </aside>
      </section>
    </main>
  `;
}

const MAPBOX_CREDENTIAL_HELP_STEPS = [
  'Create a free account at <a href="https://www.mapbox.com/" target="_blank" rel="noopener noreferrer">mapbox.com</a>.',
  'Open <a href="https://account.mapbox.com/access-tokens/" target="_blank" rel="noopener noreferrer">Access tokens</a> in the Mapbox Developer Console.',
  "Copy your <strong>Default public token</strong> (starts with <code>pk.</code>) or click <strong>Create a token</strong>.",
  "Name the token (e.g. <code>MyATC</code>) and enable scopes: <strong>Styles (read)</strong> for static map images; <strong>Geocoding (read)</strong> if you use <strong>Address</strong> center mode.",
  "Create the token and copy the <code>pk.</code> value (you may only see a new token once).",
  "Paste it into <strong>Mapbox token</strong> above.",
  "Click <strong>Save Configuration</strong> — MyATC calls Mapbox from your browser; the token stays in this browser's localStorage only.",
];

const OPENSKY_CREDENTIAL_HELP_STEPS = [
  'Register a free account at <a href="https://opensky-network.org/" target="_blank" rel="noopener noreferrer">opensky-network.org</a>.',
  'Log in and open <a href="https://opensky-network.org/my-opensky/account" target="_blank" rel="noopener noreferrer">My OpenSky → Account</a>.',
  "Create a <strong>new API client</strong> (OAuth2 — username/password API auth is no longer supported).",
  "Download the <strong>credentials JSON</strong> or copy <code>client_id</code> and <code>client_secret</code>.",
  "Either <strong>Upload JSON</strong> above (recommended) or paste ID and secret into the fields below.",
  "Click <strong>Save Configuration</strong> — MyATC exchanges credentials for a short-lived bearer token automatically.",
  "Authenticated use allows ~4,000 API credits/day on <code>/states/*</code>. A <strong>30 sec</strong> refresh is supported; Flight Track polls at least every <strong>5 min</strong> while the target is outside your radius feed (global lookup). Keys stay in this browser only.",
];

function credentialHelpTrigger(drawerId: string): string {
  return `<button type="button" class="help-trigger" aria-expanded="false" aria-controls="${drawerId}" title="How to get credentials">?</button>`;
}

function credentialHelpDrawer(drawerId: string, steps: string[]): string {
  return `
    <div class="help-drawer" id="${drawerId}" hidden>
      <div class="help-drawer-inner">
        <ol class="help-steps">${steps.map((step) => `<li>${step}</li>`).join("")}</ol>
      </div>
    </div>
  `;
}

function configTemplate(config: AppConfig, setupRequired: boolean): string {
  return `
    <main class="config-page">
      <section class="config-card">
        <div class="config-head">
          <p class="eyebrow">MYATC Configuration</p>
          <h1>${setupRequired ? "One-time setup required" : "Configuration"}</h1>
          <p>Credentials stay in this browser. They are not bundled into <code>myatc.html</code> when you build or share the app.</p>
        </div>
        <form class="config-form">
          <fieldset>
            <legend>Center</legend>
            <div class="radio-row">
              <label class="radio-card"><input type="radio" name="centerMode" value="address" ${config.centerMode === "address" ? "checked" : ""}> <span>Address</span></label>
              <label class="radio-card"><input type="radio" name="centerMode" value="latlon" ${config.centerMode === "latlon" ? "checked" : ""}> <span>Latitude / longitude</span></label>
            </div>
            <div class="address-fields ${config.centerMode === "address" ? "" : "hidden"}">
              <label>Address <input name="address" value="${escapeAttribute(config.address)}" placeholder="1600 Pennsylvania Ave NW, Washington DC"></label>
            </div>
            <div class="latlon-fields grid-2 ${config.centerMode === "latlon" ? "" : "hidden"}">
              <label>Latitude <input name="lat" type="number" step="0.000001" value="${config.lat ?? ""}"></label>
              <label>Longitude <input name="lon" type="number" step="0.000001" value="${config.lon ?? ""}"></label>
            </div>
            <div class="grid-3">
              <label>Radius <input name="radius" type="number" min="1" max="250" value="${config.radius}"></label>
              <label>Units <select name="units"><option value="km" ${config.units === "km" ? "selected" : ""}>km</option><option value="nm" ${config.units === "nm" ? "selected" : ""}>nm</option></select></label>
              <label>Refresh <select name="refreshMinutes">${REFRESH_OPTIONS.map((minutes) => `<option value="${minutes}" ${config.refreshMinutes === minutes ? "selected" : ""}>${refreshOptionLabel(minutes)}</option>`).join("")}</select></label>
            </div>
          </fieldset>
          <fieldset>
            <legend>API credentials</legend>
            <label class="label-with-help">
              <span class="label-row">
                <span>Mapbox token</span>
                ${credentialHelpTrigger("help-mapbox")}
              </span>
              <input name="mapboxToken" type="password" autocomplete="off" value="${escapeAttribute(config.mapboxToken)}">
            </label>
            ${credentialHelpDrawer("help-mapbox", MAPBOX_CREDENTIAL_HELP_STEPS)}
            <div class="opensky-help-header">
              <strong>OpenSky API credentials</strong>
              ${credentialHelpTrigger("help-opensky")}
            </div>
            <div class="upload-row">
              <div>
                <strong>OpenSky credentials JSON</strong>
                <p>Choose the JSON file OpenSky provides. MyATC will fill the client ID and secret below.</p>
              </div>
              <label class="file-button">
                Upload JSON
                <input class="opensky-json-input" type="file" accept="application/json,.json">
              </label>
            </div>
            <div class="grid-2">
              <label>OpenSky client ID <input name="openskyClientId" type="password" autocomplete="off" value="${escapeAttribute(config.openskyClientId)}"></label>
              <label>OpenSky client secret <input name="openskyClientSecret" type="password" autocomplete="off" value="${escapeAttribute(config.openskyClientSecret)}"></label>
            </div>
            ${credentialHelpDrawer("help-opensky", OPENSKY_CREDENTIAL_HELP_STEPS)}
          </fieldset>
          <fieldset>
            <legend>Caches</legend>
            <div class="grid-2">
              <label>Map cache days <input name="mapCacheDays" type="number" min="7" value="${config.mapCacheDays}"></label>
              <label>Aircraft metadata cache days <input name="aircraftCacheDays" type="number" min="7" value="${config.aircraftCacheDays}"></label>
            </div>
            <button class="btn clear-metadata" type="button">Clear aircraft metadata cache</button>
          </fieldset>
          <p class="form-message" role="status"></p>
          <div class="form-actions">
            <button class="btn active" type="submit">Save Configuration</button>
            <a class="btn" href="#/">Display</a>
          </div>
        </form>
      </section>
    </main>
  `;
}

function instrument(title: string, rows: Array<[string, string] | [string, string, string]>): string {
  return `<div class="instrument bracket"><h3>${title}</h3>${rows
    .map((row) => {
      const [label, value, valueClass] = row;
      const classAttr = valueClass ? ` class="val ${valueClass}"` : ` class="val"`;
      return `<div class="row"><span>${label}</span><span${classAttr}>${escapeHtml(value)}</span></div>`;
    })
    .join("")}</div>`;
}

function detailRow(label: string, value: string): string {
  return `<div class="row"><span>${label}</span><span class="val">${escapeHtml(value)}</span></div>`;
}

function detailRowType(aircraft: Aircraft): string {
  const icaoType = aircraft.icaoTypeCode?.trim();
  const typeDescription = aircraft.typeDescription?.trim();
  if (!icaoType && !typeDescription) {
    return detailRow("Type", "--");
  }
  const parts: string[] = [];
  if (icaoType) parts.push(escapeHtml(icaoType));
  if (typeDescription) {
    const href = `https://www.google.com/search?q=${encodeURIComponent(typeDescription)}`;
    parts.push(
      `<a class="type-search-link" href="${href}" target="_blank" rel="noopener noreferrer">${escapeHtml(typeDescription)}</a>`,
    );
  }
  return `<div class="row"><span>Type</span><span class="val">${parts.join(" / ")}</span></div>`;
}

function projectToViewBox(lat: number, lon: number): { x: number; y: number } {
  const pos = viewBoxPosition(lat, lon);
  return {
    x: clamp(pos.x, 2, 98),
    y: clamp(pos.y, 2, 98),
  };
}

function mercator(lat: number, lon: number): { x: number; y: number } {
  const clampedLat = clamp(lat, -85.05112878, 85.05112878);
  return {
    x: EARTH_RADIUS_M * degreesToRadians(lon),
    y: EARTH_RADIUS_M * Math.log(Math.tan(Math.PI / 4 + degreesToRadians(clampedLat) / 2)),
  };
}

function boundingBox(
  lat: number,
  lon: number,
  radiusKm: number,
): { lamin: number; lomin: number; lamax: number; lomax: number } {
  const deltaLat = (radiusKm / EARTH_RADIUS_KM) * (180 / Math.PI);
  const deltaLon = (radiusKm / (EARTH_RADIUS_KM * Math.cos(degreesToRadians(lat)))) * (180 / Math.PI);
  return {
    lamin: lat - deltaLat,
    lomin: lon - deltaLon,
    lamax: lat + deltaLat,
    lomax: lon + deltaLon,
  };
}

function calculateZoom(lat: number, radiusKm: number, pixels: number): number {
  return Math.log2((78.27151696 * pixels * Math.cos(degreesToRadians(lat))) / radiusKm);
}

function radiusKmFromConfig(config: AppConfig): number {
  return config.units === "nm" ? config.radius * 1.852 : config.radius;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = degreesToRadians(lat2 - lat1);
  const dLon = degreesToRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(degreesToRadians(lat1)) * Math.cos(degreesToRadians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function degreesToRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function asNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function metersToFeet(value: number | null): number | null {
  return value === null ? null : Math.round(value * 3.28084);
}

function metersPerSecondToKnots(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1.94384);
}

function normalizeHeading(value: number | null): number | null {
  return value === null ? null : ((value % 360) + 360) % 360;
}

function cardinal(track: number): string {
  return CARDINALS[Math.round(track / 45) % 8];
}

function formatNumber(value: number | null, suffix: string): string {
  return value === null ? `--${suffix}` : `${value.toLocaleString()}${suffix}`;
}

function formatCountdown(ms: number): string {
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

async function toggleFullscreen(): Promise<void> {
  const root = document.querySelector<HTMLElement>("#display-root") ?? document.documentElement;
  if (document.fullscreenElement) {
    await document.exitFullscreen();
  } else {
    await root.requestFullscreen();
  }
}

function setFormMessage(message: string, isError = false): void {
  const node = document.querySelector<HTMLElement>(".form-message");
  if (!node) return;
  node.textContent = message;
  node.classList.toggle("error", isError);
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[char] ?? char,
  );
}

function escapeAttribute(value: string): string {
  return escapeHtml(value);
}
