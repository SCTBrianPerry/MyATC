/**
 * Split spritesheet into per-icon SVGs with tight viewBoxes around each column's main silhouette.
 * Run: node scripts/split-aircraft-sprites.mjs
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const masterPath = join(root, "Docs/Reference/aircraft spritesheet.svg");
const outDir = join(root, "src/assets/aircraft");

const COLS = 5;
const COL_SVG_W = 1684 / COLS;
const SCALE = 0.1;
const TY = 934;

const names = ["commercial", "military", "private", "helicopter", "other"];

const BACKGROUND_PATH_RE = /M0 4670 l0 -4670 8420 0 8420 0 0\s*4670 0 4670 -8420 0 -8420 0 0\s*-4670z\s*/i;

function potraceToSvg(x, y) {
  return { x: x * SCALE, y: TY - y * SCALE };
}

function splitSubpaths(d) {
  const trimmed = d.replace(BACKGROUND_PATH_RE, "").trim();
  const chunks = trimmed.split(/z\s+m/gi);
  return chunks
    .map((chunk, i) => {
      let part = chunk.trim();
      if (!part) return "";
      if (i > 0) part = `m${part}`;
      if (!/\bz\s*$/i.test(part)) part = `${part} z`;
      return part;
    })
    .filter(Boolean);
}

function subpathBBoxSvg(d) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;

  const tokens = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  let i = 0;
  while (i < tokens.length) {
    const cmd = tokens[i++];
    if (cmd === "Z" || cmd === "z") {
      cx = startX;
      cy = startY;
      continue;
    }
    const nums = [];
    while (i < tokens.length && !/^[MmLlHhVvCcSsQqTtAaZz]$/.test(tokens[i])) {
      nums.push(Number(tokens[i++]));
    }
    const rel = cmd === cmd.toLowerCase();
    const op = cmd.toUpperCase();

    const apply = (x, y) => {
      const ax = rel ? cx + x : x;
      const ay = rel ? cy + y : y;
      const s = potraceToSvg(ax, ay);
      minX = Math.min(minX, s.x);
      minY = Math.min(minY, s.y);
      maxX = Math.max(maxX, s.x);
      maxY = Math.max(maxY, s.y);
      cx = ax;
      cy = ay;
    };

    if (op === "M" && nums.length >= 2) {
      for (let j = 0; j < nums.length; j += 2) {
        apply(nums[j], nums[j + 1]);
        if (j === 0) {
          startX = cx;
          startY = cy;
        }
      }
    } else if (op === "L" && nums.length >= 2) {
      for (let j = 0; j < nums.length; j += 2) apply(nums[j], nums[j + 1]);
    } else if (op === "C" && nums.length >= 6) {
      for (let j = 0; j < nums.length; j += 6) apply(nums[j + 4], nums[j + 5]);
    } else if (nums.length >= 2) {
      for (let j = 0; j < nums.length; j += 2) {
        if (j + 1 < nums.length) apply(nums[j], nums[j + 1]);
      }
    }
  }

  if (!Number.isFinite(minX)) return null;
  const width = maxX - minX;
  const height = maxY - minY;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width,
    height,
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
    area: width * height,
  };
}

function columnForBBox(bbox) {
  const col = Math.floor(bbox.cx / COL_SVG_W);
  return Math.max(0, Math.min(COLS - 1, col));
}

const master = readFileSync(masterPath, "utf8");
const pathMatch = master.match(/<path d="([\s\S]*?)"/i);
if (!pathMatch) throw new Error("No path in spritesheet");

const subpaths = splitSubpaths(pathMatch[1]);
const byColumn = Array.from({ length: COLS }, () => []);

for (const sub of subpaths) {
  const bbox = subpathBBoxSvg(sub);
  if (!bbox) continue;
  if (bbox.area < 4000 || bbox.area > 120_000) continue;
  if (bbox.width > COL_SVG_W * 1.1 || bbox.height > 520) continue;
  byColumn[columnForBBox(bbox)].push({ sub, bbox });
}

mkdirSync(outDir, { recursive: true });

for (let col = 0; col < COLS; col++) {
  const items = byColumn[col];
  if (items.length === 0) {
    console.warn(`warn: column ${col} (${names[col]}) has no subpaths`);
    continue;
  }

  const main = items.reduce((a, b) => (a.bbox.area > b.bbox.area ? a : b));
  const pad = 12;
  const vbX = main.bbox.minX - pad;
  const vbY = main.bbox.minY - pad;
  const vbW = main.bbox.width + pad * 2;
  const vbH = main.bbox.height + pad * 2;

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX.toFixed(2)} ${vbY.toFixed(2)} ${vbW.toFixed(2)} ${vbH.toFixed(2)}">
<g transform="translate(0,934) scale(0.1,-0.1)">
<path fill="currentColor" stroke="none" d="${main.sub}"/>
</g>
</svg>
`;
  writeFileSync(join(outDir, `${names[col]}.svg`), svg, "utf8");
  console.log(`wrote ${names[col]}.svg (${Math.round(vbW)}×${Math.round(vbH)})`);
}
