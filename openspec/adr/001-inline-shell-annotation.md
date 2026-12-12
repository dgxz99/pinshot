# ADR-001：移除 Satty，采用 GNOME Shell 扩展内无窗口原地标注架构

- **状态**：已落地实施（对应 OpenSpec 变更 `inline-shell-annotation`）
- **日期**：2026-12-12
- **关联资产**：[openspec/config.yaml](../config.yaml)、[openspec/specs/pin-sizing/spec.md](../specs/pin-sizing/spec.md)、[openspec/specs/inline-annotation/spec.md](../specs/inline-annotation/spec.md)（已替代原 Satty 标注规格并归档于 `openspec/changes/archive/2026-12-13-inline-shell-annotation/`）

## 背景与问题

当前 Pinshot 依赖外部可选进程 `satty` 承接 3 个标注入口（区域截图框选、已有桌面贴图二次标注、滚动长截图完结标注）。在实际使用中存在明显体验与架构割裂：

1. **窗口跳闪与脱离原位**：选区结束后需释放模态并拉起独立的 GTK4/Satty 窗口，无法像 Snipaste / PixPin 那样在框选松手后原地直接标注，也无法在标注期间继续微调选区边界。
2. **外部依赖与回流耦合**：需维护 `satty` 命令行参数兼容、临时文件回流判定与缺失依赖提示，增加跨发行版打包和使用门槛。

本次决策旨在确立 Pinshot 彻底移除 `satty`、全面实现 PixPin / Snipaste 风格**无窗口原地标注**的长期技术路线与边界。

## 核心决策

### 1. 交互载体：全程 GNOME Shell 扩展非窗口场景节点（零独立窗口、零 GTK4 运行时）

- **区域截图**：直接在 `RegionSelector`（挂载于 `Main.layoutManager.uiGroup` 的模态冻结层）内叠加矢量标注画布与工具条，实现框选松手后零延迟、零闪烁原地标注，且标注期间选区外缘 8 个手柄始终可调。
- **已有桌面贴图**：右键「标注编辑」或选中按 `E` 时，优先在贴图当前桌面原位（迷你态先展开、超工作区时自动适屏居中）叠加同一套标注画布与工具条原地编辑；支持滚轮缩放与空格/中键拖拽平移。
- **滚动长截图**：录完后优先贴合原录制区域位置展开同一套内置标注画布，支持滚轮缩放与拖拽平移浏览全长，确认贴图时保持当前画布位置与缩放原位无缝落定。
- **彻底移除 Satty**：一次性移除 `crates/pinshot-core/src/annotate.rs` 及所有 Satty 外部调用，不再保留双轨兜底。

### 2. 渲染与高清合成：GJS Cairo + PangoCairo 一体化管线

- 预览层（`St.DrawingArea`）与物理像素导出（`Cairo.ImageSurface` + `cr.scale(scale, scale)` + `PangoCairo`）复用同一套纯函数绘制逻辑，保证 100% 所见即所得，同时避免在 Rust 侧引入 Cairo / Skia / HarfBuzz / GTK4 依赖。
- 马赛克与模糊通过离屏底图降采样配合 `Cairo.Filter.NEAREST`（像素马赛克）与 `Cairo.Filter.BILINEAR`（平滑模糊）实现；荧光笔使用 `Cairo.Operator.MULTIPLY`。本机 1920×1080 基准实测：读取 PNG 约 `8.7 ms`、马赛克底图约 `6.5 ms`、模糊底图约 `3.5 ms`、写出 PNG 约 `40.5 ms`。
- 图元状态机、坐标变换、命中测试、端点缩放与撤销/重做栈抽离为无 Shell 依赖的纯 JS 模块，通过 `node --test` 覆盖核心逻辑测试，降低 GNOME Wayland 扩展调试成本。

### 3. 中文文字标注 IME 策略：纯 Shell 无窗口原位输入（零 GTK4 浮窗）

为彻底避免在标注过程中弹出任何 Wayland 窗口，文字工具在 GNOME Shell 内部原位完成文本与候选词交互：

