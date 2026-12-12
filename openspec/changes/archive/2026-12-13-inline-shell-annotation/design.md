# Design

## Context

Pinshot 采用「GNOME Shell 50 / 51 扩展前端（GJS ESM）+ 按需运行的 Rust CLI/Core + 会话 D-Bus `Frontend1`」分离架构。当前代码与环境关键约束如下：

- **图形与窗口模型**：GNOME Wayland 不支持 `wlr-layer-shell`，且禁止普通客户端窗口设置全局屏幕坐标；只有挂载在 `Main.layoutManager.uiGroup` 的 Shell 场景节点能跨多显示器呈现统一冻结画布与无窗口浮层。扩展已使用 `St.DrawingArea` 与 `St.ImageContent`（GNOME 51 已移除 `Clutter.Image`）。
- **已实测渲染基线**：本机 GNOME Shell 51.2 / GJS 1.90.2 原生提供 `Cairo.ImageSurface`、`Cairo.Filter.NEAREST`、`Cairo.Filter.BILINEAR`、`Cairo.Operator.MULTIPLY`、`PangoCairo` 与 `writeToPNG`；`1920×1080` 画布下 PNG 读取约 `8.7 ms`、马赛克底图约 `6.5 ms`、模糊底图约 `3.5 ms`、PNG 写出约 `40.5 ms`。
- **现有入口与共享组件**：`RegionSelector` 当前同时被区域截图（`screenshot.js`）与长截图/GIF 选区（`longshot.js`）复用；`OUTPUT_ACTIONS` 被区域截图与长截图 HUD 共用；`computeCropPixelRect`（`pinGeometry.js`）与 `contentBoxFromActor` 定义了 `pin-sizing` 规格的精确物理裁剪与贴图内容区坐标。
- **输入法环境**：本机及大量 Linux 中文用户使用 `fcitx5`（`libdbusfrontend.so` 提供 `org.fcitx.Fcitx5` Session D-Bus 服务与 `ClientSideInputPanel = 1ULL << 39` 协议），而 GNOME Shell 模态层原生 `St.Entry` 仅直连 IBus。
- **外部契约与约束**：保持 `Frontend1` 既有方法向后兼容；D-Bus fd 传输 PNG 须使用 `Gio.MemoryInputStream.new_from_bytes() + splice_async()`；扩展修改需重登 GNOME Wayland 生效，故核心状态机必须与 GNOME Shell 解耦以便在 Node.js 中离线单测；不得修改受保护打包文件。

## Goals / Non-Goals

**Goals:**
- 以深模块和窄接口构建纯 JS 标注引擎、统一 Cairo/PangoCairo 渲染合成管线、零窗口 IBus/Fcitx5 文字输入控制器及可复用内置画布，彻底取代外部 `satty`。
- 区域截图零标注时保持原 `Shell.Screenshot.composite_to_stream` 零额外开销快速路径；有标注时按物理分辨率所见即所得合成且严格遵守 `pin-sizing` 边界精度。
- 复用同一套标注引擎、渲染器、工具条与输入法控制器服务于区域截图、已有桌面贴图与滚动长截图三大入口，且不影响长截图/GIF 初始纯框选模式。
- 保持 `Frontend1` 既有 D-Bus 契约向后兼容，Rust 侧不引入任何图形/字体/GUI 新依赖。

**Non-Goals:**
- 不为标注功能引入任何独立 GTK4/Rust 窗口或常驻守护进程。
- 不在 Rust 侧重复实现矢量绘制或文本排版渲染逻辑。
- 不实现聚光灯、放大镜、局部橡皮擦、旋转裁剪或贴图持久化矢量图层。
- 不改动 `packaging/aur/`、`.github/workflows/release.yml` 等受保护文件。

## Module Boundaries & Deep Design

系统按「纯逻辑引擎（Node 可测）→ Cairo 统一渲染 → 无窗口 IME 桥接 → Shell 场景集成 → D-Bus & Rust 交付」五层单向依赖组织，避免浅包装层：

