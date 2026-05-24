/** Metadata used to pick a PPI aircraft silhouette (hexdb-enriched fields). */

import commercialSvg from "./assets/aircraft/commercial.svg?raw";

import helicopterSvg from "./assets/aircraft/helicopter.svg?raw";
import militarySvg from "./assets/aircraft/military.svg?raw";
import otherSvg from "./assets/aircraft/other.svg?raw";
import privateSvg from "./assets/aircraft/private.svg?raw";

export interface AircraftSymbolInput {
  icaoTypeCode?: string;

  typeDescription?: string;

  manufacturer?: string;

  registeredOwners?: string;

  operatorFlagCode?: string;
}

export type AircraftSymbolKind = "commercial" | "helicopter" | "military" | "private" | "default";

/** PPI symbol footprint — matches fallback triangle bounds (see TRIANGLE_POINTS). */
const TRIANGLE_POINTS = "0,-2.1875 1.5,1.3125 -1.5,1.3125";
const SYMBOL_RENDER_WIDTH = 3;
const SYMBOL_RENDER_HEIGHT = 3.5;
const TARGET_HEIGHT = SYMBOL_RENDER_HEIGHT;
const TAG_GAP_ABOVE_SYMBOL = 2.5;
const TAG_BG_HALF_HEIGHT = 1.25;

function computeTagOffsetY(shapeDelta = 0): number {
  return -(SYMBOL_RENDER_HEIGHT / 2 + TAG_GAP_ABOVE_SYMBOL + TAG_BG_HALF_HEIGHT) + shapeDelta;
}

const DEFAULT_TAG_OFFSET_Y = computeTagOffsetY();

interface IconDef {
  viewBox: string;

  /** Inner SVG markup (paths inside potrace transform group). */

  inner: string;

  headingOffset: number;

  tagOffsetY: number;
}

function parseSvgAsset(raw: string): IconDef | null {
  const viewBoxMatch = raw.match(/viewBox="([^"]+)"/i);

  if (!viewBoxMatch) return null;

  const inner = raw

    .replace(/<\?xml[^>]*>/gi, "")

    .replace(/<svg[^>]*>/i, "")

    .replace(/<\/svg>\s*$/i, "")

    .trim();

  if (!inner.includes("<path")) return null;

  return {
    viewBox: viewBoxMatch[1],

    inner: inner.replace(/<path /gi, '<path class="aircraft-symbol" '),

    headingOffset: 0,

    tagOffsetY: DEFAULT_TAG_OFFSET_Y,
  };
}

function symbolRenderSize(): { width: number; height: number } {
  return { width: SYMBOL_RENDER_WIDTH, height: SYMBOL_RENDER_HEIGHT };
}

function buildIcon(raw: string, tagOffsetY: number): IconDef {
  const parsed = parseSvgAsset(raw);

  if (!parsed) {
    return {
      viewBox: "0 0 1 1",

      inner: "",

      headingOffset: 0,

      tagOffsetY,
    };
  }

  parsed.tagOffsetY = tagOffsetY;

  return parsed;
}

const CATEGORY_ICONS: Record<"commercial" | "military" | "private", IconDef> = {
  commercial: buildIcon(commercialSvg, computeTagOffsetY(-0.2)),
  military: buildIcon(militarySvg, computeTagOffsetY(-0.05)),
  private: buildIcon(privateSvg, computeTagOffsetY()),
};

const HELICOPTER_ICON = buildIcon(helicopterSvg, computeTagOffsetY());
const OTHER_ICON = buildIcon(otherSvg, computeTagOffsetY(-0.05));

function iconForCategory(category: Exclude<AircraftListCategory, "Other">): IconDef {
  switch (category) {
    case "Commercial":
      return CATEGORY_ICONS.commercial;
    case "Military":
      return CATEGORY_ICONS.military;
    case "Private":
      return CATEGORY_ICONS.private;
  }
}

function renderTriangle(track: number, headingOffset: number): string {
  const rotation = track + headingOffset;

  return `<polygon class="aircraft-symbol" points="${TRIANGLE_POINTS}" transform="rotate(${rotation})" />`;
}

function renderSvgIcon(def: IconDef, track: number): string {
  if (!def.inner) return renderTriangle(track, def.headingOffset);

  const rotation = track + def.headingOffset;

  const { width, height } = symbolRenderSize();

  const x = (-width / 2).toFixed(4);

  const y = (-height / 2).toFixed(4);

  return `<g transform="rotate(${rotation})"><svg x="${x}" y="${y}" width="${width.toFixed(4)}" height="${height.toFixed(4)}" viewBox="${def.viewBox}" preserveAspectRatio="xMidYMid meet" overflow="hidden" aria-hidden="true">${def.inner}</svg></g>`;
}

