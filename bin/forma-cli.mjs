#!/usr/bin/env node
/**
 * forma-cli.mjs — Hardened cross-platform CLI wrapper over `forma-3d` (WASM).
 *
 * Improvements over raw `forma-3d` v0.4.5 CLI:
 * - Fixes `--critique` silent no-op by checking `lintRep.clean` / `lintRep.findings`
 * - Strips UTF-8 BOM (prevents parse errors from Windows PowerShell UTF-8 files)
 * - Avoids `process.exit()` inside async handlers (fixes Windows Node v24 libuv crash)
 * - Auto-creates parent output directories for `--out`, `--render`, and `--draw`
 *
 * License: GPL-3.0-or-later (wraps upstream `wrong-nebula/forma` / `forma-3d`).
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { loadForma } from "forma-3d";

const execFileAsync = promisify(execFile);
const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
let blendSeq = 0;

class UsageError extends Error {}

function usageErr(msg) {
  throw new UsageError(msg);
}

function requireVal(args, i, flag, hint) {
  if (i + 1 >= args.length) {
    usageErr(`${flag} requires ${hint}`);
  }
  return args[i + 1];
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

async function writeOutputFile(filePath, data) {
  const dir = dirname(filePath);
  if (dir && dir !== ".") {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(filePath, data);
}

async function writeBlendFromGlbBytes(glbBytes, outPath) {
  const absOut = resolve(outPath);
  await mkdir(dirname(absOut), { recursive: true });
  const tmpGlb = join(tmpdir(), `forma_blend_bridge_${process.pid}_${++blendSeq}.glb`);
  await writeFile(tmpGlb, glbBytes);

  const py =
    `import bpy; bpy.ops.wm.read_factory_settings(use_empty=True); ` +
    `bpy.ops.import_scene.gltf(filepath=${JSON.stringify(tmpGlb)}); ` +
    `bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(absOut)})`;

  const envBin = process.env.BLENDER_BIN?.trim();
  const candidates = envBin
    ? [envBin]
    : process.platform === "darwin"
      ? ["blender", "/Applications/Blender.app/Contents/MacOS/Blender"]
      : ["blender"];

  const timeoutMs = Math.min(
    600_000,
    Math.max(5_000, Number(process.env.BLENDER_TIMEOUT_SECS || 60) * 1000 || 60_000)
  );
  try {
    for (const bin of candidates) {
      try {
        await execFileAsync(bin, ["--background", "--factory-startup", "--python-expr", py], {
          timeout: timeoutMs,
        });
        return;
      } catch (err) {
        if (err && err.code === "ENOENT") continue;
        if (err && err.killed) {
          throw new Error(`Blender .blend export timed out after ${Math.round(timeoutMs / 1000)}s (${bin})`);
        }
        const detail = (err?.stderr || err?.stdout || err?.message || String(err)).trim();
        throw new Error(`Blender .blend export failed (${bin}): ${detail}`);
      }
    }
    throw new Error(
      `Blender executable not found for .blend export (tried: ${candidates.join(", ")}; ` +
        `install Blender or set BLENDER_BIN=/path/to/blender)`
    );
  } finally {
    await unlink(tmpGlb).catch(() => {});
  }
}

function printHelp() {
  process.stdout.write(
    `forma-cli ${PKG.version} (powered by forma-3d WASM) — headless 3D polyhedral modeling CLI\n\n` +
      `USAGE:\n` +
      `  node bin/forma-cli.mjs eval [--scene] [--out FILE] [--render PNG] [--view VIEW] [--size 512] [--draw SVG] [--unit UNIT] [--strict|--no-strict] [--critique] [--raw-box] [--json] [--dialect pipe|compact] [file|-]\n` +
      `  node bin/forma-cli.mjs lint [--unit UNIT] [--strict|--no-strict] [--raw-box] [--json] [--dialect pipe|compact] [file|-]\n` +
      `  node bin/forma-cli.mjs render [--scene] [--size 512] [--view quad|front|back|right|left|top|iso] --out preview.png [file|-]\n` +
      `  node bin/forma-cli.mjs draw [--scene] --out blueprint.svg [file|-]\n` +
      `  node bin/forma-cli.mjs spec [--dialect pipe|compact] [--topic deform|curves|uv|remesh|scene] [--gbnf]\n` +
      `  node bin/forma-cli.mjs version | --version | -V\n\n` +
      `KEY OPTIONS:\n` +
      `  --scene               Export/render/draw ALL named parts together (recommended always)\n` +
      `  --out, -o FILE        Export mesh (.stl, .3mf, .glb, .step, .obj, .blend)\n` +
      `  --render PNG          Render studio preview PNG\n` +
      `  --view VIEW           Preview angle: quad|front|back|right|left|top|iso (default: quad)\n` +
      `  --size PX             Preview PNG size in pixels (default: 512)\n` +
      `  --draw SVG            Emit 3-view orthographic blueprint SVG\n` +
      `  --unit, -u UNIT       Model unit: m|cm|mm|um|in|ft (default: m)\n` +
      `  --strict/--no-strict  Enforce watertight manifold geometry (default: --strict)\n` +
      `  --critique            Run craftsmanship lint & assembly contact checks (silent when clean)\n` +
      `  --json                Emit machine-readable JSON observation to stdout\n\n` +
      `EXIT CODES:\n` +
      `  0  Success\n` +
      `  1  Script, I/O, or export error\n` +
      `  2  Invalid CLI usage or flag\n` +
      `  3  Strict manifold/invariant check failed\n`
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help" || args[0] === "help") {
    printHelp();
    return;
  }

  const cmd = args[0];
  if (cmd === "version" || cmd === "--version" || cmd === "-V") {
    process.stdout.write(`forma-cli ${PKG.version} (forma-3d WASM)\n`);
    return;
  }

  const engine = await loadForma();

  if (cmd === "spec") {
    let dialect = "pipe";
    let gbnf = false;
    let topic = null;
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === "--dialect" || a === "-d") {
        dialect = requireVal(args, i++, a, "value (pipe|compact)");
      } else if (a === "--topic" || a === "-t") {
        topic = requireVal(args, i++, a, "value (deform|curves|uv|remesh|scene)");
      } else if (a === "--gbnf") {
        gbnf = true;
      } else if (a.startsWith("-")) {
        usageErr(`unknown flag '${a}' for 'forma-cli spec'. Run with --help.`);
      } else if (topic === null) {
        topic = a;
      } else {
        usageErr(`unexpected argument '${a}' for 'forma-cli spec'. Run with --help.`);
      }
    }
    try {
      const out = topic !== null ? engine.specTopic(topic) : engine.spec({ dialect, gbnf });
      process.stdout.write(out + "\n");
      return;
    } catch (err) {
      usageErr(err instanceof Error ? err.message : String(err));
    }
  }

  if (cmd !== "eval" && cmd !== "lint" && cmd !== "render" && cmd !== "draw") {
    usageErr(`unknown subcommand '${cmd}'. Run with --help.`);
  }

  const isLintCmd = cmd === "lint";
  let dialect = "pipe";
  let unit = null;
  let strict = true;
  let critique = isLintCmd;
  let includeRawBox = false;
  let asJson = false;
  let exportScene = false;
  let outPath = null;
  let renderPath = null;
  let drawPath = null;
  let renderSize = 512;
  let renderView = "quad";
  let inFile = null;

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--dialect" || a === "-d") {
      dialect = requireVal(args, i++, a, "value (pipe|compact)");
    } else if (a === "--unit" || a === "-u") {
      unit = requireVal(args, i++, a, "value (m|cm|mm|um|in|ft)");
    } else if (a === "--out" || a === "-o") {
      const p = requireVal(args, i++, a, "output path");
      if (cmd === "render") renderPath = p;
      else if (cmd === "draw") drawPath = p;
      else outPath = p;
    } else if (a === "--render") {
      renderPath = requireVal(args, i++, a, "PNG path");
    } else if (a === "--draw") {
      drawPath = requireVal(args, i++, a, "SVG path");
    } else if (a === "--size") {
      const raw = requireVal(args, i++, a, "positive pixel integer");
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
        usageErr(`invalid --size '${raw}': expected positive integer`);
      }
      renderSize = parsed;
    } else if (a === "--view") {
      renderView = requireVal(args, i++, a, "value (quad|front|back|right|left|top|iso)");
    } else if (a === "--strict") {
      strict = true;
    } else if (a === "--no-strict") {
      strict = false;
    } else if (a === "--critique") {
      critique = true;
    } else if (a === "--raw-box") {
      includeRawBox = true;
    } else if (a === "--json") {
      asJson = true;
    } else if (a === "--scene") {
      exportScene = true;
    } else if (a.startsWith("-") && a !== "-") {
      usageErr(`unknown flag '${a}'. Run with --help.`);
    } else if (inFile !== null) {
      usageErr(`unexpected extra input file '${a}' (only one script file is accepted)`);
    } else {
      inFile = a;
    }
  }

  if (cmd === "render" && !renderPath) {
    usageErr("'forma-cli render' requires '--out preview.png'");
  }
  if (cmd === "draw" && !drawPath) {
    usageErr("'forma-cli draw' requires '--out blueprint.svg'");
  }

  const rawSrc = !inFile || inFile === "-" ? await readStdin() : await readFile(inFile, "utf-8");
  const src = rawSrc.charCodeAt(0) === 0xfeff ? rawSrc.slice(1) : rawSrc;
  const session = engine.createSession();

  try {
    if (unit !== null) {
      try {
        session.setUnit(unit);
      } catch (err) {
        usageErr(err instanceof Error ? err.message : String(err));
      }
    }
    const obs = session.eval(src, { dialect, strict });

    const partCount = Object.keys(obs.parts ?? {}).length;
    const instMatch = /\binsts=(\d+)/.exec(obs.text ?? "");
    const totalObjs = partCount + (instMatch ? Number.parseInt(instMatch[1], 10) : 0);
    const wroteAny = Boolean(outPath || renderPath || drawPath);
    if (!exportScene && wroteAny && totalObjs > 1) {
      process.stderr.write(
        `NOTE: scene has ${totalObjs} objects, but exported/rendered only the last part because --scene was not set. Pass --scene to export/render all ${totalObjs} objects together.\n`
      );
    }

    if (outPath) {
      const ext = extname(outPath).replace(/^\./, "").toLowerCase();
      if (exportScene) {
        if (ext === "blend") {
          await writeBlendFromGlbBytes(session.exportSceneBytes("glb"), outPath);
        } else {
          await writeOutputFile(outPath, session.exportSceneBytes(ext));
        }
      } else if (ext === "blend") {
        await writeBlendFromGlbBytes(session.exportBytes("glb"), outPath);
      } else {
        await writeOutputFile(outPath, session.exportBytes(ext));
      }
    }
    if (renderPath) {
      const pngBytes = exportScene
        ? session.exportScenePngBytes(renderSize, renderView)
        : session.exportBytes("png", { size: renderSize, view: renderView });
      await writeOutputFile(renderPath, pngBytes);
    }
    if (drawPath) {
      const svgData = exportScene ? session.exportSceneSvg() : session.exportBytes("svg");
      await writeOutputFile(drawPath, svgData);
    }

    const lintRep = critique ? session.lint({ includeRawBox }) : null;
    if (isLintCmd) {
      if (asJson) {
        process.stdout.write(JSON.stringify(lintRep) + "\n");
      } else {
        process.stdout.write((lintRep.text ?? "") + "\n");
      }
    } else if (asJson) {
      const payload = lintRep ? { ...obs, lint: lintRep } : obs;
      process.stdout.write(JSON.stringify(payload) + "\n");
    } else {
      process.stdout.write(obs.text + "\n");
      if (lintRep) {
        const hasFindings =
          lintRep.clean === false ||
          (Array.isArray(lintRep.findings) && lintRep.findings.length > 0) ||
          (Array.isArray(lintRep.issues) && lintRep.issues.length > 0);
        if (lintRep.critique_text) {
          process.stdout.write(lintRep.critique_text + "\n");
        } else if (hasFindings && lintRep.text) {
          process.stdout.write(lintRep.text + "\n");
        }
      }
    }
    if (strict && !obs.ok) {
      process.exitCode = 3;
      return;
    }
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (asJson) {
      process.stdout.write(JSON.stringify({ ok: false, error: msg }) + "\n");
    } else {
      process.stderr.write(`ERR: ${msg}\n`);
    }
    if (strict && msg.includes("invariant violation on '")) {
      process.exitCode = 3;
    } else {
      process.exitCode = 1;
    }
  } finally {
    session.free();
  }
}

main().catch((err) => {
  process.stderr.write(`ERR: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = err instanceof UsageError ? 2 : 1;
});