```text
[Rust CLI/Core] ──(D-Bus Frontend1: ChooseCapture / EditImage)──▶ [dbusService.js]
                                                                       │
                          ┌────────────────────┬───────────────────────┘
                          ▼                    ▼
              [screenshot.js]          [imageAnnotator.js]
              (RegionSelector)         (贴图原位 / 长图缩放平移)
                      │                        │
                      └───────────┬────────────┘
                                  ▼
      ┌───────────────────────────┼───────────────────────────┐
      ▼                           ▼                           ▼
[annotationToolbar.js]  [annotationRenderer.js]   [annotationTextInput.js]
(主条+图标二级条+取色器)  (Cairo预览/高清合成/马赛克)  (Fcitx5 D-Bus自绘 / IBus原生)
      │                           │                           │
      ▼                           │                           ▼
[annotationColorPicker.js]        │                   [fcitx5Protocol.js]
(HSV弹层+11×11像素吸管)           │                   (协议映射+文本缓冲)
      │                           │                           │
      └───────────────────────────┼───────────────────────────┘
                                  ▼
 [annotationEngine.js] + [annotationViewport.js] + [annotationColor.js] (纯 JS，零 gi:// 依赖)
```

### 1. 纯逻辑深模块（零 `gi://` 依赖，全部纳入 `node --test`）

- **`extensions/pinshot@dgxz99/annotationEngine.js`（核心标注引擎）**
  - **内部封装**：图元文档列表（统一按**源图/冻结画布绝对逻辑坐标**存储）、自动递增序号分配（与撤销重做同步回滚）、工具状态机（`idle` / `drawing` / `selected` / `moving` / `resizing` / `editing-text`）、样式状态与偏好序列化、几何命中测试（点到矩形/椭圆/箭头线段/多段线/文字框/序号圆盘距离与角点/端点手柄拾取）、不可变快照撤销重做栈、快捷键/滚轮/`Esc`/右键分级防误触裁决。
  - **窄接口**：
    - 工具与样式：`setTool(toolId)`、`toggleTool(toolId)`、`updateStyle(patch)`、`adjustSizeByWheel(step)`、`exportPreferences()` / `loadPreferences(raw)`
    - 指针交互：`pointerDown(point, opts)`、`pointerMove(point)`、`pointerUp(point)`、`doubleClick(point)`
    - 文本图元：`beginText(point)`、`beginEditText(itemId)`、`commitText(text)`、`cancelText()`
    - 编排与防误触：`undo()`、`redo()`、`deleteSelected()`、`handleKey(keyEvt, ctx)`、`handleEscape()`、`handleSecondaryClick()`
    - 渲染投影：`getRenderScene()`（返回有序图元、活动草稿、选中框与可拖手柄描述，及 `hasAnnotations` / `canUndo` / `canRedo` 状态）
- **`extensions/pinshot@dgxz99/annotationViewport.js`（视口与浮条几何模块）**
  - **内部封装**：已有贴图原位/超工作区适屏居中矩形推导、长截图原位锚定适屏初始化、围绕指针点的缩放计算（`zoomAroundPoint`）、拖拽平移边界钳制、屏幕逻辑坐标 ↔ 图像逻辑坐标双向转换、二级属性条/自定义取色弹层与 11×11 吸管放大镜在当前显示器边界内的防越界布局算法。
  - **窄接口**：`computeInitialViewport(...)`、`zoomViewportAround(...)`、`panViewport(...)`、`screenToImage(...)`、`imageToScreen(...)`、`secondaryBarPosition(...)`、`colorPopoverPosition(...)`、`eyedropperLoupePosition(...)`。
- **`extensions/pinshot@dgxz99/annotationColor.js` & `fcitx5Protocol.js`（颜色采样与 Fcitx5 协议纯逻辑模块）**
  - `annotationColor.js`：HEX/RGB/HSV 转换、亮度对比度判定、最近自定义色去重，以及 `samplePixbufColor` / `samplePixbufGrid` 像素采样纯函数。
  - `fcitx5Protocol.js`：Fcitx5 能力位编码、Clutter 按键事件映射、`UpdateFormattedPreedit`/`UpdateClientSideUI` 载荷归一化与 `InlineTextBuffer` 多行编辑缓冲。
- **`extensions/pinshot@dgxz99/selectionShortcuts.js`（动作清单演进）**
  - 将 `CAPTURE_OUTPUT_ACTIONS`（`pin / save / cancel / copy`）与 `LONGSHOT_OUTPUT_ACTIONS`（`edit / pin / save / cancel / copy`）解耦；`SELECTION_ACTIONS` 保留 `selection-pin` 与 `selection-copy`，确保数字键 `1`–`8` 与字母/`F1–F12` 动作键完全正交。

