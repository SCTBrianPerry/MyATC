/**
 * Trace private aircraft PNG → SVG with currentColor (no rotation; preserves source orientation).
 * Usage: node scripts/trace-private-icon.mjs [input.png] [output.svg]
 */
import { readFileSync, writeFileSync } from "node:fs";
import potrace from "potrace";

const inputPath =
  process.argv[2] ??
  "C:/Users/brian/.cursor/projects/c-Cursor-Projects-MyATC/assets/c__Users_brian_AppData_Roaming_Cursor_User_workspaceStorage_49634bafb345bbd3973f4d9d4aae6eb3_images_5525df7e-e83f-475f-a38e-38567361b7ca-2e5d2004-d3b7-436e-9a18-b677a7c7b41a.png";
const outputPath = process.argv[3] ?? "src/assets/aircraft/private.svg";

const buffer = readFileSync(inputPath);

const svg = await new Promise((resolve, reject) => {
  potrace.trace(
    buffer,
    {
      turdSize: 12,
      optTolerance: 0.4,
      turnPolicy: potrace.Potrace.TURNPOLICY_MINORITY,
      color: "#000000",
      background: "transparent",
    },
    (err, result) => (err ? reject(err) : resolve(result)),
  );
});

const pathMatches = [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/gi)];
if (pathMatches.length === 0) throw new Error("No paths traced from PNG");

function pathBounds(d) {
  const nums = d.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
  if (nums.length < 4) return null;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (let i = 0; i + 1 < nums.length; i += 2) {
    minX = Math.min(minX, nums[i]);
    maxX = Math.max(maxX, nums[i]);
    minY = Math.min(minY, nums[i + 1]);
    maxY = Math.max(maxY, nums[i + 1]);
  }
  return { minX, minY, maxX, maxY, area: (maxX - minX) * (maxY - minY) };
}

function splitSubpaths(d) {
  return d
    .split(/(?=M\s)/i)
    .map((part) => part.trim())
    .filter((part) => part.startsWith("M"));
}

const vb = svg.match(/viewBox="([^"]+)"/i)?.[1] ?? "0 0 100 100";
const [, , vbW, vbH] = vb.split(/\s+/).map(Number);
const canvasArea = vbW * vbH;

const subpaths = pathMatches.flatMap((m) => splitSubpaths(m[1]));
const candidates = subpaths
  .filter((d) => {
    const b = pathBounds(d);
    if (!b) return false;
    return b.area > canvasArea * 0.01 && b.area < canvasArea * 0.9 && (d.match(/C/gi)?.length ?? 0) > 4;
  })
  .sort((a, b) => (pathBounds(b)?.area ?? 0) - (pathBounds(a)?.area ?? 0));

const mainPath = candidates[0] ?? subpaths.sort((a, b) => (pathBounds(b)?.area ?? 0) - (pathBounds(a)?.area ?? 0))[0];
if (!mainPath) throw new Error("Could not isolate aircraft silhouette path");

const b = pathBounds(mainPath);
if (!b) throw new Error("Could not compute path bounds");

const pad = 4;
const viewBox = `${(b.minX - pad).toFixed(2)} ${(b.minY - pad).toFixed(2)} ${(b.maxX - b.minX + pad * 2).toFixed(2)} ${(b.maxY - b.minY + pad * 2).toFixed(2)}`;

const out = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">
<path fill="currentColor" stroke="none" d="${mainPath}"/>
</svg>
`;

writeFileSync(outputPath, out, "utf8");
console.log(`wrote ${outputPath}`);
