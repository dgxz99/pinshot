# Proposal

## Why

当前 Pinshot 的图片标注能力完全依赖外部可选进程 `satty`，覆盖区域截图框选、已有桌面贴图二次标注与滚动长截图完结标注 3 条入口。该架构存在显著的体验与维护瓶颈：

1. **窗口跳闪与交互割裂**：在 GNOME Wayland 下，框选结束后必须释放模态并启动独立 GTK4/Satty 窗口，既无法在选区原地零延迟开画，也无法在标注中途继续拉手柄微调选区，与 PixPin / Snipaste 的流畅体验存在代差。
2. **外部依赖与行为耦合**：用户需额外安装 `satty`，项目则需维护命令行参数兼容、临时输出文件回流判定以及为弥补跳窗割裂而引入的“标注后强制贴图”特殊语义。

与此同时，Pinshot 本身作为 GNOME Shell 50 / 51 扩展运行在 `Main.layoutManager.uiGroup` 顶层，天然拥有多显示器统一坐标系与非窗口场景渲染能力；本机实测 GJS 1.90 原生 Cairo / PangoCairo 处理 `1920×1080` 画布的读取、马赛克、模糊与 PNG 导出耗时均在数十毫秒内，已具备在扩展内直接完成实时预览与物理像素高清合成的全部条件。现按 [ADR-001](../../adr/001-inline-shell-annotation.md) 正式立项，将标注能力整体内置到 GNOME Shell 扩展非窗口层并彻底移除 `satty`。

## What Changes

- **新增扩展内纯 JS 标注引擎与 Cairo/PangoCairo 渲染合成管线**：提供结构化图元状态机、命中测试、句柄缩放、撤销/重做栈、坐标裁剪与共享 Cairo 渲染器（同一绘制逻辑驱动 `St.DrawingArea` 实时预览与物理分辨率 `Cairo.ImageSurface` 高清合成），并配齐 `node --test` 单测。
- **新增 8 大主力标注工具与二级属性浮条**：支持矩形（空心/实心）、椭圆、箭头、画笔、荧光笔（正片叠底）、马赛克（像素马赛克 / 平滑模糊 × 拉框矩形 / 自由涂抹）、文字、序号标记（自动递增），提供颜色预设、粗细/字号、子模式切换及 GSettings 偏好持久化。
- **新增全程无窗口原位文字输入（IBus + Fcitx5）**：IBus 环境走 GNOME Shell 原生 `St.Entry` / `Clutter.Text`；Fcitx5 环境通过扩展直连 Session D-Bus `org.fcitx.Fcitx5`（`InputContext1` + `ClientSideInputPanel`）在 `uiGroup` 顶层自绘光标跟随候选词浮条，全程不弹出任何 GTK4 窗口。
- **升级区域截图 `RegionSelector` 为框选标注一体层**：框选松手直接呈现合并主工具条（`8 工具 | 撤销/重做 | 长图/GIF | 贴图/保存/取消/复制`），支持数字键 `1`–`8` 切工具、滚轮调参数、选区 8 手柄随时二次调节、图元点击再编辑与 `Esc`/右键分级防误触；合并结果直接通过原有 `ChooseCapture` 的 `output_fd` 回传 CLI。
- **新增通用内置图片标注画布与 D-Bus `EditImage` 接口**：在 `io.github.dgxz99.Pinshot.Frontend1` 上增量新增 `EditImage` 方法（保持既有接口完全向后兼容），统一承接**已有桌面贴图原位编辑**与**滚动长截图适屏缩放/拖拽平移编辑**。
- **BREAKING：彻底移除外部 `satty` 依赖与调用链路**：删除 `crates/pinshot-core/src/annotate.rs`，移除 CLI / 扩展中全部 `satty` 启动与提示逻辑；`pinshot internal edit-satty` 替换为通用内置编辑内部命令（如 `edit-pin`）；区域截图主工具条不再保留独立「标注(satty)」跳转按钮与 `selection-edit` 框选动作。
- **BREAKING：调整区域截图与长截图标注的输出交付语义**：不再强制把所有标注结果统一贴图，而是按用户实际触发的交付按钮/快捷键精确执行（复制即仅复制、贴图即原位贴图并复制、保存即仅保存）；已有贴图标注确认后继续原地替换贴图并同步带 `psCL` 写入剪贴板。
- **保留 `pinshot capture-edit` 兼容入口**：CLI 子命令与全局快捷键 `pinshot-capture-edit` 保留为向后兼容入口，启动区域框选时默认预激活上次使用的标注工具且默认回车动作为贴图。
- **同步更新首选项文案与文档**：更新 `prefs.js`（快捷键与贴图速查文案）、`contextMenu.js`、`README.md` / `README.zh-CN.md` 中的标注说明。

## Locked Decisions

以下决策已在前期 `grill` 与 [ADR-001](../../adr/001-inline-shell-annotation.md) 中全部拍板，实施阶段必须严格遵守：