### 2. Cairo/PangoCairo 统一渲染与物理合成模块

- **`extensions/pinshot@dgxz99/annotationRenderer.js`**
  - **核心不变式（WYSIWYG + 物理像素零偏差）**：
    - 屏幕预览：在 `St.DrawingArea` 的 `repaint` 回调中，按视口变换矩阵（区域截图为 `translate(0, 0)` 并 `clip` 到当前选区 `rect`；`imageAnnotator` 为 `translate(vx, vy); scale(zoom, zoom)` 并 `clip` 到图像内容矩形）调用 `paintScene(cr, scene, mosaicCache, renderOpts)`。
    - 物理像素高清导出：
      - 区域截图：用 `computeCropPixelRect(rect, scale, texW, texH)` 计算精确物理裁剪框 `crop`，通过 `Shell.Screenshot.composite_to_stream` 取出物理裁剪 PNG 加载为底图 `Cairo.ImageSurface(crop.width, crop.height)`，随后执行 `cr.translate(-crop.left, -crop.top); cr.scale(scale, scale)` 调用同一 `paintScene` 渲染全部图元并 `writeToPNG` 经 `Gio.MemoryInputStream` + `splice_async` 写入 `output_fd`。**若画布无任何图元，直接走原 `composite_to_stream` 零开销直通路径。**
      - 已有贴图 / 长截图：直接从源 PNG 加载完整物理分辨率 `Cairo.ImageSurface(pxW, pxH)`，设 `cr.scale(sourceScale, sourceScale)`（与逻辑图像坐标系一一对应），调用同一 `paintScene` 后写出 PNG 到 `output_fd`。
  - **马赛克与模糊缓存（`MosaicAssetCache`）**：
    - 延迟初始化，仅在首次绘制或导出马赛克/模糊图元时构建；
    - 像素马赛克：将底图按块大小降采样至小 `ImageSurface`，绘制时 `cr.clip()` 目标矩形或圆头路径并用 `Cairo.Filter.NEAREST` 贴图；
    - 平滑模糊：将底图做两级降采样，绘制时 `cr.clip()` 并用 `Cairo.Filter.BILINEAR` 贴图；
    - 会话结束时显式清理所有离屏 `Cairo.ImageSurface` 引用。

### 3. 全程无窗口文字输入与 IME 桥接模块

- **`extensions/pinshot@dgxz99/annotationTextInput.js`**
  - **窄接口**：`start(anchorScreenPos, initialText, style, callbacks)`、`handleKeyEvent(clutterEvent)`、`isActive()`、`commit()`、`cancel()`、`destroy()`。
  - **双轨零窗口策略**：
    1. **Fcitx5 原生 D-Bus 通道（优先探测）**：检测 Session Bus 存在 `org.fcitx.Fcitx5` 拥有者时，经 `org.fcitx.Fcitx.InputMethod1.CreateInputContext` 创建 `InputContext1` 并设置 `Preedit | FormattedPreedit | ClientSideInputPanel` 能力位（`1ULL << 39` 等）：
       - `handleKeyEvent` 将 `Clutter.EventType.KEY_PRESS` / `KEY_RELEASE` 的 `keyval`、`keycode`、`state` 转发给 `ProcessKeyEvent`；
       - 监听 `UpdateFormattedPreedit` 与 `CommitString` 实时更新落点文字与组词下划线；
       - 监听 `UpdateClientSideUI` 在 `uiGroup` 顶层渲染光标跟随的 `St.BoxLayout` 无窗口候选词面板（显示编号、高亮项、辅助行与翻页提示，底部越界自动翻到上方；若环境已启用 `kimpanel` 接管候选窗则自绘面板保持隐藏）；
       - 编辑结束或异常销毁时必然调用 `DestroyIC`、解绑信号并销毁候选条。
    2. **IBus / 原生回退通道**：无 Fcitx5 或 D-Bus 不可用时，在落点原地挂载无边框透明 `St.Entry`（样式匹配当前字号与颜色），直走 GNOME Shell 内置 IBus 输入法与 `Ctrl+V` 纯文本粘贴。
  - **通用编辑规则**：文本编辑态拦截全部单字母与数字键防止触发画布快捷键；`Enter` 换行、`Ctrl+Enter` 或点击画布外空白落定、`Esc` 取消当前输入（编辑既有文字时还原旧文本）。

