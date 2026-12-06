---
name: forma-3d
description: Create watertight, 3D-printable STL models (plus 4-view studio PNG previews, SVG blueprints, and optional 3MF/GLB/STEP/OBJ) from natural language or 2D line-art sketches (PNG/JPG/BMP/SVG) using the Forma pure-Rust WASM headless modeling engine (zero GPU). Use when asked to build, modify, render, verify, or convert a 2D sketch into a 3D model, mechanical part, enclosure, bracket, gear, thread, or printable STL.
---

# Forma 3D Modeling Skill (STL & 2D Line-Art)

Build strict, watertight **STL** 3D models and zero-GPU 4-view **PNG** studio previews from natural language or 2D line-art sketches. Powered by the pure-Rust `forma-3d` WebAssembly engine — runs identically on Windows, macOS, and Linux with only `Node.js >= 18` (no GPU, no Blender, no Python).

## 1. CLI Commands (Cross-Platform)

All paths below are relative to this skill's root directory (`<SKILL_DIR>`). When invoking from another working directory, replace `bin/...` with the absolute path to this skill's `bin/...` (always quote the path).

```bash
# Print compact Forma-Pipe language reference (~485 tokens)
node "bin/forma-cli.mjs" spec

# Load advanced topic spec on demand (deform | curves | uv | remesh | scene)
node "bin/forma-cli.mjs" spec --topic deform

# Standard build: strict watertight check + critique lint + full-scene STL + 4-view PNG preview
node "bin/forma-cli.mjs" eval --strict --critique --scene --unit mm --out model.stl --render model.png model.forma

# Standalone craftsmanship lint & assembly contact graph (add --json for JSON output)
node "bin/forma-cli.mjs" lint model.forma
```

> Key rules:
> - **STL first**: Default primary export is `--out <name>.stl` (also supports `.3mf`, `.glb`, `.step`, `.obj`, optional `--draw <name>.svg` blueprint, and `--view quad|front|back|right|left|top|iso` / `--size 512`).
> - **Always pass `--scene`**: Works for both single-part and multi-part scripts; omitting `--scene` silently drops every part except the last assigned one.
> - **There is no `inspect` CLI subcommand**: Check dimensions and invariants in `eval` stdout, and craftsmanship issues via `--critique` or `lint`.
> - If `forma-cli.mjs` reports missing `forma-3d`, run `npm install` once inside `<SKILL_DIR>`.

## 2. Core Verification Loop

### Step 1: Write `<name>.forma`
- Always start line 1 with `units("mm")` (STL files have no unit field; slicers interpret raw coordinates as millimeters).
- Coordinates are **Z-up**. Primitives are centered at `(0, 0, 0)` by default — pass `z0=0` or `| align_z0(0)` to sit flat on the print bed.
- **Prefix all temporary cutters and helper solids with `_`** (e.g. `_hole = cyl(...)`) so `--scene` never exports helpers into the STL.
- For a monolithic printable STL, merge parts via `add()` with a slight `0.02–0.5 mm` overlap (avoid zero-thickness kissing coplanar faces).

### Step 2: Evaluate, Export STL & Render Preview
```bash
node "bin/forma-cli.mjs" eval --strict --critique --scene --unit mm --out model.stl --render model.png model.forma
```

### Step 3: Deterministic Geometry Checks (Mandatory, No Vision Required)
Verify every item from stdout/stderr and exit code:
1. **Exit code is `0`** (`1` = syntax/runtime error, `2` = bad CLI flag/subcommand, `3` = `--strict` manifold/invariant failure).
2. **Watertight topology**: Every exported part reports `WT=ok`, `NM=0`, `B=0`, and `vol > 0`.
3. **No blocking lint findings**: stdout has no blocking `LINT:` lines (`--critique` emits zero extra output when clean). Always fix `PART_INTERSECTION`, `THIN_WALL`, and `FLOATING_SHELL`. *(Exception: if the user explicitly requested a thin flat part whose length-to-thickness ratio exceeds 20:1, e.g., a 150×5 mm phone, `EXTREME_ASPECT` is inherent to the spec — do not thicken the part against user requirements; just note it on delivery.)*
4. **Dimensions & feature sanity**:
   - Check `size=[x,y,z]` and `bbox=[min]..[max]` against requested dimensions.
   - Check Euler genus `g` (`g=0` solid with no through-holes, `g=1` single through-hole, `g=5` five independent through-holes).
   - For assemblies or multi-hole parts, append `section(part, z)` (cross-section loop count & area) and `clearance(a, b)` (minimum 3D gap) at the bottom of the script.