- **IBus 环境**：直接走 GNOME Shell 原生 `St.Entry` / `Clutter.Text` 的内置 IBus 输入管线，无窗口原位直输。
- **Fcitx5 环境**：GNOME Shell 模态层原生输入框不直连 Fcitx5；扩展通过已连接的 `Gio.DBus.session` 直接对接 Fcitx5 内置的 `dbusfrontend`（`org.fcitx.Fcitx5` / `InputContext1`），声明 `ClientSideInputPanel`（`1ULL << 39`）与 `Preedit` 能力位：
  - 将 `RegionSelector` 截获的键盘事件通过 `ProcessKeyEvent` 转发给 Fcitx5；
  - 接收 `UpdateFormattedPreedit` 在画布落点原地绘制组词态；
  - 接收 `UpdateClientSideUI` 在 `uiGroup` 顶层用原生 `St.BoxLayout` 于光标下方绘制无窗口候选词浮条（若用户启用了 `kimpanel` 等 Shell 级面板，则自然沿用其无窗口面板）；
  - 接收 `CommitString` 将文本写入当前文字图元。
- **前置验证门禁**：正式立项编码前，将此 Fcitx5 D-Bus 原位输入链路作为第 0 步最小原型实机验证项，验证普通拼音与 RIME 等引擎的按键转发、候选词显示、翻页及与快捷键共存表现。

### 4. 首版功能边界、交互契约与前后端分工

- **工具集（8 项）**：矩形（空心/实心）、椭圆（空心/实心）、箭头/线条（细尾锥形箭头、常规实心箭头、直线、虚线）、画笔、荧光笔、马赛克（像素化 / 平滑模糊 × 拉框矩形 / 自由涂抹）、文字、序号标记（自动递增，支持实心/空心）。
- **工具条与快捷键**：
  - 框选松手直接展示完整主工具条（`8 工具 | 撤销/重做 | 长图/GIF | 贴图/保存/取消/复制`），选中工具时紧贴外侧展开图标化无语言耦合的二级属性条（工具样式图标、各工具独立线宽/字号/粒度步进、8 组预设色块与纯 Shell 无窗口 HSV 自定义取色器及 11×11 像素吸管）；原 `pinshot capture-edit` 保留为向后兼容入口（进入框选并默认预激活上次标注工具、回车默认贴图）。
  - 顶部数字键 `1`–`8` 切换工具（与现有 `selectionShortcuts.js` 字母/`F1–F12` 快捷键正交零冲突）；选区锁定且激活工具时滚轮直接调当前工具独立线宽/字号/马赛克粒度；通过 GSettings 持久化记忆上次样式偏好与最近自定义色。
- **图元再编辑与坐标解耦**：
  - 所有图元按冻结画布绝对逻辑坐标存储；标注期间拖动选区 8 个手柄扩缩裁剪范围时，图元严格贴合原像素不漂移，出界部分自动裁剪。
  - 点击已有图元可选中移动、实时改样式、按 `Delete`/`Backspace` 删除；矩形/椭圆/箭头/矩形马赛克支持拖角点或端点手柄缩放调向，悬停与拖拽时同步切换抓取/缩放/端点指针样式；文字支持双击重编。
  - `Esc` / 右键分级防误触：无标注且未激活工具时一步秒退；标注/选中/绘制/输文字态逐层退回，画布已有标注时 `Esc` 需二次确认防误丢。
- **输出语义**：区域截图与长截图标注按用户实际触发的动作精确交付（复制即仅复制、贴图即原位贴图并复制、保存即仅保存）；已有贴图标注确认后原地替换贴图（旧图入历史、重跑 OCR）并同步带 `psCL` 写入剪贴板。
- **D-Bus `Frontend1` 向后兼容分工**：
  - 区域截图沿用现有 `ChooseCapture` 契约，扩展将合成后的最终物理像素 PNG 写入原有 `output_fd`。
  - 已有贴图与长截图标注在 `Frontend1` 上增量新增通用编辑方法（如 `EditImage`），扩展仅负责交互与高清 PNG 合成回流；Rust CLI/Core 继续统一负责 `PinStore` 原子存储（`0700`/`0600`）、`psCL` 写入、剪贴板、自动保存、通知与离线 OCR。
