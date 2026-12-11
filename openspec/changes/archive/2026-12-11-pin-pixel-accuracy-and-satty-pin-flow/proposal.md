# Proposal

## Why

当前在分数缩放（如 1.25x）的 GNOME Wayland 环境下，贴图存在多处尺寸与像素精度偏差（`.pinshot-pin` 内边框挤压画面导致重采样发糊、裁剪向外取整叠加逻辑整数舍入、外部/无 `psCL` 图片默认按 `1.0` 放大，以及纹理上限误读 `monitor.scale`）。同时，框选直接进入 Satty 标注后仅复制到剪贴板而不会原地贴图，且用户在 Satty 中按复制/`Ctrl+C` 时不会触发文件回流，导致贴图无法更新并丢失 `psCL` 倍率。

## What Changes

- **贴图 1:1 像素还原与外扩边框布局**：
  - 将贴图边框与视觉描边从图像内容区剥离（外扩容器尺寸并抵消原位坐标偏移），确保 `_imageWidget` 严格按目标图像逻辑尺寸绘制，不再被 1px 边框压缩或触发不必要的线性重采样；OCR 划词命中与选区高亮同步以图像内容区坐标为准。
  - 改进 `screenshot.js` 在分数缩放下的选区像素裁剪取整策略（避免 `floor`/`ceil` 向外扩边带来的 `+1 px` 系统性偏差），并在 `pinActor.js` 中保留精确浮点基准逻辑尺寸（避免过早整数舍入），同时确保极小图片保持原始宽高比。
  - 修复 `pinActor.js` 计算纹理尺寸上限时误用 `monitor.scale` 的缺陷，改为读取 GNOME Shell 真实的显示器缩放倍率。
- **剪贴板与本地图片默认倍率策略**：
  - 将 GSettings `clipboard-image-device-pixels` 默认值从 `false` 调整为 `true`，使无 `psCL` 标记的外部图片在默认情况下按当前屏幕物理像素 1:1 清晰显示（保留首选项开关供用户关闭）。
  - 通过文件管理器复制本地 PNG 文件（`text/uri-list`）贴图时，优先读取文件内可能存在的 `psCL` 倍率块，缺失时再回退到剪贴板默认倍率。
- **Satty 标注回流与自动原位贴图**：
  - 调整 `annotate.rs` 调用 Satty 的参数（经实机验证 `--save-after-copy` 与 `--early-exit` 组合），使用户在 Satty 中按 `Enter`/点保存 **或** 点复制/`Ctrl+C` 均将标注后的 PNG 回流给 Pinshot 并退出；按 `Esc`/直接关闭仍视为取消。
  - 统一「框选 → Satty 标注」（含 `pinshot capture-edit` 及长截图完成后点击标注）的交付行为：标注完成后直接原位贴图（长截图居中适屏贴图）并同时将带 `psCL` 的标注图写入剪贴板，遵循自动保存与通知设置。
  - 统一「已有贴图 → Satty 标注」（右键菜单或 `E`）的交付行为：标注完成后原地更新贴图（保留位置、缩放、`source_scale`、历史备份与重跑 OCR），并同步将带 `psCL` 的标注结果写入剪贴板。

## Locked Decisions & Non-Goals

**Locked Decisions（已拍板约束，实施阶段不擅自改动）：**
- 框选进入 Satty 标注（含 `pinshot capture-edit`）完成后统一执行「原位贴图 + 写入带 `psCL` 的剪贴板」，不额外保留「框选标注后仅复制不贴图」的开关或分支选项。
- 已有贴图进入 Satty 标注完成后，在原地更新贴图的同时同步将带 `psCL` 的标注结果写入剪贴板。
- 两条 Satty 路径均须同时支持用户在 Satty 中通过 `Enter`/保存 **或** `Ctrl+C`/复制 触发回流，避免 Satty 绕过 Pinshot 写剪贴板而丢失 `psCL` 或回流更新。
- `clipboard-image-device-pixels` 默认值改为 `true`（默认物理像素 1:1），保留现有 GSettings 开关名称与用户自定义覆盖行为；本地 PNG 文件贴图优先读取 `psCL` 块。
- 不破坏现有会话 D-Bus `Frontend1` 契约、扩展 UUID、App ID / Schema ID、PNG `psCL` 私有块格式及 `~/.cache/pinshot/` 权限约定。

**Non-Goals（明确不做）：**
- 不改造 GNOME Shell `screenshot_stage_to_content()` 在混合多屏 DPI 下的底层合成机制（混缩多屏按最高倍率出图属于 Mutter 舞台截图约束，不在本次范围）。
- 不新增独立的「标注后仅复制」CLI 子命令、工具条按钮或首选项开关。
- 不修改已发布历史说明、`packaging/aur/`、`.github/workflows/release.yml` 等受保护路径。
- 不更改非原位贴图超工作区 75% 自动适屏与按 `0` 恢复 100% 的既有交互。

## Capabilities

### New Capabilities
- `pin-sizing`: 规范截图裁剪、贴图 1:1 像素尺寸还原、外扩边框与 OCR 坐标对齐、剪贴板/本地图片默认倍率解析及纹理上限计算行为。
- `satty-annotation-flow`: 规范框选标注与已有贴图标注的 Satty 回流触发（保存与复制）、原位贴图保持/更新及带 `psCL` 的剪贴板同步行为。

### Modified Capabilities
<!-- 当前 openspec/specs/ 尚无已归档能力，本次通过 New Capabilities 建立上述两项基线规格 -->

## Impact

- **Rust Core & CLI**：`crates/pinshot-core/src/annotate.rs`、`crates/pinshot-core/src/clipboard.rs`、`crates/pinshot-cli/src/main.rs` 及对应 Rust 单元测试（需验证默认特性与 `--all-features`）。
- **GNOME Shell 扩展**：`extensions/pinshot@dgxz99/screenshot.js`、`extensions/pinshot@dgxz99/pinActor.js`、`extensions/pinshot@dgxz99/stylesheet.css`、`extensions/pinshot@dgxz99/prefs.js`、`extensions/pinshot@dgxz99/schemas/io.github.dgxz99.pinshot.gschema.xml`，以及可抽离的纯几何计算模块与 `tests/*.mjs` 单测。
- **用户文档**：`README.md`、`README.zh-CN.md` 中关于 Satty 标注行为与剪贴板外部图片默认倍率的说明同步更新。
- **外部依赖验证点**：需在实施首个切片前对本机 `satty 0.23.0` 的 `--save-after-copy` / `--early-exit` 实测确认落盘与退出时序，避免提前退出丢失输出文件。
