# 项目开发约束（Project AGENTS）

本文件仅补充本项目特有边界，通用原则与开发分级工作流继承全局 `AGENTS.md`。

## 项目概览

- **项目名称**：`pinshot`
- **项目定位**：面向 GNOME Shell 50 / 51（Wayland）的轻量级截图、非窗口桌面贴图（含离线 PP-OCRv5 划词与富文本代码卡片）、滚动长截图、GIF 录制与可选 Satty 标注工具；采用「GNOME Shell 扩展前端 + 按需运行的 Rust CLI/Core + Session D-Bus `Frontend1`」分离架构，无常驻后台守护进程
- **技术栈**：Rust Workspace（Edition 2024，`crates/pinshot-core` + `crates/pinshot-cli`，可选特性 `longshot`、`ocr`）+ GNOME Shell 50 / 51 扩展（GJS ESM、`extensions/pinshot@dgxz99/`、GSettings）+ Node.js 22+（扩展逻辑单测）
- **工作流资产根**：`openspec/`（默认 Schema：`vibe-light`）

## 常用验证命令

- **开发构建（全特性）**：`cargo build --all-features`
- **发布构建**：`cargo build --release --locked -p pinshot-cli --features longshot,ocr`
- **Rust 格式与静态检查（双配置，对齐 CI）**：
  - `cargo fmt --check`
  - `cargo clippy --locked --all-targets -- -D warnings`
  - `cargo clippy --locked --all-targets --all-features -- -D warnings`
- **Rust 单测（双配置，对齐 CI）**：
  - `cargo test --locked`
  - `cargo test --locked --all-features`
- **扩展逻辑单测与 ESM 语法校验**：
  - `node --test tests/*.mjs`
  - `node --experimental-vm-modules -e "import fs from 'node:fs'; import vm from 'node:vm'; for (const f of fs.readdirSync('extensions/pinshot@dgxz99').filter(x => x.endsWith('.js'))) { new vm.SourceTextModule(fs.readFileSync('extensions/pinshot@dgxz99/' + f, 'utf8'), {identifier: f}); }"`
- **Schema / 桌面入口 / 脚本校验**：
  - `glib-compile-schemas --strict extensions/pinshot@dgxz99/schemas`（仅静态校验不改产物时加 `--dry-run`）
  - `desktop-file-validate data/io.github.dgxz99.pinshot.desktop`
  - `bash -n scripts/*.sh`

## 受保护/禁改路径（未经明确授权禁止修改）

- `extensions/pinshot@dgxz99/schemas/gschemas.compiled`、`dist/`、`target/`：自动编译或打包产物（已加入 `.gitignore`），禁止手改或提交
- `.github/workflows/release.yml`、`packaging/aur/`（含 `PKGBUILD` 与 `.install`）：关联 GitHub Release、AUR（`pinshot` / `pinshot-bin`）自动发布与 PP-OCRv5 模型固定 SHA-256 校验，常规功能开发未经明确授权不得修改
- `docs/releases/` 下已发布 tag 对应的历史发布说明（如 `v0.1.0.md`～`v0.3.0.md`）：不可变历史记录，禁止回溯篡改
- `.agent/`：经 `.git/info/exclude` 排除的本机私有目录，严禁暂存或提交到 Git
- `LICENSE`：开源协议文件，未经明确授权不得修改

## 项目特有约定

- 动笔前先阅读目标模块最新源码与 `openspec/config.yaml`；若历史规格文档与源码冲突，以源码为准并局部校正。
- 涉及行为变更或跨模块改动时，按 OpenSpec `openspec/changes/` 流程推进，经确认后再归档。
- `longshot`（同时涵盖长截图与 GIF）与 `ocr` 均为 Cargo 可选特性，改动相关代码时须同时验证默认特性与 `--all-features`。
- GNOME 扩展内调用 CLI 统一经 `coreRunner.js` 异步子进程，禁止阻塞 Shell 主循环；贴图绘制使用 `St.ImageContent`（GNOME 51 已移除 `Clutter.Image`）；D-Bus fd 传输 PNG 使用 `Gio.MemoryInputStream.new_from_bytes()` + `splice_async()`。
- 保持会话 D-Bus 契约（`io.github.dgxz99.Pinshot.Frontend` / `/io/github/dgxz99/Pinshot/Frontend` / `io.github.dgxz99.Pinshot.Frontend1`）向后兼容，不擅自更改扩展 UUID（`pinshot@dgxz99`）、App ID / Schema ID（`io.github.dgxz99.pinshot`）、PNG `psCL` 私有块格式及 `~/.cache/pinshot/` 的 `0700` / `0600` 权限约定。