const HELICOPTER_TYPE_KEYWORDS = ["helicopter", "rotorcraft", "rotor", "helo", "turboshaft"];

const HELICOPTER_CODE_PREFIXES = [
  "EC",

  "AS",

  "R44",

  "R66",

  "B06",

  "B47",

  "H60",

  "UH",

  "AH",

  "S76",

  "AW",

  "BK17",

  "H125",

  "H130",

  "H135",

  "H145",

  "H155",

  "H160",

  "H175",

  "H215",

  "H225",

  "MD5",

  "MD6",

  "MD9",

  "NH9",

  "A109",

  "A119",

  "A139",

  "A169",
];

const HELICOPTER_MANUFACTURERS = [
  "bell",

  "robinson",

  "sikorsky",

  "airbus helicopters",

  "leonardo",

  "eurocopter",

  "agusta",

  "kaman",

  "md helicopters",
];

const MILITARY_TYPE_KEYWORDS = [
  "fighter",

  "interceptor",

  "attack",

  "tactical",

  "jet trainer",

  "military jet",

  "supersonic",

  "strike fighter",
];

const MILITARY_CODE_PREFIXES = [
  "F16",

  "F15",

  "F18",

  "F35",

  "F22",

  "F4",

  "F5",

  "F14",

  "MIG",

  "MG29",

  "SU27",

  "SU30",

  "SU35",

  "TOR",

  "T38",

  "A10",

  "EA18",

  "RFAL",

  "HAR",

  "JAS",

  "EUFI",

  "M346",

  "L39",
];

const MILITARY_MANUFACTURERS = [
  "lockheed",

  "general dynamics",

  "mcdonnell",

  "northrop",

  "dassault",

  "sukhoi",

  "mikoyan",

  "bae systems",

  "saab",
];

const MILITARY_TRANSPORT_PREFIXES = ["C17", "C130", "KC", "E3", "E6", "E8", "P8", "C5", "C141"];

const COMMERCIAL_TYPE_KEYWORDS = [
  "airliner",

  "jet airliner",

  "passenger",

  "widebody",

  "narrowbody",

  "turbofan",

  "regional jet",
];

const COMMERCIAL_CODE_PREFIXES = [
  "A3",

  "A35",

  "A38",

  "A40",

  "B73",

  "B74",

  "B75",

  "B77",

  "B78",

  "E17",

  "E19",

  "E75",

  "E90",

  "CRJ",

  "DH8",

  "AT7",

  "ATR",

  "MD8",

  "MD9",

  "B71",

  "B72",

  "DC10",

  "L101",

  "A330",

  "A340",
];

const COMMERCIAL_MANUFACTURERS = ["airbus", "boeing", "embraer", "bombardier", "atr", "mcdonnell douglas"];

const PRIVATE_TYPE_KEYWORDS = [
  "light aircraft",

  "single engine",

  "twin engine",

  "twin piston",

  "piston",

  "turboprop",

  "general aviation",

  "private",

  "recreational",

  "ultralight",

  "business jet",

  "light jet",

  "amateur built",

  "landplane",

  "amphibian",
];

const PRIVATE_CODE_PREFIXES = [
  "C172",

  "C152",

  "C182",

  "C206",

  "C210",

  "C414",

  "PA28",

  "PA32",

  "PA46",

  "SR20",

  "SR22",

  "BE20",

  "BE30",

  "BE40",

  "BE58",

  "PC12",

  "C25",

  "C50",

  "C51",

  "C52",

  "C55",

  "C56",

  "C68",

  "DA40",

  "DA42",

  "DA62",

  "M20",

  "TBM",

  "P28",

  "P32",

  "P46",

  "DV20",

  "AA5",

  "B350",

  "E50",

  "E55",

  "GLF",

  "CL30",

  "CL35",

  "CL60",
];

const PRIVATE_MANUFACTURERS = [
  "cessna",

  "piper",

  "beechcraft",

  "beech",

  "cirrus",

  "diamond",

  "mooney",

  "daher",

  "pilatus",

  "textron",

  "gulfstream",

  "learjet",

  "hawker",

  "socata",

  "vans",

  "grumman",
];

/** hexdb RegisteredOwners / OperatorFlagCode values for US armed services. */