If any check fails, fix `.forma` and return to Step 2.

### Step 4: Visual Review of `model.png` (Mandatory When Vision Is Available)
- Open `model.png` — quadrants are `F` (Front), `R` (Right), `T` (Top), and `ISO` (Isometric).
- Audit proportions, hole count and alignment, wall thickness, bevel direction, symmetry, and orientation.
- List concrete discrepancies, fix 1–2 items per iteration, re-run, and inspect the new PNG (max 4–5 iterations).
- **If running in a text-only environment without image-reading tools**: Never pretend to have viewed the PNG. Rely strictly on Step 3 (`bbox`/`size`/`vol`/`g` + `section()` + `clearance()` + `lint`) and explicitly state in the summary that visual inspection was not performed.

### Step 5: Deliver
Deliver the final `.stl`, preview `.png`, and `.forma` source, with a concise summary:
- Actual outer dimensions `size=[x,y,z] mm`, volume, and key features
- Verification status (`WT=ok NM=0 B=0`, lint status, iterations)
- Any remaining limitations or skipped visual review (never claim perfection if unmet)

## 3. Forma-Pipe Quick Reference

Strictly separate **Primitives** from **Pipe Ops** — primitives start an expression or go inside boolean arguments, **never** after `|`:

### Expressions & Scoping
- Math: `+ - * / sqrt sin cos tan asin acos atan atan2 abs pi`
- Macros: `def ring(n, r, z=0) = [(r*cos(2*pi*i/n), r*sin(2*pi*i/n), z) for i in range(n)]`
- Comprehensions: `[expr for i in range(n)]` (1-, 2-, or 3-argument `range`)
- Scope: `_tmp = ...` stays local and excluded from exports; `del("name")` deletes a named part.
- Common primitive kwargs: `at=(x,y,z)` or `at=[(x,y,z), ...]`, `z0=Z`, `rot=(rx,ry,rz)` (degrees).

### Primitives
| Primitive | Signature & Notes |
|---|---|
| Box | `box(sx, sy, sz, at=, z0=)` |
| Cylinder / Hex | `cyl(r, h, segs=32, axis=z, at=, z0=)` (`axis=x\|y\|z` unquoted; `segs=6` = hex) |
| Cone / Frustum | `cone(r0, r1, h)` (`r1=0` for pointed cone) |
| Sphere / Torus / Pipe | `sphere(r)` \| `torus(R, r)` \| `pipe(ro, ri, h)` |
| 2D Extrusion | `extrude2d([(x,y), ...], z0, z1, holes=[[(x,y), ...]])` |
| Lathe / Revolve | `revolve([(r,z), ...], segs=32)` (around Z, auto-closes at `r=0`) |
| Multi-Section Loft | `loft([(z, [(x,y), ...]), ...], segs=24)` |
| Involute Spur Gear | `gear(teeth, module=1.0, h=1.0, pressure_angle=20, bore=0)` |
| Helical Thread | `thread(r0, r1, pitch, turns)` (`r0` minor radius, `r1` major radius) |
| Arc / Polyline Tube | `arc_tube(center=(x,y,z), rx=, rz=, start=-90, end=90, r=)` \| `tube([(x,y,z), ...], r=)` |
| 3D Vector Text | `text3d("TEXT", height=10, depth=2)` |

### Pipe Ops (Used After `|`)
- **Booleans**: `add(b, at=)` \| `cut(b, at=)` \| `intersect(b)` (prefer single batched `cut(cyl(...), at=[...])` for multiple holes)
- **Features**:
  - `bevel(edges, w, segs=1)` — **selector is required** (`vertical`, `top_rim`, `bottom_rim`, `outer_rim`, `sharp`, `all`)
  - `shell(t, open_top=true)` — hollow solid with wall thickness `t`
  - `extrude(faces, d)` \| `inset(faces, amt, depth=0)` — face selectors (`top`, `bottom`, `front`, `back`, `left`, `right`, `sides`, `all`)
  - `subsurf(levels=1, crease=false)` \| `decimate(ratio=0.5)`
