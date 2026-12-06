# forma-3d-skill

English | [简体中文](README.zh-CN.md)

A lightweight, cross-platform **Agent Skill** for generating watertight, 3D-printable **STL** models (plus 4-view studio PNG previews, SVG blueprints, and `.3mf` / `.glb` / `.step` / `.obj`) from natural language or **2D line-art sketches** — running purely on CPU with zero GPU and no Blender installation required.

Built on top of the pure-Rust [`forma-3d`](https://github.com/wrong-nebula/forma) WebAssembly engine, specifically hardened for AI coding agents (including fast/lightweight models) on **Windows, macOS, and Linux**.

---

## Highlights

- **STL-First Deterministic Agent Loop (`SKILL.md`)**: Teaches LLMs a strict, two-tier verification workflow (watertight invariants `WT=ok NM=0 B=0`, Euler genus `g`, `section()`, `clearance()`, `--critique` lint, plus 4-view PNG visual audit with honest text-only fallback) and industrial modeling guidelines so even lightweight models produce clean, multi-layered parts instead of crude monochrome blocks.
- **Hardened Cross-Platform CLI (`bin/forma-cli.mjs`)**: Thin wrapper around `forma-3d` that fixes:
  - Silent `--critique` no-op in `forma-3d@0.4.5` WASM CLI (`findings` vs `issues` field mismatch)
  - UTF-8 BOM parse errors from Windows PowerShell files
  - Clean async exit codes (`0/1/2/3`) avoiding Node.js v24 Windows libuv `UV_HANDLE_CLOSING` crashes
  - Automatic parent directory creation for `--out`, `--render`, and `--draw`
- **Zero-Dependency 2D Line-Art to STL Converter (`bin/sketch2forma.mjs`)**:
  - Converts `.png`, `.jpg`, `.bmp`, and `.svg` 2D sketches into ready-to-run `Forma-Pipe` `.forma` scripts (`extrude2d(..., holes=[...])` or lathe `--revolve`).
  - Automatically distinguishes hollow pen line-art from filled silhouettes, heals small 1–2 px hand-drawn contour gaps, extracts nested inner holes along the stroke centerline, removes dangling stray strokes, and prunes micro-edges for safe beveling.
  - Pure Node.js for PNG & SVG; uses built-in OS tools for JPG/BMP (Windows `System.Drawing`, macOS `sips`, Linux ImageMagick when available) — zero Python or native C++ build dependencies.

---

## Requirements

- **Node.js >= 18** (Windows, macOS, or Linux)
- No GPU, no Python, no Blender required (Blender is only needed if you explicitly export `.blend`)

---

## Installation

Clone into your Agent Skills directory (e.g. `.agents/skills/forma-3d`, `~/.claude/skills/forma-3d`, or your workspace skills folder) and install the single runtime dependency (`forma-3d`):

```bash
git clone https://github.com/feedseawave/forma-3d-skill.git forma-3d
cd forma-3d
npm install
```

---

## Quick Usage

### 1. Build a Parametric STL + 4-View Studio PNG

```bash
# View Forma-Pipe language spec
node bin/forma-cli.mjs spec

# Evaluate script, verify watertightness + critique lint, export STL and 4-view PNG
node bin/forma-cli.mjs eval --strict --critique --scene --unit mm \
  --out output/part.stl \
  --render output/part.png \
  --draw output/part.svg \
  part.forma
```

### 2. Convert a 2D Line-Art Sketch (PNG / JPG / BMP / SVG) to STL

```bash
# Flat 2D contour + holes -> .forma
node bin/sketch2forma.mjs sketch.png --width 80 --thickness 6 --bevel 0.4 --out sketch.forma

# Symmetric lathe/revolve profile (vase, cup, bottle) -> .forma
node bin/sketch2forma.mjs vase.png --revolve --height 120 --out vase.forma

# Compile to watertight STL + preview PNG
node bin/forma-cli.mjs eval --strict --critique --scene --unit mm \
  --out sketch.stl --render sketch.png sketch.forma
```

---

## Repository Structure

```text
forma-3d-skill/
├── SKILL.md               # English Agent Skill prompt & modeling workflow
├── README.md              # English documentation
├── README.zh-CN.md        # Chinese documentation
├── LICENSE                # GPL-3.0-or-later
├── package.json           # Depends on `forma-3d`
└── bin/
    ├── forma-cli.mjs      # Hardened cross-platform CLI wrapper over `forma-3d`
    └── sketch2forma.mjs   # Zero-dependency 2D line-art/sketch -> Forma-Pipe converter
```

---

## Upstream Attribution & License

- This project is licensed under **GPL-3.0-or-later** (see [LICENSE](LICENSE)).
- The underlying pure-Rust WebAssembly modeling kernel is provided by the upstream [`forma-3d`](https://www.npmjs.com/package/forma-3d) package from [`wrong-nebula/forma`](https://github.com/wrong-nebula/forma) (GPL-3.0-or-later), installed via `npm install` rather than vendored as compiled binaries in this repository.
- Created and maintained by [@feedseawave](https://github.com/feedseawave).