const MILITARY_OPERATOR_PATTERNS = [
  "united states air force",

  "united states coast guard",

  "united states navy",

  "united states army",

  "us air force",

  "us coast guard",

  "us navy",

  "us army",
] as const;

function norm(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function hasKeyword(haystack: string, keywords: readonly string[]): boolean {
  if (!haystack) return false;

  return keywords.some((keyword) => haystack.includes(keyword));
}

function matchesPrefix(code: string, prefixes: readonly string[]): boolean {
  const upper = code.trim().toUpperCase();

  if (!upper) return false;

  return prefixes.some((prefix) => upper.startsWith(prefix.toUpperCase()));
}

function matchesManufacturer(manufacturer: string, names: readonly string[]): boolean {
  if (!manufacturer) return false;

  return names.some((name) => manufacturer.includes(name));
}

function hasTypeMetadata(aircraft: AircraftSymbolInput): boolean {
  return !!(aircraft.icaoTypeCode?.trim() || aircraft.typeDescription?.trim() || aircraft.manufacturer?.trim());
}

function operatorName(aircraft: AircraftSymbolInput): string {
  return norm(aircraft.registeredOwners) || norm(aircraft.operatorFlagCode);
}

function isMilitaryOperator(aircraft: AircraftSymbolInput): boolean {
  const operator = operatorName(aircraft);

  if (!operator) return false;

  return MILITARY_OPERATOR_PATTERNS.some((pattern) => operator.includes(pattern));
}

function isHelicopter(aircraft: AircraftSymbolInput): boolean {
  const type = norm(aircraft.typeDescription);

  const code = aircraft.icaoTypeCode ?? "";

  const mfg = norm(aircraft.manufacturer);

  return (
    hasKeyword(type, HELICOPTER_TYPE_KEYWORDS) ||
    matchesPrefix(code, HELICOPTER_CODE_PREFIXES) ||
    matchesManufacturer(mfg, HELICOPTER_MANUFACTURERS)
  );
}

function isMilitaryFighter(aircraft: AircraftSymbolInput): boolean {
  const code = aircraft.icaoTypeCode ?? "";

  if (matchesPrefix(code, MILITARY_TRANSPORT_PREFIXES)) return false;

  const type = norm(aircraft.typeDescription);

  const mfg = norm(aircraft.manufacturer);

  return (
    hasKeyword(type, MILITARY_TYPE_KEYWORDS) ||
    matchesPrefix(code, MILITARY_CODE_PREFIXES) ||
    matchesManufacturer(mfg, MILITARY_MANUFACTURERS)
  );
}

function isCommercial(aircraft: AircraftSymbolInput): boolean {
  const type = norm(aircraft.typeDescription);

  const code = aircraft.icaoTypeCode ?? "";

  const mfg = norm(aircraft.manufacturer);

  return (
    hasKeyword(type, COMMERCIAL_TYPE_KEYWORDS) ||
    matchesPrefix(code, COMMERCIAL_CODE_PREFIXES) ||
    matchesManufacturer(mfg, COMMERCIAL_MANUFACTURERS)
  );
}

function isPrivate(aircraft: AircraftSymbolInput): boolean {
  const type = norm(aircraft.typeDescription);

  const code = aircraft.icaoTypeCode ?? "";

  const mfg = norm(aircraft.manufacturer);

  return (
    hasKeyword(type, PRIVATE_TYPE_KEYWORDS) ||
    matchesPrefix(code, PRIVATE_CODE_PREFIXES) ||
    matchesManufacturer(mfg, PRIVATE_MANUFACTURERS)
  );
}

export function resolveAircraftSymbolKind(aircraft: AircraftSymbolInput): AircraftSymbolKind {
  if (isMilitaryOperator(aircraft)) {
    if (hasTypeMetadata(aircraft) && isHelicopter(aircraft)) return "helicopter";

    return "military";
  }

  if (!hasTypeMetadata(aircraft)) return "default";

  if (isHelicopter(aircraft)) return "helicopter";

  if (isMilitaryFighter(aircraft)) return "military";

  if (isCommercial(aircraft)) return "commercial";

  if (isPrivate(aircraft)) return "private";

  return "default";
}

export type AircraftListCategory = "Commercial" | "Private" | "Military" | "Other";

export const AIRCRAFT_LIST_CATEGORY_ORDER: readonly AircraftListCategory[] = [
  "Commercial",

  "Private",

  "Military",

  "Other",
] as const;

/** List grouping: helicopters and unclassified targets roll into Other. */

export function resolveAircraftListCategory(aircraft: AircraftSymbolInput): AircraftListCategory {
  if (isMilitaryOperator(aircraft)) return "Military";

  switch (resolveAircraftSymbolKind(aircraft)) {
    case "commercial":
      return "Commercial";

    case "private":
      return "Private";

    case "military":
      return "Military";

    default:
      return "Other";
  }
}

export function getAircraftTagOffsetYForCategory(
  category: AircraftListCategory,
  aircraft?: AircraftSymbolInput,
): number {
  if (category === "Other") {
    if (aircraft && isHelicopter(aircraft)) return HELICOPTER_ICON.tagOffsetY;
    return OTHER_ICON.tagOffsetY;
  }
  return iconForCategory(category).tagOffsetY;
}

const PPI_CENTER = 50;

const PPI_RING_RADIUS = 48;

const TAG_OUTSIDE_RING_MARGIN = 2.6;

const TAG_EDGE_THRESHOLD = PPI_RING_RADIUS * 0.72;

/** Place tag above symbol inboard; push radially past outer ring when near disc edge. */

export function computeAircraftTagPlacement(
  pos: { x: number; y: number },

  baseOffsetY: number,
): { x: number; y: number } {
  const dx = pos.x - PPI_CENTER;

  const dy = pos.y - PPI_CENTER;

  const dist = Math.hypot(dx, dy);

  if (dist < TAG_EDGE_THRESHOLD) return { x: 0, y: baseOffsetY };

  if (dist < 0.5) return { x: 0, y: baseOffsetY };

  const ux = dx / dist;

  const uy = dy / dist;

  const tagDist = PPI_RING_RADIUS + TAG_OUTSIDE_RING_MARGIN;

  return {
    x: PPI_CENTER + ux * tagDist - pos.x,

    y: PPI_CENTER + uy * tagDist - pos.y,
  };
}

/** Fallback width before post-render fit (see fitAircraftTagWidths). */
export function estimateAircraftTagWidth(label: string): number {
  return Math.min(56, Math.max(10, label.length * 0.52 + 1.2));
}

export const AIRCRAFT_TAG_PAD_X = 0.45;

/** Resize tag backgrounds to match rendered text (PPI viewBox units). */
export function fitAircraftTagWidths(container: ParentNode): void {
  container.querySelectorAll<SVGGElement>(".aircraft-tag-group").forEach((group) => {
    const text = group.querySelector<SVGTextElement>(".aircraft-tag");
    const rect = group.querySelector<SVGRectElement>(".aircraft-tag-bg");
    if (!text || !rect) return;
    try {
      const bbox = text.getBBox();
      if (!Number.isFinite(bbox.width) || bbox.width <= 0) return;
      const width = bbox.width + AIRCRAFT_TAG_PAD_X * 2;
      rect.setAttribute("width", width.toFixed(2));
      rect.setAttribute("x", (-width / 2).toFixed(2));
    } catch {
      // getBBox fails if the element is not laid out yet
    }
  });
}

export function renderAircraftTag(label: string, offset: { x: number; y: number }): string {
  const width = estimateAircraftTagWidth(label);
  const tagHeight = TAG_BG_HALF_HEIGHT * 2;
  const rectX = (-width / 2).toFixed(2);
  const rectY = (-TAG_BG_HALF_HEIGHT).toFixed(2);

  return `<g class="aircraft-tag-group" transform="translate(${offset.x.toFixed(2)} ${offset.y.toFixed(2)})">

      <rect class="aircraft-tag-bg" x="${rectX}" y="${rectY}" width="${width.toFixed(2)}" height="${tagHeight.toFixed(2)}" rx="0.15" />

      <text class="aircraft-tag" y="0.48" text-anchor="middle">${label}</text>

    </g>`;
}

/** PPI / list icon from list category (spritesheet art). */

export function renderAircraftSymbolForCategory(
  category: AircraftListCategory,
  track: number,
  aircraft?: AircraftSymbolInput,
): string {
  if (category === "Other") {
    if (aircraft && isHelicopter(aircraft)) return renderSvgIcon(HELICOPTER_ICON, track);
    return renderSvgIcon(OTHER_ICON, track);
  }
  return renderSvgIcon(iconForCategory(category), track);
}

/** Exported for tests / docs — nominal symbol height in viewBox units */

export const AIRCRAFT_SYMBOL_TARGET_HEIGHT = TARGET_HEIGHT;