### 4. Shell 交互层与三入口集成

- **`extensions/pinshot@dgxz99/annotationToolbar.js` & `annotationColorPicker.js`**：封装 8 工具按钮区、撤销/重做按钮、全图标化二级属性浮条（样式图标、各工具独立线宽/字号步进、8 组预设色块与彩虹色轮入口）、纯 Shell 无窗口 HSV 取色弹层（含 11×11 像素放大镜吸管与最近自定义色）及防误触轻提示气泡；新增配套单色 SVG 符号图标于 `extensions/pinshot@dgxz99/icons/`。
- **`extensions/pinshot@dgxz99/regionSelector.js`**：通过可选配置 `annotation: {enabled, initialTool, settings}` 启用原地标注模式（默认关闭以保持 `longshot.js` / GIF 初始框选零耦合）：
  - 在选区遮罩与手柄层之间叠加 `St.DrawingArea`；
  - 选区锁定后显示合并主工具条与按需展开的二级属性条（长截图方向二级菜单采用横向图标布局）；
  - 选区外缘 8 个手柄始终可命中；框内指针在未激活工具时移动选区，激活工具或命中图元时交给 `AnnotationEngine` 并随悬停/拖拽切换抓取、缩放与端点指针；点击「贴图」时经 `PinManager` 托管无缝过渡层实现零闪烁原位转贴图；
  - 保留 `pinshot capture-edit` 语义：当 `defaultAction === 'edit'` 时在 `screenshot.js` 中自动转为 `defaultAction: 'pin'` 并设置 `initialTool` 为上次使用工具（默认箭头）。
- **`extensions/pinshot@dgxz99/imageAnnotator.js`**：复用全部标注子模块实现已有贴图与长截图的无窗口模态编辑画布：
  - `mode === 'pin'`：向 `PinManager` 查询 `pin.getEditAnchor()`（通过 `contentBoxFromActor` 取得不含边框的内容区矩形），编辑期间临时隐藏原贴图、原位铺开画布（迷你态先按 100% 展开，超工作区适屏居中），确认后经无缝过渡层衔接 `UpdatePin` 原地替换，取消时恢复原贴图显示。
  - `mode === 'longshot'`：优先贴合 `options.anchor_rect` 原始录制区域位置适屏展开拼接长图（不强行居中），支持滚轮缩放与空格/中键拖拽平移，工具条提供「贴图 / 保存 / 取消 / 复制」，确认贴图时通过 `overrideGeometry` 保持当前位置与缩放原位无缝落定。

### 5. D-Bus 增量契约与 Rust CLI/Core 对接

- **D-Bus `Frontend1` 增量方法（向后兼容）**：
  - 保留既有 `ChooseCapture` 等全部方法签名不变。
  - 新增方法：
    ```xml
    <method name="EditImage">
      <arg type="s" direction="in" name="input_path"/>
      <arg type="h" direction="in" name="output_fd"/>
      <arg type="s" direction="in" name="options_json"/>
      <arg type="s" direction="out" name="action"/>
    </method>
    ```
    - `input_path`：待标注源 PNG 路径（已有贴图传 `record.image_path`；长截图由 CLI 写至权限 `0600` 的临时文件并在返回后清理）。
    - `options_json`：`{"mode": "pin" | "longshot", "pin_id"?: string, "source_scale": number, "anchor_rect"?: [i32; 4]}`。
    - 返回 `action`：`""`（取消）、`"apply"` / `"copy"`（贴图确认）、`"pin"` / `"copy"` / `"save"`（长截图交付）。
- **Rust Core / CLI 清理与重构**：
  - 删除 `crates/pinshot-core/src/annotate.rs` 与 `lib.rs` 导出；
  - `dbus_client.rs` 新增 `edit_image(&self, input_path: &Path, output: &File, options_json: &str) -> Result<String>`，遇到旧扩展 `UnknownMethod` 时返回“请更新 GNOME Shell 扩展并重新登录”的明确提示；
  - `main.rs`：
    - `InternalCommands::EditSatty { id }` 替换为 `InternalCommands::EditPin { id }`；`contextMenu.js` 文案更新为「标注编辑」并调用 `['internal', 'edit-pin', pin.id]`，`pinManager.js` 按 `E` 同步切换；
    - 区域截图 `capture-edit` 调用 `ChooseCapture(..., "edit", ...)` 后，前端直接返回用户最终选择的 `copy` / `pin` / `save` 及已合成 PNG，CLI 按 `deliver_capture` 精确交付；
    - 长截图选择 `ScreenshotAction::Edit` 时调用 `frontend.edit_image`（`mode: "longshot"`），返回非空动作后交由 `deliver_capture` 按实际返回动作精确交付（不再强制贴图）；
    - 已有贴图编辑调用 `frontend.edit_image`（`mode: "pin"`），确认后走原有 `PinStore::replace_entry_image` + `UpdatePin` + 带 `psCL` 写剪贴板（取消时原图、历史与剪贴板均不动）。

