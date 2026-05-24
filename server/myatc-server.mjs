import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const PORT = Number(process.env.MYATC_PORT || 8787);
const HEARTBEAT_TIMEOUT_MS = 45_000;
const HEARTBEAT_CHECK_MS = 5_000;

const OPENSKY_TOKEN_URL = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";
const OPENSKY_STATES_URL = "https://opensky-network.org/api/states/all";
const HEXDB_AIRCRAFT_URL = "https://hexdb.io/api/v1/aircraft";
const HEXDB_ROUTE_ICAO_URL = "https://hexdb.io/api/v1/route/icao";
const ADSBDB_CALLSIGN_URL = "https://api.adsbdb.com/v0/callsign";

function normalizeCallsignParam(callsign) {
  const normalized = String(callsign ?? "")
    .trim()
    .toUpperCase();
  if (!/^[A-Z0-9]{1,8}$/.test(normalized)) return null;
  return normalized;
}

async function proxyHexdbRoute(callsign) {
  const normalized = normalizeCallsignParam(callsign);
  if (!normalized) {
    return { status: 400, text: JSON.stringify({ error: "Invalid callsign" }) };
  }
  const response = await fetch(`${HEXDB_ROUTE_ICAO_URL}/${encodeURIComponent(normalized)}`);
  const text = await response.text();
  return { status: response.status, text };
}

async function proxyAdsbdbCallsign(callsign) {
  const normalized = normalizeCallsignParam(callsign);
  if (!normalized) {
    return { status: 400, text: JSON.stringify({ error: "Invalid callsign" }) };
  }
  const response = await fetch(`${ADSBDB_CALLSIGN_URL}/${encodeURIComponent(normalized)}`);
  const text = await response.text();
  return { status: response.status, text };
}

let lastHeartbeat = Date.now();

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json", ...corsHeaders() });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function proxyOpenSkyToken(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error("Invalid JSON body");
  }

  const clientId = String(parsed.clientId ?? "").trim();
  const clientSecret = String(parsed.clientSecret ?? "").trim();
  if (!clientId || !clientSecret) {
    throw new Error("clientId and clientSecret are required");
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
  });

  const response = await fetch(OPENSKY_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`OpenSky auth returned ${response.status}: ${text.slice(0, 200)}`);
  }

  return JSON.parse(text);
}

async function proxyOpenSkyStates(url, authorization) {
  const response = await fetch(url, {
    headers: authorization ? { Authorization: authorization } : undefined,
  });
  const text = await response.text();
  return { status: response.status, text };
}

async function proxyHexdbAircraft(icao24) {
  const normalized = String(icao24 ?? "")
    .trim()
    .toUpperCase();
  if (!/^[0-9A-F]{6}$/i.test(normalized)) {
    return { status: 400, text: JSON.stringify({ error: "Invalid ICAO24" }) };
  }
  const response = await fetch(`${HEXDB_AIRCRAFT_URL}/${encodeURIComponent(normalized)}`);
  const text = await response.text();
  return { status: response.status, text };
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === "/" ? path.join(DIST, "myatc.html") : path.join(DIST, pathname.replace(/^\//, ""));

  if (!filePath.startsWith(DIST)) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    const fallback = path.join(DIST, "myatc.html");
    if (fs.existsSync(fallback)) filePath = fallback;
    else {
      res.writeHead(404, corsHeaders());
      res.end("Not found. Run npm run build first.");
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".png": "image/png",
    ".ico": "image/x-icon",
  };

  res.writeHead(200, { "Content-Type": types[ext] ?? "application/octet-stream", ...corsHeaders() });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const pathname = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  if (pathname === "/api/health" && req.method === "GET") {
    sendJson(res, 200, { ok: true, port: PORT });
    return;
  }

  if (pathname === "/api/heartbeat" && req.method === "POST") {
    lastHeartbeat = Date.now();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/opensky/token" && req.method === "POST") {
    try {
      const bodyText = await readBody(req);
      const payload = await proxyOpenSkyToken(bodyText);
      sendJson(res, 200, payload);
    } catch (error) {
      sendJson(res, 502, { error: error instanceof Error ? error.message : "Token proxy failed" });
    }
    return;
  }

  if (pathname === "/api/opensky/states/all" && req.method === "GET") {
    try {
      const upstream = `${OPENSKY_STATES_URL}?${url.searchParams.toString()}`;
      const authorization = req.headers.authorization ?? "";
      const result = await proxyOpenSkyStates(upstream, authorization);
      res.writeHead(result.status, { "Content-Type": "application/json", ...corsHeaders() });
      res.end(result.text);
    } catch (error) {
      sendJson(res, 502, { error: error instanceof Error ? error.message : "States proxy failed" });
    }
    return;
  }

  const hexdbMatch = pathname.match(/^\/api\/hexdb\/aircraft\/([0-9A-Fa-f]{6})$/);
  if (hexdbMatch && req.method === "GET") {
    try {
      const result = await proxyHexdbAircraft(hexdbMatch[1]);
      res.writeHead(result.status, { "Content-Type": "application/json", ...corsHeaders() });
      res.end(result.text);
    } catch (error) {
      sendJson(res, 502, { error: error instanceof Error ? error.message : "hexdb proxy failed" });
    }
    return;
  }

  const hexdbRouteMatch = pathname.match(/^\/api\/hexdb\/route\/icao\/([A-Za-z0-9]{1,8})$/);
  if (hexdbRouteMatch && req.method === "GET") {
    try {
      const result = await proxyHexdbRoute(hexdbRouteMatch[1]);
      res.writeHead(result.status, { "Content-Type": "application/json", ...corsHeaders() });
      res.end(result.text);
    } catch (error) {
      sendJson(res, 502, { error: error instanceof Error ? error.message : "hexdb route proxy failed" });
    }
    return;
  }

  const adsbdbMatch = pathname.match(/^\/api\/adsbdb\/callsign\/([A-Za-z0-9]{1,8})$/);
  if (adsbdbMatch && req.method === "GET") {
    try {
      const result = await proxyAdsbdbCallsign(adsbdbMatch[1]);
      res.writeHead(result.status, { "Content-Type": "application/json", ...corsHeaders() });
      res.end(result.text);
    } catch (error) {
      sendJson(res, 502, { error: error instanceof Error ? error.message : "adsbdb proxy failed" });
    }
    return;
  }

  if (req.method === "GET") {
    serveStatic(req, res, pathname);
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`MyATC local server http://127.0.0.1:${PORT}/myatc.html`);
  console.log("Heartbeat timeout:", HEARTBEAT_TIMEOUT_MS / 1000, "seconds idle");
});

const heartbeatTimer = setInterval(() => {
  if (Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT_MS) {
    console.log("No heartbeat received — shutting down.");
    clearInterval(heartbeatTimer);
    server.close(() => process.exit(0));
  }
}, HEARTBEAT_CHECK_MS);

process.on("SIGINT", () => {
  clearInterval(heartbeatTimer);
  server.close(() => process.exit(0));
});