- **全程无窗口纯 Shell 架构**：彻底放弃独立 GTK4 标注窗口与 GTK4 文字输入气泡；所有画布、工具条、二级属性条及输入法候选浮条均为 GNOME Shell `uiGroup` 内的非窗口场景节点。
- **一次性彻底移除 Satty 并覆盖全 3 入口**：区域截图、已有桌面贴图与滚动长截图全部接入同一套内置标注引擎，不保留 Satty 双轨兜底。
- **GJS Cairo/PangoCairo 一体化预览与合成**：实时预览与物理像素导出共用同一套 Cairo 绘制函数，严守 [pin-sizing](../../specs/pin-sizing/spec.md) 的物理像素裁剪精度，Rust 侧不引入任何图形/字体渲染新依赖。
- **Fcitx5 D-Bus 无窗口输入法作为第 0 步实机原型门禁**：在正式大规模实现前，先跑通 Fcitx5 `InputContext1` + `ClientSideInputPanel` 最小原型实机验证（含拼音与 RIME 引擎），验通后再推进文字工具与全量集成。
- **首版 8 工具与图元再编辑边界**：覆盖矩形（空心/实心）、椭圆、箭头、画笔、荧光笔、马赛克（像素/模糊 × 拉框/涂抹）、文字、序号标记；所有图元按画布绝对逻辑坐标存储，标注期间可随时拖 8 个选区手柄且图元贴合原像素不漂移；支持点击已画图元移动/改样式/删除，矩形/椭圆/箭头/矩形马赛克支持拖角点或端点调整，文字支持双击重编，画笔/荧光笔/涂抹马赛克/序号不做节点级编辑。
- **交互细节锁定**：
  - 框选松手直接展示完整主工具条，选中工具展开二级属性条；
  - 顶部数字键 `1`–`8` 切换工具，与现有字母/`F1–F12` 动作快捷键正交；选区锁定且激活工具时滚轮调粗细/字号/马赛克粒度；样式偏好通过 GSettings 跨会话持久化；
  - `Esc`/右键分级防误触：无标注且未激活工具时一步秒退，有标注时按层回退且 `Esc` 放弃需二次确认；
  - 已有贴图编辑优先保持原位原缩放（迷你态先展开、超工作区自动适屏居中），超屏图与长截图支持滚轮缩放及空格/中键拖拽平移。
- **D-Bus `Frontend1` 职责边界**：区域截图沿用 `ChooseCapture` 的 `output_fd`；已有贴图与长截图通过增量新增 `EditImage` 回流合成后的 PNG，Rust Core 继续统一管理 `PinStore`（`0700`/`0600`）、`psCL` 倍率写入、剪贴板、自动保存、通知与离线 OCR。

## Non-Goals

- 首版不做聚光灯/反选暗化、放大镜、局部橡皮擦、图像旋转/自由裁剪。
- 首版不做贴图贴出后仍持久化保存可二次编辑的矢量图层（确认导出即烧录为高清 PNG，原图按既有机制备份进非活跃历史）。
- 不修改 [AGENTS.md](../../../AGENTS.md) 划定的受保护路径（`.github/workflows/release.yml`、`packaging/aur/`、`docs/releases/` 历史文件、`.agent/`、`LICENSE`、`gschemas.compiled` 等）；AUR `PKGBUILD` 中可选依赖 `satty` 的清理留待后续发版经用户明确授权时处理。
- 不破坏会话 D-Bus 服务名/路径/接口名、扩展 UUID、GSettings Schema ID、PNG `psCL` 私有块格式及缓存目录权限约定。

## Capabilities

### New Capabilities

- `inline-annotation`: 规范 GNOME Shell 扩展内无窗口原地标注的核心能力，涵盖 8 大标注工具、二级属性条与偏好持久化、图元绝对坐标解耦与再编辑、撤销/重做、快捷键与滚轮调参、分级防误触、IBus/Fcitx5 无窗口原位文字输入、物理分辨率所见即所得 PNG 合成，以及区域截图、已有桌面贴图与滚动长截图三大入口的画布呈现与输出交付行为。

### Modified Capabilities

- `satty-annotation-flow`: 废止基于外部 `satty` 进程的标注回流与强制贴图规格，由新能力 `inline-annotation` 全面接管全部标注入口与精确交付行为。

## Impact

- **GNOME Shell 扩展（`extensions/pinshot@dgxz99/`）**：
  - 新增纯 JS 核心引擎、Cairo 渲染合成器、Fcitx5 D-Bus 输入法桥接器、通用内置标注画布/工具条组件与对应 SVG 符号图标。
  - 修改 `regionSelector.js`、`screenshot.js`、`dbusService.js`、`longshot.js`、`pinManager.js`、`contextMenu.js`、`selectionShortcuts.js`、`shortcutActions.js`、`prefs.js`、`stylesheet.css` 与 GSettings XML Schema（新增样式偏好持久化键；保留旧键兼容或安全处理）。
- **Rust Core & CLI（`crates/pinshot-core/`、`crates/pinshot-cli/`）**：
  - 删除 `crates/pinshot-core/src/annotate.rs` 及 `lib.rs` 导出。
  - 修改 `dbus_client.rs`（增量新增 `edit_image` 调用）、`capture.rs`（适配区域与长截图动作语义）、`main.rs`（移除 Satty 调用，接入内置编辑回流，保持 `capture-edit` 兼容入口，替换 `internal edit-satty` 为内部贴图编辑入口）。
- **测试与校验（`tests/` & Cargo tests）**：
  - 新增覆盖标注状态机、图元几何/命中/缩放、撤销重做、坐标裁剪、分级取消与快捷键冲突的 `node:test` 单测；
  - 更新 Rust CLI/Core 单测（覆盖 `EditImage` 回流、已有贴图原地更新/取消、长截图标注精确交付、`capture-edit` 兼容行为）；
  - 全量通过默认与 `--all-features` 双配置构建/Clippy/单测、扩展 ESM 语法校验、GSettings `--strict` 校验与真实 GNOME 51 Wayland 实机验收。
- **外部依赖与文档**：运行期不再需要 `satty`；同步更新 `README.md`、`README.zh-CN.md` 及 `openspec/config.yaml` 中对 Satty 的现状描述。
