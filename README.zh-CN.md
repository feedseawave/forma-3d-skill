# forma-3d-skill

[English](README.md) | 简体中文

一个轻量、跨平台的 **Agent Skill**，让 AI Agent 在**纯 CPU、零 GPU、免装 Blender** 的环境下，从自然语言或 **2D 线稿草图** 直接生成严格水密、可 3D 打印的 **STL** 模型（同时输出四视图 PNG 预览、SVG 工程图，按需支持 `.3mf` / `.glb` / `.step` / `.obj`）。

底层基于纯 Rust WebAssembly 引擎 [`forma-3d`](https://github.com/wrong-nebula/forma)，针对 **Windows / macOS / Linux** 及轻量快速模型（Flash / 小参数 LLM）做了深度工程加固。

---

## 核心特性

- **STL 优先的确定性建模闭环（`SKILL.md`）**：
  - 全英文精简指令，覆盖「确定性文本几何校验（`WT=ok NM=0 B=0`、欧拉亏格 `g`、`section()`、`clearance()`、`--critique`）+ 四视图 PNG 视觉复核（支持纯文本环境优雅降级）」两级闭环；
  - 内置工业造型与预览质感准则（圆角/倒角、先分色再布尔合并以兼顾单实体 STL 与高对比度预览、阶梯/凹腔结构细节等），显著抬升轻量模型的成片下限。
- **跨平台加固 CLI（`bin/forma-cli.mjs`）**：
  - 修复 `forma-3d@0.4.5` 原版 WASM CLI 中 `--critique` 字段名不匹配导致的静默漏报问题；
  - 自动剥离 Windows PowerShell 写文件带来的 UTF-8 BOM，避免解析报错；
  - 优雅设置退出码（`0/1/2/3`），规避 Windows Node.js v24 下 `process.exit()` 引发的 libuv 断言崩溃；
  - 输出路径自动递归创建父目录。
- **零外部依赖的 2D 线稿转 STL 工具（`bin/sketch2forma.mjs`）**：
  - 支持 `.png` / `.jpg` / `.bmp` / `.svg` 2D 线稿自动转为可直接运行的 `Forma-Pipe` 代码（平面拉伸 `extrude2d(..., holes=[...])` 或旋转体 `--revolve`）；
  - 自动区分空心线稿与实心剪影，自动修补 1~2 px 手绘断线、按笔画中轴线提取外轮廓与多层内孔、滤除悬空杂线并清理微短边防止倒角自交；
  - PNG 与 SVG 采用纯 Node.js 解析，JPG/BMP 调用系统自带能力（Windows `System.Drawing` / macOS `sips` / Linux ImageMagick），无需 Python 或 OpenCV。

---

## 环境要求

- **Node.js >= 18**（Windows / macOS / Linux）
- 无需 GPU、无需 Python、无需安装 Blender（仅导出 `.blend` 时才需要本机 Blender）

---

## 安装

克隆到你的 Agent Skills 目录（例如 `.agents/skills/forma-3d`、`~/.claude/skills/forma-3d` 等），然后安装唯一的运行时依赖 `forma-3d`：

```bash
git clone https://github.com/feedseawave/forma-3d-skill.git forma-3d
cd forma-3d
npm install
```

---

## 快速使用

### 1. 参数化脚本生成 STL + 四视图 PNG

```bash
# 查看 Forma-Pipe 核心语法
node bin/forma-cli.mjs spec

# 严格校验 + 工艺检查 + 全场景导出 STL、四视图 PNG 和工程图 SVG
node bin/forma-cli.mjs eval --strict --critique --scene --unit mm \
  --out output/part.stl \
  --render output/part.png \
  --draw output/part.svg \
  part.forma
```

### 2. 2D 线稿（PNG / JPG / BMP / SVG）一键转 STL

```bash
# 平面轮廓线稿（含内孔）-> .forma
node bin/sketch2forma.mjs sketch.png --width 80 --thickness 6 --bevel 0.4 --out sketch.forma

# 对称旋转体线稿（花瓶、杯身、瓶子等）-> revolve .forma
node bin/sketch2forma.mjs vase.png --revolve --height 120 --out vase.forma

# 编译校验并导出水密 STL + 四视图预览
node bin/forma-cli.mjs eval --strict --critique --scene --unit mm \
  --out sketch.stl --render sketch.png sketch.forma
```

---

## 目录结构

```text
forma-3d-skill/
├── SKILL.md               # 全英文 Agent Skill 规范与工作流
├── README.md              # 英文说明文档
├── README.zh-CN.md        # 简体中文说明文档
├── LICENSE                # GPL-3.0-or-later 许可证
├── package.json           # 声明 `forma-3d` 依赖
└── bin/
    ├── forma-cli.mjs      # 跨平台加固版 Forma CLI 包装器
    └── sketch2forma.mjs   # 零依赖 2D 线稿/剪影 -> Forma-Pipe 转换器
```

---

## 上游致谢与开源协议

- 本项目采用 **GPL-3.0-or-later** 开源协议（详见 [LICENSE](LICENSE)）。
- 底层纯 Rust WebAssembly 建模引擎来自上游 [`wrong-nebula/forma`](https://github.com/wrong-nebula/forma)（npm 包 [`forma-3d`](https://www.npmjs.com/package/forma-3d)，GPL-3.0-or-later），通过 `npm install` 安装，不在本仓库直接提交上游编译二进制文件。
- 由 [@feedseawave](https://github.com/feedseawave) 创建与维护。