- **首版 Non-Goals**：不做聚光灯、放大镜、局部橡皮擦、独立旋转裁剪，不做贴图贴出后的持久化可编辑矢量图层；受保护打包文件（如 `packaging/aur/` 中 `satty` 依赖声明）不在常规功能开发中擅自修改，需在发版授权时同步清理。

## 被否决的备选方案与原因

### 备选 A：内置独立 GTK4 标注器窗口（替代 Satty）

**否决原因**：在 GNOME Wayland 下，任何 GTK4 进程均受限于标准 `xdg_toplevel` 窗口模型，存在无法绕开的平台硬伤，无法实现 PixPin / Snipaste 式的无窗口原地体验：

1. **客户端禁止自定全局屏幕坐标**：Wayland 刻意隐藏全局坐标系，且 GNOME Mutter 不支持 `wlr-layer-shell`，GTK4 窗口无法自行精准贴合用户刚框选的 `(x, y)` 选区位置。
2. **跨多显示器割裂**：单个 `xdg_toplevel` 全屏窗口仅能绑定单块显示器，无法像 `uiGroup` 那样在多屏统一冻结画布上无缝选区与原地切换。
3. **窗口语义与焦点切换副作用**：即使无边框，仍存在进程冷启动、窗口创建/聚焦动画、顶栏遮挡与任务列表语义，无法实现「框选完原地不动直接画 + 随时拖手柄重调选区」。
4. **依赖膨胀**：将迫使 Rust CLI 或打包体系新增 GTK4 运行时与构建耦合。

### 备选 B：主画布用 Shell 扩展，仅文字标注弹出极简 GTK4 输入气泡

**否决原因**：GTK4 输入气泡本质上仍是独立 Wayland `xdg_toplevel` 窗口，同样存在坐标不可控（需 Compositor 侧拦截 `window-created` 强行 `move_frame` 搬移）、必须临时释放 Shell 模态焦点、进程启动闪动与风格割裂等问题，违背 Pinshot 全程无窗口的设计哲学。相比之下，通过 Fcitx5 原生 D-Bus `InputContext1` + `ClientSideInputPanel` 在 `uiGroup` 内自绘候选词条可以做到真正的零窗口闭环。

### 备选 C：GJS 预览 + Rust 独立渲染导出（如 `tiny-skia`）

**否决原因**：双端分别维护绘制与字体排版逻辑，极易在多行中文折行、字号度量、箭头尖角与半透明叠加处产生“预览与成图不一致”的偏差，且增加 Rust 编译体积与字体/排版系统依赖；实测 GJS 原生 Cairo/PangoCairo 在 1080p 下合成耗时仅数十毫秒，已完全满足性能要求。

## 影响与后续行动

- **正面影响**：彻底消除 `satty` 外部依赖；在 GNOME Wayland 上达成与 PixPin / Snipaste 同级的零闪烁无窗口原地框选与标注体验；保持现有 Rust 架构与 D-Bus `Frontend1` 兼容性。
- **风险与缓解**：
  - GNOME Shell 扩展代码修改需注销重登录生效 → 通过将核心状态机与命中算法彻底抽离为纯 JS 模块并配套 `node --test` 单测，把真机验证压缩到最小 UI/IME 胶水层。
  - Fcitx5 D-Bus 协议在不同输入法引擎（如拼音、RIME）或 `kimpanel` 共存场景下可能存在事件掩码与焦点状态差异 → 正式编码前必须先跑通第 0 步最小原型实机验证；同时保留剪贴板粘贴纯文本作为基础兜底。
- **后续立项路径**：准备进入正式开发时，使用 `/openspec-propose`（指定 `vibe-full` Schema）基于本 ADR 生成完整提案、规格、设计与分批任务。