## Test Seams

所有核心逻辑均从公共边界（Seam）测试，避免耦合内部私有字段：

- **`AnnotationEngine` 公共交互接缝（`tests/annotationEngine.test.mjs`）**：通过 `setTool`、`pointerDown/Move/Up`、`doubleClick`、`commitText`、`undo/redo`、`deleteSelected`、`adjustSizeByWheel`、`getCursorHint`、`handleKey`、`handleEscape`、`handleSecondaryClick` 与 `getRenderScene` 验证 8 工具与独立线宽、序号空心/实心与联动、箭头 4 样式、命中与角点缩放、光标提示、撤销重做、绝对坐标不随选区移动漂移、数字键与字母动作键正交、分级防误触以及偏好 JSON 序列化/反序列化与旧版迁移容错。
- **`AnnotationViewport` 几何接缝（`tests/annotationViewport.test.mjs`）**：验证普通贴图原位对齐、迷你态展开、超工作区适屏居中、长截图原位锚定与围绕指针滚轮缩放、平移夹紧、屏幕↔图像坐标往返精度，以及二级属性条、自定义颜色弹层与吸管放大镜在屏幕四边角落的防越界防遮挡定位。
- **`AnnotationColor` 与 `Fcitx5Protocol` 接缝（`tests/annotationColor.test.mjs`、`tests/fcitx5Protocol.test.mjs`）**：验证 HEX/RGB/HSV 转换、亮度对比度、最近自定义色去重、像素缓冲区网格采样越界保护，以及 Fcitx5 能力位、按键映射、候选列表归一化与多行文本编辑缓冲。
- **`selectionShortcuts` 动作清单接缝（`tests/selection-shortcuts.test.mjs`）**：验证区域截图与长截图输出动作分离、移除 `selection-edit` 后无冲突检测回归，以及数字键不落入字母动作键解析范围。
- **Cairo 渲染与合成离线验证接缝（GJS 测试脚本）**：在无 GNOME Shell 会话的 `gjs -m` 环境中直接构造 `AnnotationEngine` 场景并调用 `annotationRenderer.js` 输出物理分辨率 PNG，验证 1.25x/1.5x/2x 分数缩放下尺寸严格等于 `computeCropPixelRect`、马赛克/模糊区域像素变化与透明荧光笔叠色行为。
- **Fcitx5 D-Bus 零窗口原位输入接缝（第 0 步实机原型 + 协议单测）**：将 Fcitx5 协议事件转换与候选列表状态归一化抽为纯 JS 辅助函数做单测，并在真实 GNOME 51 + Fcitx5 会话中通过最小原型脚本实机验证按键转发、拼音/RIME 组词、`UpdateClientSideUI` 候选词展示与 `DestroyIC` 清理。
- **Rust CLI 交付与回流接缝（`crates/pinshot-cli/src/main.rs` 与 `crates/pinshot-core/src/capture.rs` 单测）**：通过依赖注入的回调接缝（延续现有 `deliver_edited_*` / `apply_existing_pin_edit_with` 风格）验证长截图标注精确交付（`copy`/`pin`/`save`/取消）、已有贴图原地替换与取消不变、`EditImage` 错误透传，以及全双配置 `cargo clippy` / `cargo test`。

## Decisions & Trade-offs

