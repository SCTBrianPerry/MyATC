# MyATC

MyATC is a browser-only radar-style airspace viewer. It lets you configure a center point and radius, then renders a dark Mapbox backdrop with OpenSky aircraft telemetry, hexdb.io aircraft metadata enrichment, route destination lookup (hexdb + adsbdb via the local proxy), aircraft trails, and tactical PPI chrome. Enter a flight number (callsign) in **Flight Track** to follow one target on the PPI (in-range feed first, then global OpenSky lookup); this is separate from clicking an aircraft to inspect it.

## Recommended: desktop shortcut (local proxy)

The easiest way to run MyATC with live telemetry is the local proxy launcher. It starts a tiny server on your machine, opens the browser, and **shuts the server down automatically** when the page stops sending heartbeats (about 45 seconds after you close the tab).

### One-time setup

```bash
npm install
npm run build
npm run shortcut
```

This creates **MyATC** on your Windows desktop.

### Daily use

Double-click the **MyATC** desktop shortcut, or run:

```bash
npm run launch
```

Your browser opens `http://127.0.0.1:8787/myatc.html`. Configure Mapbox and OpenSky credentials in `#/config` on first use.

The local server:

- Serves `dist/myatc.html`
- Proxies OpenSky auth and telemetry (avoids browser CORS)
- Proxies hexdb aircraft/route and adsbdb callsign route lookups for destination enrichment
- Exits when no heartbeat is received for 45 seconds (tab closed or browser quit)

## Development

```bash
npm install
npm run server   # terminal 1 — local API proxy on :8787
npm run dev      # terminal 2 — Vite proxies /api to the proxy
```

Open the Vite URL in a browser and use `#/config` to enter your Mapbox and OpenSky credentials.

For a production-like test with the local proxy:

```bash
npm run build
npm run launch
```

## Build

```bash
npm run build
```

The production artifact is:

```text
dist/myatc.html
```

You can also serve the build manually:

```bash
npx serve dist -p 5173
```

Then open `http://localhost:5173/myatc.html`.

## Opening `dist/myatc.html` directly (`file://`)

Double-clicking the HTML file works for the map and UI, but **live telemetry is disabled** because aircraft API providers block browser requests from `file://` (`Origin: null`). Use the desktop shortcut instead.

## Credentials

API keys are stored only in the current browser's local storage. They are not embedded into the built `myatc.html`, so each recipient or machine configures its own credentials.

On the Configuration page, you can either paste OpenSky client credentials manually or upload the credentials `.json` file OpenSky provides. The file is read locally in the browser and used to fill the client ID and secret fields. When using the local proxy, credentials are sent to `127.0.0.1` only and forwarded to OpenSky by the local server.