- **Patterns & Symmetry**: `mirror(x|y|z)` \| `array(n, step=(dx,dy,dz))` (`pattern_linear`) \| `radial(n, r=, axis=z)` (`pattern_radial`)
- **Transforms & Placement**: `move(x,y,z)` \| `rot(rx,ry,rz)` \| `scale(sx,sy,sz)` \| `on(base)` \| `align(x|y|z, min|center|max, val)` \| `align_z0(z)`
- **Materials**: `mat("name", color=(r,g,b), metallic=0.0, roughness=0.5)` \| `color(r,g,b)`
- **Queries (standalone statements)**: `section(part, z)` \| `clearance(a, b)`

## 4. Industrial Design & Preview Quality Guidelines

Avoid producing crude, flat, unreadable geometry blocks:
1. **Use `bevel` for smooth corners and frame chamfers**:
   - Build rounded rectangles via `box(W, L, T, z0=0) | bevel(vertical, R, segs=8)` (`segs` max is `8`) instead of hand-coding coarse polygons with `extrude2d`.
   - Add subtle `0.3–0.8 mm` chamfers on `top_rim` / `bottom_rim` to soften razor-sharp 90° edges (use `segs=1` on `pipe` rims to avoid fallback warnings).
2. **Assign high-contrast `mat()` per sub-part BEFORE `add()`**:
   - Forma preserves per-part materials across boolean `add()`. Assigning distinct materials (e.g., satin light titanium `(0.76,0.78,0.82)`, dark glass `(0.14,0.16,0.20)`, bright trim `(0.88,0.86,0.82)`) before merging produces **both** a single watertight STL **and** a crisp, readable PNG preview.
   - **Never paint the entire merged model one near-black color** (all RGB `< 0.25`) — dark monochrome washes out shading in studio previews.
3. **Model real stepped & recessed details instead of bare cylinders**:
   - Represent camera lenses, knobs, buttons, and bezels with layered geometry: chamfered outer metal ring (`pipe`) + slightly recessed dark well (`cyl`) + inner optical/mechanical accent — recognizable even in monochrome STL.
4. **Include sensible domain details**:
   - For consumer electronics, enclosures, or brackets, add realistic secondary details (chamfered side buttons, stadium USB-C recess, speaker holes, mounting bosses) without violating core user dimensions or flat-bed printability.

## 5. 2D Line-Art & Sketch-to-STL Workflow

When given a sketch or line-art image, **triage first** to stay within capability boundaries:
- **A. 2D flat outline / silhouette / symmetric lathe profile** (`.png`, `.jpg`, `.bmp`, `.svg` — badges, custom plates, holed brackets, vases/cups) → **Use bundled `bin/sketch2forma.mjs`** to extract exact closed contours and holes automatically. Do not eyeball dozens of polygon coordinates by hand.
- **B. Dimensioned orthographic product drawings** (phones, enclosures, mechanical parts with explicit measurements) → Build parametrically with standard primitives; ask for missing critical dimensions rather than guessing.
- **C. Freehand perspective / organic concept sketches** (characters, figurines, animals, sculpted surfaces) → **State clearly that this exceeds a polyhedral CAD engine's scope** and recommend a dedicated Image-to-3D model (e.g., Hunyuan3D, TRELLIS, Tripo).

### Standard Sketch-to-STL Pipeline
```bash
# 1. Flat 2D line-art or silhouette -> .forma (auto-detects hollow line-art vs filled silhouette, heals 1-2px gaps, extracts inner holes)
node "bin/sketch2forma.mjs" sketch.png --width 80 --thickness 6 --bevel 0.4 --out sketch.forma

# Or: symmetric rotational profile (vase, bottle, cup) -> revolve .forma
node "bin/sketch2forma.mjs" vase.png --revolve --height 120 --out vase.forma

# 2. Verify watertightness and export STL + 4-view PNG
node "bin/forma-cli.mjs" eval --strict --critique --scene --unit mm --out sketch.stl --render sketch.png sketch.forma
```