- **决策**：全程采用 GNOME Shell 扩展非窗口层（`uiGroup`）实现画布、工具条与输入法候选条，彻底移除 Satty（备选：独立 GTK4 窗口或仅文字用 GTK4 浮窗气泡——因 GNOME Wayland 禁止 `xdg_toplevel` 自定全局坐标且无 `wlr-layer-shell`，均会导致跳窗、跨屏割裂或焦点闪烁，已否决，详见 [ADR-001](../../adr/001-inline-shell-annotation.md)）。
- **决策**：预览与导出共用一套 GJS Cairo/PangoCairo 渲染代码（备选：GJS 预览 + Rust `tiny-skia` 合成——双端维护易导致文字折行与矢量样式偏差且增加 Rust 依赖，且已实测 1080p Cairo 读写与马赛克/模糊合计约 50ms，完全可控）。
- **决策**：单键 JSON（`annotation-preferences`）持久化标注样式偏好（备选：为每个工具的颜色/粗细/字号建十余个独立 GSettings 键——Schema 臃肿且后续扩工具需频繁变更 Schema；JSON 键在解析失败时自动安全回退默认值）。
- **决策**：`RegionSelector` 保持可配置开关（`annotation.enabled`）而非强行让长截图/GIF 初始框选耦合标注逻辑，降低回归风险。

**Risks & Mitigations:**
- `[Risk]` Fcitx5 `dbusfrontend` 在不同输入引擎（拼音/RIME）或与 `kimpanel` 共存时，硬件 keycode 偏移（XKB `+8`）或 modifier mask 与 Clutter 存在细微差异 → 将 Fcitx5 原位输入列为 **Batch 0 最小原型门禁**，在编写上层 UI 前先在真机 GNOME 51 + Fcitx5 验证通透；同时内置 `St.Entry` 回退与剪贴板纯文本粘贴兜底。
- `[Risk]` 区域截图高分屏合成时若在逻辑尺寸与物理尺寸间多次四舍五入，可能违反 `pin-sizing` 的 1 像素精度约束 → 统一以 `computeCropPixelRect` 作为唯一物理像素事实源，导出时使用单一变换矩阵 `translate(-crop.left, -crop.top); scale(scale, scale)` 渲染。
- `[Risk]` 标注画布引入较多离屏 `Cairo.ImageSurface` 与 D-Bus / stage 信号监听，异常退出或锁屏时易引发 GNOME Shell 内存泄漏或模态卡死 → 严格沿用现有 `monitors-changed`、`sessionMode.isLocked`、调用方 D-Bus `watch` 与 `destroy` 统一回收模式，所有 `Cairo.ImageSurface`、Fcitx5 `InputContext1`（`DestroyIC`）和弹窗演员均在单点 `close()` 中幂等销毁。
- `[Risk]` 超长滚动截图（如 10000+ 像素高）一次性加载全尺寸预览或马赛克底图可能导致显存/内存峰值偏高 → 预览纹理遵守 `max_texture_edge_px` 适度降采样显示，离屏马赛克小图本就是高倍率缩小版本，最终物理分辨率合成仅在确认导出瞬间一次性执行并立刻释放 `ImageSurface`。

## Domain & ADR Check

- **Glossary 更新**：已将「贴图（`PinActor` / `PinRecord`）」、「图元（`AnnotationItem`）」、「无窗口原地标注（`Inline Annotation`）」与「来源缩放倍率（`source_scale` / `psCL`）」同步沉淀至 `openspec/glossary.md`。
- **ADR 沉淀**：本次核心架构拍板已完整沉淀于 [openspec/adr/001-inline-shell-annotation.md](../../adr/001-inline-shell-annotation.md)。

## Migration & Rollback

- **GSettings Schema 迁移**：
  - 新增 `annotation-preferences`（字符串，默认 `'{}'`）；移除已废弃的 `selection-edit` 键（dconf 中历史残留值会被安全忽略，不会导致 Schema 校验或读取报错）；保留 `pinshot-capture-edit` 全局快捷键键。
  - 安装或开发更新后运行 `glib-compile-schemas --strict extensions/pinshot@dgxz99/schemas` 并注销重登录 GNOME Wayland 生效。
- **D-Bus 与 CLI 版本过渡**：
  - `Frontend1` 原有方法全部保留；若用户仅升级了 Rust CLI 但尚未重登加载新版扩展，调用 `EditImage` 收到 `UnknownMethod` 时给出“请更新 GNOME Shell 扩展并重新登录”的清晰提示。
- **回滚策略**：
  - 变更集中于新增扩展模块与局部集成点，未改动 `PinStore` 磁盘索引格式或 `psCL` PNG 元数据格式；如需回滚，只需通过 Git 还原本次变更并重新编译安装 CLI 与编译 GSettings Schema 即可无损回到原版本。
