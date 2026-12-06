#!/usr/bin/env node
/**
 * sketch2forma.mjs — Zero-dependency 2D line-art / sketch to Forma-Pipe converter.
 * Converts PNG / JPG / BMP / SVG 2D line-art or silhouettes into clean, watertight
 * `extrude2d(..., holes=[...])` or `revolve([...])` Forma-Pipe scripts.
 *
 * Cross-platform: PNG & SVG are decoded purely in Node.js; JPG/BMP use built-in OS tools
 * (Windows System.Drawing, macOS sips, or Linux ImageMagick when installed).
 * License: GPL-3.0-or-later.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";

class UsageError extends Error {}

function printHelp() {
  process.stdout.write(
    `sketch2forma — Convert 2D line-art / sketch (PNG, JPG, BMP, SVG) to Forma-Pipe (.forma)\n\n` +
      `USAGE:\n` +
      `  node sketch2forma.mjs <input.(png|jpg|jpeg|bmp|svg)> [options]\n\n` +
      `OPTIONS:\n` +
      `  --out, -o FILE          Write generated .forma script to FILE (default: stdout)\n` +
      `  --name IDENT            Forma part variable name (default: sketch_part)\n` +
      `  --width MM              Target outer width in mm (default: 80)\n` +
      `  --height MM             Target outer height in mm (preserves aspect ratio)\n` +
      `  --thickness, -t MM      Extrusion thickness in mm (default: 6)\n` +
      `  --revolve               Generate lathe revolve([(r,z),...]) from right-half profile\n` +
      `  --mode MODE             auto | lineart | silhouette (default: auto)\n` +
      `  --threshold N           Grayscale ink threshold 0..255 (default: auto Otsu)\n` +
      `  --invert                Invert brightness (for white lines on black background)\n` +
      `  --close PX              Closing radius in pixels to seal small hand-drawn gaps (default: 2)\n` +
      `  --simplify MM           Douglas-Peucker simplification tolerance in mm (default: 0.35)\n` +
      `  --min-area PCT          Ignore tiny noise loops below PCT% of largest area (default: 0.5)\n` +
      `  --bevel MM              Optional top/bottom rim chamfer in mm (default: 0)\n` +
      `  --max-dim PX            Downsample raster max side to PX before tracing (default: 1024)\n`
  );
}

function parseArgs(argv) {
  const opts = {
    input: null,
    out: null,
    name: "sketch_part",
    width: null,
    height: null,
    thickness: 6,
    revolve: false,
    mode: "auto",
    threshold: null,
    invert: false,
    close: null,
    simplify: 0.35,
    minAreaPct: 0.5,
    bevel: 0,
    maxDim: 1024,
  };

  function needVal(i, flag) {
    if (i + 1 >= argv.length) throw new UsageError(`${flag} requires a value`);
    return argv[i + 1];
  }
  function needNum(i, flag, min = -Infinity, max = Infinity) {
    const raw = needVal(i, flag);
    const v = Number(raw);
    if (!Number.isFinite(v) || v < min || v > max) {
      throw new UsageError(`invalid value '${raw}' for ${flag}`);
    }
    return v;
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      printHelp();
      return null;
    } else if (a === "--out" || a === "-o") {
      opts.out = needVal(i++, a);
    } else if (a === "--name") {
      opts.name = needVal(i++, a);
      if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(opts.name)) {
        throw new UsageError(`invalid --name '${opts.name}' (must start with a letter, no leading '_')`);
      }
    } else if (a === "--width") {
      opts.width = needNum(i++, a, 0.1);
    } else if (a === "--height") {
      opts.height = needNum(i++, a, 0.1);
    } else if (a === "--thickness" || a === "-t") {
      opts.thickness = needNum(i++, a, 0.1);
    } else if (a === "--revolve") {
      opts.revolve = true;
    } else if (a === "--mode") {
      opts.mode = needVal(i++, a).toLowerCase();
      if (!["auto", "lineart", "silhouette"].includes(opts.mode)) {
        throw new UsageError(`invalid --mode '${opts.mode}' (use auto|lineart|silhouette)`);
      }
    } else if (a === "--threshold") {
      opts.threshold = needNum(i++, a, 1, 254);
    } else if (a === "--invert") {
      opts.invert = true;
    } else if (a === "--close") {
      opts.close = Math.round(needNum(i++, a, 0, 20));
    } else if (a === "--simplify") {
      opts.simplify = needNum(i++, a, 0, 20);
    } else if (a === "--min-area") {
      opts.minAreaPct = needNum(i++, a, 0, 50);
    } else if (a === "--bevel") {
      opts.bevel = needNum(i++, a, 0, 50);
    } else if (a === "--max-dim") {
      opts.maxDim = Math.round(needNum(i++, a, 32, 4096));
    } else if (a.startsWith("-")) {
      throw new UsageError(`unknown flag '${a}'`);
    } else if (!opts.input) {
      opts.input = a;
    } else {
      throw new UsageError(`unexpected extra argument '${a}'`);
    }
  }

  if (!opts.input) throw new UsageError("missing input image or SVG file path");
  if (!existsSync(opts.input)) throw new Error(`input file not found: ${opts.input}`);
  if (opts.width == null && opts.height == null) {
    if (opts.revolve) opts.height = 100;
    else opts.width = 80;
  }
  return opts;
}

// ============================================================================
// Pure Node.js PNG Decoder (supports 8-bit Gray/RGB/RGBA/Gray+Alpha/Indexed)
// + Windows System.Drawing fallback for JPG/BMP/GIF/16-bit/interlaced images
// ============================================================================

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function tryDecodePngToGray(buf) {
  if (buf.length < 33) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length) break;

    if (type === "IHDR") {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === "PLTE") {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!width || !height || interlace !== 0 || bitDepth !== 8) return null;
  const channelsMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsMap[colorType];
  if (!bpp) return null;

  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const f = raw[rowIn + x];
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const b = y > 0 ? recon[prevOut + x] : 0;
      const c = x >= bpp && y > 0 ? recon[prevOut + x - bpp] : 0;
      let val = f;
      if (filter === 1) val = (f + a) & 0xff;
      else if (filter === 2) val = (f + b) & 0xff;
      else if (filter === 3) val = (f + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (f + paethPredictor(a, b, c)) & 0xff;
      recon[rowOut + x] = val;
    }
  }

  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const i = y * stride + x * bpp;
      let lum = 255;
      let alpha = 255;
      if (colorType === 0) {
        lum = recon[i];
      } else if (colorType === 2) {
        lum = 0.299 * recon[i] + 0.587 * recon[i + 1] + 0.114 * recon[i + 2];
      } else if (colorType === 3 && palette) {
        const idx = recon[i];
        const pi = idx * 3;
        lum = 0.299 * palette[pi] + 0.587 * palette[pi + 1] + 0.114 * palette[pi + 2];
        if (trns && idx < trns.length) alpha = trns[idx];
      } else if (colorType === 4) {
        lum = recon[i];
        alpha = recon[i + 1];
      } else if (colorType === 6) {
        lum = 0.299 * recon[i] + 0.587 * recon[i + 1] + 0.114 * recon[i + 2];
        alpha = recon[i + 3];
      }
      // Composite transparent background onto white paper
      const aNorm = alpha / 255;
      gray[p] = Math.round(lum * aNorm + 255 * (1 - aNorm));
    }
  }
  return { width, height, gray };
}

async function convertViaOsRasterTool(inputPath, maxDim) {
  const tmpPng = join(tmpdir(), `sketch2forma_${process.pid}_${Date.now()}.png`);
  try {
    if (process.platform === "win32") {
      const psScript = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($env:S2F_IN)
$maxDim = [int]$env:S2F_MAX
$scale = 1.0
if ([Math]::Max($src.Width, $src.Height) -gt $maxDim) {
  $scale = $maxDim / [double][Math]::Max($src.Width, $src.Height)
}
$w = [Math]::Max(1, [int][Math]::Round($src.Width * $scale))
$h = [Math]::Max(1, [int][Math]::Round($src.Height * $scale))
$bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.DrawImage($src, 0, 0, $w, $h)
$g.Dispose()
$src.Dispose()
$bmp.Save($env:S2F_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`;
      execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        env: { ...process.env, S2F_IN: resolve(inputPath), S2F_OUT: tmpPng, S2F_MAX: String(maxDim) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else if (process.platform === "darwin") {
      execFileSync("sips", ["-s", "format", "png", "-Z", String(maxDim), resolve(inputPath), "--out", tmpPng], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      let converted = false;
      for (const bin of ["magick", "convert"]) {
        try {
          execFileSync(
            bin,
            [resolve(inputPath), "-background", "white", "-alpha", "remove", "-resize", `${maxDim}x${maxDim}>`, tmpPng],
            { stdio: ["ignore", "pipe", "pipe"] }
          );
          converted = true;
          break;
        } catch {
          // Try next tool
        }
      }
      if (!converted) {
        throw new Error(
          `cannot decode '${extname(inputPath)}' on Linux without ImageMagick; convert the sketch to 8-bit .png or .svg first`
        );
      }
    }
    const pngBuf = await readFile(tmpPng);
    const decoded = tryDecodePngToGray(pngBuf);
    if (!decoded) throw new Error("failed to decode intermediate PNG from OS raster converter");
    return downsampleGray(decoded, maxDim);
  } finally {
    await unlink(tmpPng).catch(() => {});
  }
}

function downsampleGray(img, maxDim) {
  const { width, height, gray } = img;
  if (Math.max(width, height) <= maxDim) return img;
  const scale = maxDim / Math.max(width, height);
  const nw = Math.max(1, Math.round(width * scale));
  const nh = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor((y * height) / nh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / nh));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor((x * width) / nw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / nw));
      let sum = 0;
      let cnt = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          sum += gray[yy * width + xx];
          cnt++;
        }
      }
      out[y * nw + x] = Math.round(sum / cnt);
    }
  }
  return { width: nw, height: nh, gray: out };
}

async function loadRasterGrayscale(inputPath, maxDim) {
  const ext = extname(inputPath).toLowerCase();
  if (ext === ".png") {
    const buf = await readFile(inputPath);
    const decoded = tryDecodePngToGray(buf);
    if (decoded) return downsampleGray(decoded, maxDim);
  }
  return convertViaOsRasterTool(inputPath, maxDim);
}

// ============================================================================
// Raster Line-Art & Silhouette Morphology + Nesting-Depth Topology Extraction
// ============================================================================

function computeOtsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestT = 180;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      bestT = t;
    }
  }
  return Math.max(60, Math.min(215, bestT));
}

function dilateMask(src, w, h, radius) {
  if (radius <= 0) return src.slice();
  // Separable square-ish dilation using Chebyshev/Manhattan circular offsets
  const offsets = [];
  const r2 = radius * radius + 0.25;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy <= r2) offsets.push([dx, dy]);
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!src[y * w + x]) continue;
      for (const [dx, dy] of offsets) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
          out[ny * w + nx] = 1;
        }
      }
    }
  }
  return out;
}

function erodeMask(src, w, h, radius) {
  if (radius <= 0) return src.slice();
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < src.length; i++) inv[i] = src[i] ? 0 : 1;
  const dilInv = dilateMask(inv, w, h, radius);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < src.length; i++) out[i] = dilInv[i] ? 0 : 1;
  return out;
}

function closeMask(src, w, h, radius) {
  if (radius <= 0) return src.slice();
  return erodeMask(dilateMask(src, w, h, radius), w, h, radius);
}

function labelZeroComponents(mask, w, h) {
  // Label 4-connected components where mask[i] === 0; component 0 contains border pixel (0,0)
  const labels = new Int32Array(w * h).fill(-1);
  const sizes = [];
  const queue = new Int32Array(w * h);
  let compId = 0;

  for (let start = 0; start < w * h; start++) {
    if (mask[start] !== 0 || labels[start] !== -1) continue;
    let head = 0;
    let tail = 0;
    labels[start] = compId;
    queue[tail++] = start;
    while (head < tail) {
      const idx = queue[head++];
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0 && mask[idx - 1] === 0 && labels[idx - 1] === -1) {
        labels[idx - 1] = compId;
        queue[tail++] = idx - 1;
      }
      if (x + 1 < w && mask[idx + 1] === 0 && labels[idx + 1] === -1) {
        labels[idx + 1] = compId;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && mask[idx - w] === 0 && labels[idx - w] === -1) {
        labels[idx - w] = compId;
        queue[tail++] = idx - w;
      }
      if (y + 1 < h && mask[idx + w] === 0 && labels[idx + w] === -1) {
        labels[idx + w] = compId;
        queue[tail++] = idx + w;
      }
    }
    sizes.push(tail);
    compId++;
  }
  return { labels, sizes, count: compId };
}

function buildLineartSolidMask(rawInk, w, h, closeRadius) {
  let ink = closeMask(rawInk, w, h, closeRadius);
  let comps = labelZeroComponents(ink, w, h);

  // Auto-heal slightly wider hand-drawn gaps if no closed interior region was found
  if (comps.count <= 1 && closeRadius < 6) {
    for (let r = Math.max(closeRadius + 2, 4); r <= 6; r += 2) {
      const healed = closeMask(rawInk, w, h, r);
      const tryComps = labelZeroComponents(healed, w, h);
      if (tryComps.count > 1) {
        ink = healed;
        comps = tryComps;
        closeRadius = r;
        break;
      }
    }
  }

  // Absorb tiny white speckles (<= 8 px) inside ink strokes so they don't disturb nesting depth
  let absorbed = false;
  for (let i = 0; i < w * h; i++) {
    const cid = comps.labels[i];
    if (cid > 0 && comps.sizes[cid] <= 8) {
      ink[i] = 1;
      absorbed = true;
    }
  }
  if (absorbed) comps = labelZeroComponents(ink, w, h);

  if (comps.count <= 1) {
    // Open line-art with no enclosed region — fall back to ink mask directly
    return { solidMask: ink, usedMode: "open-stroke-fallback", closeUsed: closeRadius, enclosedRegions: 0 };
  }

  // Multi-source BFS through INK pixels from all white components to get exact medial-axis ownership & adjacency
  const owner = comps.labels.slice();
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  // Seed BFS with white pixels adjacent to ink
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (owner[idx] < 0) continue;
      if (
        (x > 0 && owner[idx - 1] < 0) ||
        (x + 1 < w && owner[idx + 1] < 0) ||
        (y > 0 && owner[idx - w] < 0) ||
        (y + 1 < h && owner[idx + w] < 0)
      ) {
        queue[tail++] = idx;
      }
    }
  }

  const adj = Array.from({ length: comps.count }, () => new Set());
  while (head < tail) {
    const idx = queue[head++];
    const own = owner[idx];
    const x = idx % w;
    const y = (idx - x) / w;
    const neighbors = [];
    if (x > 0) neighbors.push(idx - 1);
    if (x + 1 < w) neighbors.push(idx + 1);
    if (y > 0) neighbors.push(idx - w);
    if (y + 1 < h) neighbors.push(idx + w);
    for (const n of neighbors) {
      if (owner[n] === -1) {
        owner[n] = own;
        queue[tail++] = n;
      } else if (owner[n] !== own) {
        adj[own].add(owner[n]);
        adj[owner[n]].add(own);
      }
    }
  }

  // BFS nesting depth starting from exterior component 0
  const depth = new Int32Array(comps.count).fill(-1);
  depth[0] = 0;
  const dQueue = [0];
  for (let qi = 0; qi < dQueue.length; qi++) {
    const u = dQueue[qi];
    for (const v of adj[u]) {
      if (depth[v] === -1) {
        depth[v] = depth[u] + 1;
        dQueue.push(v);
      }
    }
  }

  // Medial-axis solid mask: odd nesting depth => SOLID (1), even => EMPTY/HOLE (0)
  const solidMask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const o = owner[i];
    if (o >= 0 && depth[o] > 0 && (depth[o] & 1) === 1) {
      solidMask[i] = 1;
    }
  }

  return {
    solidMask,
    usedMode: "lineart",
    closeUsed: closeRadius,
    enclosedRegions: comps.count - 1,
  };
}

function traceBinaryMaskLoops(solidMask, w, h) {
  // Emit directed boundary edges on the dual corner grid (0..w, 0..h) in CAD Y-up coords (x, H - y).
  // Outer loops are CCW (signed area > 0); inner holes are CW (signed area < 0).
  const key = (x, y) => `${x},${y}`;
  const edgesFrom = new Map();

  function addEdge(x0, y0, x1, y1) {
    const k = key(x0, y0);
    let list = edgesFrom.get(k);
    if (!list) {
      list = [];
      edgesFrom.set(k, list);
    }
    list.push({ x0, y0, x1, y1, used: false });
  }

  for (let py = 0; py < h; py++) {
    const ycTop = h - py;
    const ycBot = h - py - 1;
    for (let px = 0; px < w; px++) {
      if (!solidMask[py * w + px]) continue;
      if (py === 0 || !solidMask[(py - 1) * w + px]) addEdge(px + 1, ycTop, px, ycTop);
      if (px === 0 || !solidMask[py * w + (px - 1)]) addEdge(px, ycTop, px, ycBot);
      if (py + 1 === h || !solidMask[(py + 1) * w + px]) addEdge(px, ycBot, px + 1, ycBot);
      if (px + 1 === w || !solidMask[py * w + (px + 1)]) addEdge(px + 1, ycBot, px + 1, ycTop);
    }
  }

  const loops = [];
  for (const list of edgesFrom.values()) {
    for (const startEdge of list) {
      if (startEdge.used) continue;
      const pts = [];
      let cur = startEdge;
      while (cur && !cur.used) {
        cur.used = true;
        pts.push([cur.x0, cur.y0]);
        const nextList = edgesFrom.get(key(cur.x1, cur.y1));
        if (!nextList) break;
        const avail = nextList.filter((e) => !e.used);
        if (avail.length === 0) break;
        if (avail.length === 1) {
          cur = avail[0];
        } else {
          // Saddle vertex (diagonal checkerboard): pick right-most turn so solid stays non-crossing
          const dx = cur.x1 - cur.x0;
          const dy = cur.y1 - cur.y0;
          let chosen = avail[0];
          let bestScore = -Infinity;
          for (const cand of avail) {
            const cdx = cand.x1 - cand.x0;
            const cdy = cand.y1 - cand.y0;
            // Cross product < 0 means right turn in Y-up; prefer right turn then straight then left
            const cross = dx * cdy - dy * cdx;
            const dot = dx * cdx + dy * cdy;
            const score = cross < 0 ? 3 : dot > 0 ? 2 : 1;
            if (score > bestScore) {
              bestScore = score;
              chosen = cand;
            }
          }
          cur = chosen;
        }
      }
      if (pts.length >= 4) loops.push(pts);
    }
  }
  return loops;
}

// ============================================================================
// Geometry Processing: Collinear Collapse, Corner-Preserving Smooth, RDP, Nesting
// ============================================================================

function signedArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % pts.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
}

function collapseCollinear(pts) {
  if (pts.length <= 3) return pts;
  const out = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const cross = (curr[0] - prev[0]) * (next[1] - curr[1]) - (curr[1] - prev[1]) * (next[0] - curr[0]);
    if (Math.abs(cross) > 1e-9) out.push(curr);
  }
  return out;
}

function smoothPixelStairs(pts, passes = 2) {
  // Smooth short pixel-staircase segments while keeping long straight runs sharp
  let cur = pts;
  for (let pass = 0; pass < passes; pass++) {
    const n = cur.length;
    if (n < 5) break;
    const next = new Array(n);
    for (let i = 0; i < n; i++) {
      const p0 = cur[(i - 1 + n) % n];
      const p1 = cur[i];
      const p2 = cur[(i + 1) % n];
      const d1 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      const d2 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
      if (d1 <= 2.5 && d2 <= 2.5) {
        next[i] = [0.25 * p0[0] + 0.5 * p1[0] + 0.25 * p2[0], 0.25 * p0[1] + 0.5 * p1[1] + 0.25 * p2[1]];
      } else {
        next[i] = p1;
      }
    }
    cur = next;
  }
  return cur;
}

function distPointToSeg(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function rdpOpen(pts, eps) {
  if (pts.length <= 2 || eps <= 0) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [s, e] = stack.pop();
    let maxD = -1;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = distPointToSeg(pts[i], pts[s], pts[e]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > eps && idx > s) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

function rdpClosed(pts, eps) {
  if (pts.length <= 4 || eps <= 0) return pts.slice();
  // Split at the two farthest antipodal-ish vertices to preserve sharp corners cleanly
  let idxA = 0;
  let maxDist = -1;
  const p0 = pts[0];
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - p0[0], pts[i][1] - p0[1]);
    if (d > maxDist) {
      maxDist = d;
      idxA = i;
    }
  }
  let idxB = 0;
  maxDist = -1;
  const pA = pts[idxA];
  for (let i = 0; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pA[0], pts[i][1] - pA[1]);
    if (d > maxDist) {
      maxDist = d;
      idxB = i;
    }
  }
  const a = Math.min(idxA, idxB);
  const b = Math.max(idxA, idxB);
  if (a === b) return pts.slice();
  const chain1 = pts.slice(a, b + 1);
  const chain2 = [...pts.slice(b), ...pts.slice(0, a + 1)];
  const s1 = rdpOpen(chain1, eps);
  const s2 = rdpOpen(chain2, eps);
  const merged = [...s1.slice(0, -1), ...s2.slice(0, -1)];
  return merged.length >= 3 ? merged : pts.slice(0, 3);
}

function pruneShortEdges(pts, minLen) {
  if (pts.length <= 4 || minLen <= 0) return pts;
  let cur = pts.slice();
  let changed = true;
  while (changed && cur.length > 4) {
    changed = false;
    for (let i = 0; i < cur.length; i++) {
      const a = cur[i];
      const b = cur[(i + 1) % cur.length];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < minLen) {
        // Merge the short edge into its midpoint so sharp corners aren't arbitrarily skewed
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const next = [];
        for (let k = 0; k < cur.length; k++) {
          if (k === i) next.push(mid);
          else if (k === (i + 1) % cur.length) continue;
          else next.push(cur[k]);
        }
        cur = next;
        changed = true;
        break;
      }
    }
  }
  return cur;
}

function pointInPoly(pt, poly) {
  const [px, py] = pt;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function computeBBox(loops) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const loop of loops) {
    for (const [x, y] of loop) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
}

// ============================================================================
// Pure Node.js SVG Vector Loop Parser
// ============================================================================

function sampleCubic(p0, p1, p2, p3, steps = 10) {
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    out.push([
      mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0],
      mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return out;
}

function sampleQuad(p0, p1, p2, steps = 8) {
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    out.push([
      mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0],
      mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1],
    ]);
  }
  return out;
}

function parseSvgPath(d) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];
  const loops = [];
  let cur = [];
  let cx = 0, cy = 0, sx = 0, sy = 0;
  let lastCtrl = null;
  let cmd = "";
  let i = 0;

  const nextNum = () => Number(tokens[i++]);
  const hasNum = () => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);

  function finishLoop() {
    if (cur.length >= 3) {
      const first = cur[0];
      const last = cur[cur.length - 1];
      if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6) cur.pop();
      if (cur.length >= 3) loops.push(cur);
    }
    cur = [];
  }

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === "Z" || cmd === "z") {
        cx = sx;
        cy = sy;
        finishLoop();
        lastCtrl = null;
        continue;
      }
    }
    if (!hasNum()) break;
    if (cmd === "M" || cmd === "m") {
      finishLoop();
      const x = nextNum();
      const y = nextNum();
      cx = cmd === "m" ? cx + x : x;
      cy = cmd === "m" ? cy + y : y;
      sx = cx;
      sy = cy;
      cur.push([cx, cy]);
      cmd = cmd === "m" ? "l" : "L";
      lastCtrl = null;
    } else if (cmd === "L" || cmd === "l") {
      const x = nextNum();
      const y = nextNum();
      cx = cmd === "l" ? cx + x : x;
      cy = cmd === "l" ? cy + y : y;
      cur.push([cx, cy]);
      lastCtrl = null;
    } else if (cmd === "H" || cmd === "h") {
      const x = nextNum();
      cx = cmd === "h" ? cx + x : x;
      cur.push([cx, cy]);
      lastCtrl = null;
    } else if (cmd === "V" || cmd === "v") {
      const y = nextNum();
      cy = cmd === "v" ? cy + y : y;
      cur.push([cx, cy]);
      lastCtrl = null;
    } else if (cmd === "C" || cmd === "c") {
      const x1 = nextNum(), y1 = nextNum(), x2 = nextNum(), y2 = nextNum(), x = nextNum(), y = nextNum();
      const p1 = cmd === "c" ? [cx + x1, cy + y1] : [x1, y1];
      const p2 = cmd === "c" ? [cx + x2, cy + y2] : [x2, y2];
      const p3 = cmd === "c" ? [cx + x, cy + y] : [x, y];
      cur.push(...sampleCubic([cx, cy], p1, p2, p3));
      cx = p3[0];
      cy = p3[1];
      lastCtrl = p2;
    } else if (cmd === "S" || cmd === "s") {
      const x2 = nextNum(), y2 = nextNum(), x = nextNum(), y = nextNum();
      const p1 = lastCtrl ? [2 * cx - lastCtrl[0], 2 * cy - lastCtrl[1]] : [cx, cy];
      const p2 = cmd === "s" ? [cx + x2, cy + y2] : [x2, y2];
      const p3 = cmd === "s" ? [cx + x, cy + y] : [x, y];
      cur.push(...sampleCubic([cx, cy], p1, p2, p3));
      cx = p3[0];
      cy = p3[1];
      lastCtrl = p2;
    } else if (cmd === "Q" || cmd === "q") {
      const x1 = nextNum(), y1 = nextNum(), x = nextNum(), y = nextNum();
      const p1 = cmd === "q" ? [cx + x1, cy + y1] : [x1, y1];
      const p2 = cmd === "q" ? [cx + x, cy + y] : [x, y];
      cur.push(...sampleQuad([cx, cy], p1, p2));
      cx = p2[0];
      cy = p2[1];
      lastCtrl = p1;
    } else if (cmd === "T" || cmd === "t") {
      const x = nextNum(), y = nextNum();
      const p1 = lastCtrl ? [2 * cx - lastCtrl[0], 2 * cy - lastCtrl[1]] : [cx, cy];
      const p2 = cmd === "t" ? [cx + x, cy + y] : [x, y];
      cur.push(...sampleQuad([cx, cy], p1, p2));
      cx = p2[0];
      cy = p2[1];
      lastCtrl = p1;
    } else if (cmd === "A" || cmd === "a") {
      const rx = Math.abs(nextNum()), ry = Math.abs(nextNum());
      const rotDeg = nextNum(), largeArc = nextNum(), sweep = nextNum();
      const x = nextNum(), y = nextNum();
      const x2 = cmd === "a" ? cx + x : x;
      const y2 = cmd === "a" ? cy + y : y;
      // SVG arc endpoint -> center parameterization
      if (rx < 1e-6 || ry < 1e-6) {
        cur.push([x2, y2]);
      } else {
        const phi = (rotDeg * Math.PI) / 180;
        const cosP = Math.cos(phi), sinP = Math.sin(phi);
        const dx2 = (cx - x2) / 2, dy2 = (cy - y2) / 2;
        const x1p = cosP * dx2 + sinP * dy2;
        const y1p = -sinP * dx2 + cosP * dy2;
        let rx2 = rx * rx, ry2 = ry * ry;
        const lam = (x1p * x1p) / rx2 + (y1p * y1p) / ry2;
        let rxs = rx, rys = ry;
        if (lam > 1) {
          const s = Math.sqrt(lam);
          rxs *= s;
          rys *= s;
          rx2 = rxs * rxs;
          ry2 = rys * rys;
        }
        const num = Math.max(0, rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p);
        const den = rx2 * y1p * y1p + ry2 * x1p * x1p;
        const coef = (largeArc === sweep ? -1 : 1) * Math.sqrt(den > 1e-12 ? num / den : 0);
        const cxp = (coef * rxs * y1p) / rys;
        const cyp = (-coef * rys * x1p) / rxs;
        const acx = cosP * cxp - sinP * cyp + (cx + x2) / 2;
        const acy = sinP * cxp + cosP * cyp + (cy + y2) / 2;
        const ang = (ux, uy, vx, vy) => {
          const dot = ux * vx + uy * vy;
          const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
          const a = Math.acos(Math.max(-1, Math.min(1, dot / (len || 1))));
          return ux * vy - uy * vx < 0 ? -a : a;
        };
        const t1 = ang(1, 0, (x1p - cxp) / rxs, (y1p - cyp) / rys);
        let dt = ang((x1p - cxp) / rxs, (y1p - cyp) / rys, (-x1p - cxp) / rxs, (-y1p - cyp) / rys);
        if (!sweep && dt > 0) dt -= 2 * Math.PI;
        if (sweep && dt < 0) dt += 2 * Math.PI;
        const steps = Math.max(4, Math.ceil((Math.abs(dt) / (Math.PI / 2)) * 8));
        for (let s = 1; s <= steps; s++) {
          const theta = t1 + (dt * s) / steps;
          const px = rxs * Math.cos(theta);
          const py = rys * Math.sin(theta);
          cur.push([cosP * px - sinP * py + acx, sinP * px + cosP * py + acy]);
        }
      }
      cx = x2;
      cy = y2;
      lastCtrl = null;
    } else {
      break;
    }
  }
  finishLoop();
  return loops;
}

async function extractSvgLoops(svgPath) {
  const raw = (await readFile(svgPath, "utf-8")).replace(/^\uFEFF/, "");
  const loops = [];
  const getAttr = (tag, name) => {
    const m = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i").exec(tag);
    return m ? m[1] : null;
  };

  for (const m of raw.matchAll(/<path\b[^>]*>/gi)) {
    const d = getAttr(m[0], "d");
    if (d) loops.push(...parseSvgPath(d));
  }
  for (const m of raw.matchAll(/<(?:polygon|polyline)\b[^>]*>/gi)) {
    const ptsAttr = getAttr(m[0], "points");
    if (!ptsAttr) continue;
    const nums = ptsAttr.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g)?.map(Number) || [];
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
    if (pts.length >= 3) loops.push(pts);
  }
  for (const m of raw.matchAll(/<rect\b[^>]*>/gi)) {
    const x = Number(getAttr(m[0], "x") || 0);
    const y = Number(getAttr(m[0], "y") || 0);
    const w = Number(getAttr(m[0], "width") || 0);
    const h = Number(getAttr(m[0], "height") || 0);
    if (w > 0 && h > 0) loops.push([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]);
  }
  for (const m of raw.matchAll(/<circle\b[^>]*>/gi)) {
    const cx = Number(getAttr(m[0], "cx") || 0);
    const cy = Number(getAttr(m[0], "cy") || 0);
    const r = Number(getAttr(m[0], "r") || 0);
    if (r > 0) {
      const pts = [];
      for (let k = 0; k < 36; k++) {
        const a = (2 * Math.PI * k) / 36;
        pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
      loops.push(pts);
    }
  }
  for (const m of raw.matchAll(/<ellipse\b[^>]*>/gi)) {
    const cx = Number(getAttr(m[0], "cx") || 0);
    const cy = Number(getAttr(m[0], "cy") || 0);
    const rx = Number(getAttr(m[0], "rx") || 0);
    const ry = Number(getAttr(m[0], "ry") || 0);
    if (rx > 0 && ry > 0) {
      const pts = [];
      for (let k = 0; k < 36; k++) {
        const a = (2 * Math.PI * k) / 36;
        pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
      }
      loops.push(pts);
    }
  }

  // Flip SVG Y-down to CAD Y-up
  return loops.map((loop) => loop.map(([x, y]) => [x, -y]));
}

// ============================================================================
// Hierarchy Classification & Forma-Pipe Code Generation
// ============================================================================

function normalizeAndGroupLoops(rawLoops, opts, isRaster) {
  if (rawLoops.length === 0) {
    throw new Error("no closed contours extracted from input sketch");
  }

  // Filter degenerate tiny loops in pixel/SVG space first
  let loops = rawLoops
    .map((l) => (isRaster ? smoothPixelStairs(collapseCollinear(l), 2) : collapseCollinear(l)))
    .filter((l) => l.length >= 3 && Math.abs(signedArea(l)) > 1e-6);

  if (loops.length === 0) throw new Error("all extracted contours had zero area");

  const bbox = computeBBox(loops);
  if (bbox.w <= 1e-6 || bbox.h <= 1e-6) throw new Error("degenerate contour bounding box");

  const scale = opts.width != null ? opts.width / bbox.w : opts.height / bbox.h;
  const cx = (bbox.minX + bbox.maxX) / 2;
  const cy = (bbox.minY + bbox.maxY) / 2;

  // Scale to mm, center at (0,0), simplify with RDP, and prune micro-edges that can break bevel()
  const minEdgeLen = Math.max(opts.simplify * 2.0, opts.bevel > 0 ? opts.bevel * 3.0 : 0.6);
  loops = loops
    .map((l) => l.map(([x, y]) => [(x - cx) * scale, (y - cy) * scale]))
    .map((l) => rdpClosed(l, opts.simplify))
    .map((l) => pruneShortEdges(l, minEdgeLen))
    .map((l) => collapseCollinear(l))
    .filter((l) => l.length >= 3 && Math.abs(signedArea(l)) > 1e-3);

  const maxAbsArea = Math.max(...loops.map((l) => Math.abs(signedArea(l))));
  const minArea = maxAbsArea * (opts.minAreaPct / 100);
  loops = loops.filter((l) => Math.abs(signedArea(l)) >= minArea);

  // Sort largest area first and determine geometric nesting depth via point-in-polygon
  loops.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
  const parent = new Int32Array(loops.length).fill(-1);
  const depth = new Int32Array(loops.length).fill(0);

  for (let i = 0; i < loops.length; i++) {
    for (let j = i - 1; j >= 0; j--) {
      if (pointInPoly(loops[i][0], loops[j])) {
        parent[i] = j;
        depth[i] = depth[j] + 1;
        break;
      }
    }
  }

  // Even depth (0, 2, ...) = solid outer polygons (CCW); odd depth (1, 3, ...) = holes (CW) of their parent
  const shapes = [];
  const shapeIndexByLoop = new Map();
  for (let i = 0; i < loops.length; i++) {
    let poly = loops[i];
    const area = signedArea(poly);
    if ((depth[i] & 1) === 0) {
      if (area < 0) poly = poly.slice().reverse(); // enforce CCW outer
      shapeIndexByLoop.set(i, shapes.length);
      shapes.push({ outer: poly, holes: [] });
    } else {
      if (area > 0) poly = poly.slice().reverse(); // enforce CW hole
      const pIdx = shapeIndexByLoop.get(parent[i]);
      if (pIdx !== undefined) shapes[pIdx].holes.push(poly);
    }
  }

  const finalBBox = computeBBox(shapes.map((s) => s.outer));
  return { shapes, bbox: finalBBox };
}

function buildRevolveProfile(outerLoop, targetHeight, simplifyEps) {
  // Take right-half profile (x >= 0) from bottom z=0 to top z=targetHeight
  const bbox = computeBBox([outerLoop]);
  const scale = targetHeight / bbox.h;
  const cx = (bbox.minX + bbox.maxX) / 2;

  const pts = outerLoop.map(([x, y]) => [(x - cx) * scale, (y - bbox.minY) * scale]);
  // Find vertex with minimum Z and vertex with maximum Z, walk the right-side chain (+X)
  let iMin = 0, iMax = 0;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i][1] < pts[iMin][1]) iMin = i;
    if (pts[i][1] > pts[iMax][1]) iMax = i;
  }
  const walk = (step) => {
    const chain = [];
    let idx = iMin;
    while (true) {
      chain.push(pts[idx]);
      if (idx === iMax) break;
      idx = (idx + step + pts.length) % pts.length;
      if (chain.length > pts.length + 1) break;
    }
    return chain;
  };
  const c1 = walk(1);
  const c2 = walk(-1);
  const avgX = (c) => c.reduce((s, p) => s + p[0], 0) / Math.max(1, c.length);
  const chosen = avgX(c1) >= avgX(c2) ? c1 : c2;

  let profile = chosen.map(([x, z]) => [Math.max(0, x), z]);
  profile = rdpOpen(profile, simplifyEps);
  // Ensure bottom & top cleanly close toward r=0 if close to axis, and avoid duplicate consecutive points
  const cleaned = [];
  for (const p of profile) {
    if (cleaned.length === 0 || Math.hypot(p[0] - cleaned[cleaned.length - 1][0], p[1] - cleaned[cleaned.length - 1][1]) > 0.05) {
      cleaned.push(p);
    }
  }
  const maxR = Math.max(...cleaned.map((p) => p[0]));
  return { profile: cleaned, maxR, height: targetHeight };
}

function fmtPts(pts) {
  return "[" + pts.map(([x, y]) => `(${x.toFixed(2)}, ${y.toFixed(2)})`).join(", ") + "]";
}

function generateFormaCode(opts, result, meta) {
  const lines = [];
  lines.push(`units("mm")`);
  lines.push(
    `# Source: ${basename(opts.input)} | mode=${meta.usedMode} | shapes=${result.shapes.length} | total_holes=${result.shapes.reduce((s, sh) => s + sh.holes.length, 0)}`
  );

  if (opts.revolve) {
    const rev = buildRevolveProfile(result.shapes[0].outer, opts.height ?? result.bbox.h, opts.simplify);
    lines.push(`# Revolve envelope: max_diam=${(rev.maxR * 2).toFixed(2)} mm, height=${rev.height.toFixed(2)} mm`);
    lines.push(`_profile = ${fmtPts(rev.profile)}`);
    lines.push(`${opts.name} = revolve(_profile, segs=48)`);
    lines.push(`  | mat("sketch", color=(0.76, 0.78, 0.82), metallic=0.35, roughness=0.40)`);
    lines.push(`section(${opts.name}, ${(rev.height / 2).toFixed(2)})`);
    return { code: lines.join("\n") + "\n", summary: `revolve pts=${rev.profile.length} max_r=${rev.maxR.toFixed(2)}mm h=${rev.height.toFixed(2)}mm` };
  }

  lines.push(
    `# Envelope: ${result.bbox.w.toFixed(2)} x ${result.bbox.h.toFixed(2)} x ${opts.thickness.toFixed(2)} mm (centered at x=0, y=0; z=0..${opts.thickness})`
  );
  lines.push(`H = ${opts.thickness}`);
  lines.push("");

  const shapeVars = [];
  for (let si = 0; si < result.shapes.length; si++) {
    const sh = result.shapes[si];
    const outerVar = `_outer_${si}`;
    lines.push(`${outerVar} = ${fmtPts(sh.outer)}`);
    const holeVars = [];
    for (let hi = 0; hi < sh.holes.length; hi++) {
      const hv = `_hole_${si}_${hi}`;
      lines.push(`${hv} = ${fmtPts(sh.holes[hi])}`);
      holeVars.push(hv);
    }
    const partVar = result.shapes.length === 1 ? opts.name : `_part_${si}`;
    shapeVars.push(partVar);
    const holeArg = holeVars.length > 0 ? `, holes=[${holeVars.join(", ")}]` : "";
    lines.push(`${partVar} = extrude2d(${outerVar}, 0, H${holeArg})`);
    if (opts.bevel > 0) {
      lines.push(`  | bevel(top_rim, ${opts.bevel}, segs=1)`);
      lines.push(`  | bevel(bottom_rim, ${opts.bevel}, segs=1)`);
    }
    if (result.shapes.length === 1) {
      lines.push(`  | mat("sketch", color=(0.76, 0.78, 0.82), metallic=0.35, roughness=0.40)`);
    }
    lines.push("");
  }

  if (result.shapes.length > 1) {
    // Export each disconnected island as a named part (clean for --scene without illegal disjoint add)
    lines.push(`# Multiple disconnected islands detected (${result.shapes.length}); exporting as separate scene parts.`);
    for (let si = 0; si < shapeVars.length; si++) {
      lines.push(
        `${opts.name}_${si + 1} = ${shapeVars[si]} | mat("sketch", color=(0.76, 0.78, 0.82), metallic=0.35, roughness=0.40)`
      );
    }
    lines.push("");
  } else {
    lines.push(`section(${opts.name}, H / 2)`);
  }

  const totalVerts = result.shapes.reduce(
    (acc, sh) => acc + sh.outer.length + sh.holes.reduce((a, h) => a + h.length, 0),
    0
  );
  return {
    code: lines.join("\n") + "\n",
    summary: `mode=${meta.usedMode} shapes=${result.shapes.length} holes=${result.shapes.reduce((s, sh) => s + sh.holes.length, 0)} verts=${totalVerts} size=${result.bbox.w.toFixed(2)}x${result.bbox.h.toFixed(2)}x${opts.thickness}mm`,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts) return;

  const ext = extname(opts.input).toLowerCase();
  let rawLoops;
  let isRaster = false;
  let meta = { usedMode: "svg" };

  if (ext === ".svg") {
    rawLoops = await extractSvgLoops(opts.input);
  } else {
    isRaster = true;
    const img = await loadRasterGrayscale(opts.input, opts.maxDim);
    // Pad with 2px white border so exterior component 0 always wraps the whole sketch
    const pad = 2;
    const w = img.width + pad * 2;
    const h = img.height + pad * 2;
    const gray = new Uint8Array(w * h).fill(255);
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        let g = img.gray[y * img.width + x];
        if (opts.invert) g = 255 - g;
        gray[(y + pad) * w + (x + pad)] = g;
      }
    }

    const thresh = opts.threshold ?? computeOtsuThreshold(gray);
    const ink = new Uint8Array(w * h);
    let inkCount = 0;
    for (let i = 0; i < w * h; i++) {
      if (gray[i] < thresh) {
        ink[i] = 1;
        inkCount++;
      }
    }
    if (inkCount === 0) {
      throw new Error(`no dark pixels detected (threshold=${thresh}); try --invert or higher --threshold`);
    }

    let mode = opts.mode;
    if (mode === "auto") {
      // Run morphological closing BEFORE checking enclosed area so 1~2px hand-drawn gaps
      // don't leak exterior background inside and fool auto-detection into silhouette mode.
      const probeInk = closeMask(ink, w, h, opts.close ?? 2);
      const prelim = labelZeroComponents(probeInk, w, h);
      const exteriorPx = prelim.sizes[0] || 0;
      const enclosedPx = Math.max(1, w * h - exteriorPx);
      const fillRatio = inkCount / enclosedPx;
      mode = fillRatio > 0.58 ? "silhouette" : "lineart";
    }

    let solidMask;
    if (mode === "silhouette") {
      const closeR = opts.close ?? 0;
      solidMask = closeR > 0 ? closeMask(ink, w, h, closeR) : ink;
      meta = { usedMode: "silhouette", threshold: thresh };
    } else {
      const closeR = opts.close ?? 2;
      const res = buildLineartSolidMask(ink, w, h, closeR);
      solidMask = res.solidMask;
      meta = { usedMode: res.usedMode, threshold: thresh, closeUsed: res.closeUsed };
      if (res.usedMode === "open-stroke-fallback") {
        process.stderr.write(
          `WARN: no closed contour found in lineart mode; fell back to raw stroke mask. Try larger --close or check for gaps in the sketch.\n`
        );
      }
    }
    rawLoops = traceBinaryMaskLoops(solidMask, w, h);
  }

  const grouped = normalizeAndGroupLoops(rawLoops, opts, isRaster);
  const { code, summary } = generateFormaCode(opts, grouped, meta);

  if (opts.out) {
    const dir = dirname(opts.out);
    if (dir && dir !== ".") await mkdir(dir, { recursive: true });
    await writeFile(opts.out, code, "utf-8");
    process.stdout.write(`OK wrote '${opts.out}' (${summary})\n`);
  } else {
    process.stdout.write(code);
  }
}

main().catch((err) => {
  process.stderr.write(`ERR: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = err instanceof UsageError ? 2 : 1;
});