### Refining & Tuning `sketch2forma.mjs`
- Generated `.forma` stores `_outer_0`, `_hole_0_0`, etc. as local variables so you can directly chain `| bevel(top_rim, 0.5, segs=1)`, `| cut(cyl(...))`, `| add(...)`, or `mat(...)`.
- Useful flags:
  - Hand-drawn contour has small open gaps → increase `--close 4` (or `6`)
  - White lines on black background → add `--invert`
  - Force interpretation mode → `--mode lineart` or `--mode silhouette`
  - Size by height instead of width → `--height 100`
  - Smooth jagged edges or reduce vertices → raise `--simplify 0.5` (mm, default `0.35`); preserve fine detail → lower to `0.15`
  - Drop stray paper speckles → raise `--min-area 1.0` (% of main area)

## 6. Verified Recipes

### Recipe A: 6-Bolt Circular Mounting Flange (Macro + Batch Cut + Section Query)
```forma
units("mm")
def ring(n, r, z=0) = [(r * cos(2 * pi * i / n), r * sin(2 * pi * i / n), z) for i in range(n)]

flange = cyl(32, 8, segs=48, z0=0)
  | cut(cyl(10, 20), at=(0, 0, 4))
  | cut(cyl(3, 20), at=ring(6, 22, 4))
  | mat("steel", color=(0.55, 0.68, 0.82), metallic=0.8, roughness=0.3)

section(flange, 4)
```

### Recipe B: Beveled Hollow Enclosure (Bevel Before Shell)
```forma
units("mm")
enclosure = box(60, 40, 24, z0=0)
  | bevel(vertical, 4, segs=3)
  | shell(2.5, open_top=true)
  | cut(cyl(4, 20, axis=x), at=(30, 0, 12))
  | mat("teal", color=(0.20, 0.58, 0.62), metallic=0.2, roughness=0.45)
```

### Recipe C: Threaded Hex Bolt (Local `_` Helpers + Overlapping Join)
```forma
units("mm")
_head = cyl(10, 6, segs=6, z0=0)
_shank = thread(4.2, 5.0, 1.5, 10) | align_z0(5.6)
bolt = _head
  | add(_shank)
  | mat("titanium", color=(0.74, 0.78, 0.84), metallic=0.9, roughness=0.25)
```

## 7. Troubleshooting

| Symptom / Error | Cause & Fix |
|---|---|
| `\| bevel(): expected string` | Missing edge selector — use `bevel(vertical, w)` or `bevel(all, w)` |
| `unknown pipeline op 'pipe'/'thread'/...` | Primitive placed after `\|` — assign `_p = thread(...)` first, then `\| add(_p)` or `\| cut(_p)` |
| Exit code `3` / `invariant violation` | Coplanar/degenerate boolean or empty solid — make through-cutters at least `2 mm` taller than target wall, and overlap `add()` joins by `0.2–0.5 mm` |
| Missing parts or stray cutters in STL | Always pass `--scene`, and prefix every temporary helper/cutter with `_` |
| `LINT: [WARN\|PART_INTERSECTION]` | Separate named parts overlap — merge monolithic prints with `add()`, or separate assemblies with `on()`/`move()` and verify via `clearance(a, b)` |
| `LINT: [WARN\|THIN_WALL]` | Wall too thin for printing — thicken wall or widen hole-to-edge margin |
| Shell fails after bevel | Always apply `bevel(vertical, w)` **before** `shell(t)` |

## 8. Capability Boundaries

- **No external 3D mesh import in WASM**: `load("existing.stl")` is disabled in sandboxed WASM mode; modify designs by editing `.forma` source.
- **Polyhedral CSG engine (not NURBS / not Blender `bpy`)**: Ideal for 3D-printable parts, brackets, enclosures, gears, fixtures, and concept models; not suited for Class-A automotive surfaces, character sculpting, rigging/animation, or photorealistic Cycles rendering.
- **Optional `.blend` export**: Exporting `--out model.blend` bridges through a local Blender installation (`blender` on `PATH` or `BLENDER_BIN`).
- **Engineering tolerances**: Exported STLs are watertight and slicer-ready, but real-world print clearances (typically `0.2–0.4 mm`) and structural strength must still be designed explicitly.
