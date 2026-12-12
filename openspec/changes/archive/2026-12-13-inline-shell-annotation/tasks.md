# Tasks

## Batch 1: Fcitx5 D-Bus 无窗口原位输入原型验证与文本输入控制器 [Depends: none] [Mode: TDD] [Scope: extensions/pinshot@dgxz99/fcitx5Protocol.js, extensions/pinshot@dgxz99/annotationTextInput.js, tests/fcitx5Protocol.test.mjs]

- [x] 1.1 按 TDD 落地纯 JS 模块 `extensions/pinshot@dgxz99/fcitx5Protocol.js`：实现 Fcitx5 能力位常量（`Preedit | FormattedPreedit | ClientSideInputPanel`）、Clutter 按键事件到 `ProcessKeyEvent` 参数映射、`UpdateClientSideUI` / `UpdateFormattedPreedit` 候选词与组词态归一化、以及多行文本缓冲区编辑逻辑（插入、退格、光标、换行、纯文本粘贴），并补齐 `tests/fcitx5Protocol.test.mjs`（验证：`node --test tests/fcitx5Protocol.test.mjs`）
- [x] 1.2 实现 `extensions/pinshot@dgxz99/annotationTextInput.js`（探测 Session D-Bus `org.fcitx.Fcitx5` 创建 `InputContext1`、转发按键、`uiGroup` 顶层光标跟随 `St.BoxLayout` 无窗口候选词面板、退出必调 `DestroyIC`；无 Fcitx5 时自动回退 GNOME Shell 原生透明 `St.Entry` 走 IBus 与粘贴；文本输入期间拦截单字母与数字快捷键），并执行第 0 步最小 GJS 探针脚本在真实本机 Fcitx5 会话中验通拼音/RIME 组词与 `UpdateClientSideUI` 候选词回传（验证：ESM 语法校验通过 + Fcitx5 最小实机探针确认组词与选词可用）

## Batch 2: 纯 JS 核心标注引擎、视口几何与框选快捷键拆分 [Depends: none] [Mode: TDD] [Scope: extensions/pinshot@dgxz99/annotationEngine.js, extensions/pinshot@dgxz99/annotationViewport.js, extensions/pinshot@dgxz99/selectionShortcuts.js, tests/annotationEngine.test.mjs, tests/annotationViewport.test.mjs, tests/selection-shortcuts.test.mjs]

- [x] 2.1 按 TDD 实现 `extensions/pinshot@dgxz99/annotationEngine.js` 核心图元模型与绘制状态机：覆盖 8 工具（矩形空心/实心、椭圆、箭头、画笔、荧光笔、马赛克像素/模糊×拉框/涂抹、文字、自动递增序号）、绝对逻辑坐标存储、不可变快照撤销/重做栈（含序号计数器同步回滚）及样式偏好 JSON 序列化/容错加载（验证：`node --test tests/annotationEngine.test.mjs`）
- [x] 2.2 按 TDD 补全 `extensions/pinshot@dgxz99/annotationEngine.js` 再编辑与交互裁决：点击命中测试、整体拖动、矩形/椭圆/箭头/矩形马赛克角点或端点手柄缩放、文字双击重编、实时改样式、`Delete`/`Backspace` 删除、数字键 `1`–`8` 切换工具、滚轮调参及 `Esc`/右键分级防误触状态机（验证：`node --test tests/annotationEngine.test.mjs`）
- [x] 2.3 按 TDD 实现 `extensions/pinshot@dgxz99/annotationViewport.js`（贴图原位/迷你态/超工作区居中布局、长截图适屏初始化、围绕指针滚轮缩放、拖拽平移钳制、屏幕↔图像双向坐标映射及二级属性条防越界定位），并更新 `extensions/pinshot@dgxz99/selectionShortcuts.js` 拆出 `CAPTURE_OUTPUT_ACTIONS` 与 `LONGSHOT_OUTPUT_ACTIONS`、移除 `selection-edit`（验证：`node --test tests/annotationViewport.test.mjs tests/selection-shortcuts.test.mjs`）

## Batch 3: Cairo/PangoCairo 统一渲染与物理分辨率合成管线 [Depends: Batch 2] [Mode: standard] [Scope: extensions/pinshot@dgxz99/annotationRenderer.js]

- [x] 3.1 实现 `extensions/pinshot@dgxz99/annotationRenderer.js` 共享绘制管线 `paintScene(cr, scene, mosaicCache)`：统一渲染 8 类图元、荧光笔 `Cairo.Operator.MULTIPLY` 叠色、PangoCairo 多行中英文文字排版、选中框与可拖手柄，以及延迟构建且按粒度缓存的 `MosaicAssetCache`（`Cairo.Filter.NEAREST` 像素马赛克与两级降采样 `Cairo.Filter.BILINEAR` 平滑模糊）（验证：ESM 语法校验通过）
- [x] 3.2 实现物理分辨率高清导出合成接口（区域截图基于 `computeCropPixelRect` 采用 `translate(-crop.left, -crop.top); scale(scale, scale)` 单一变换矩阵；已有贴图与长截图按 `sourceScale` 全尺寸合成；会话结束显式释放所有离屏 `Cairo.ImageSurface`），并通过无头 GJS 验证脚本检查 1.0x/1.25x/1.5x/2.0x 导出 PNG 尺寸与视觉像素正确性（验证：无头 `gjs -m` 合成测试脚本零报错通过且尺寸严格对齐 `computeCropPixelRect`）

## Batch 4: 标注工具条、二级属性浮条、图标资产与 GSettings 持久化 [Depends: Batch 2] [Mode: standard] [Scope: extensions/pinshot@dgxz99/annotationToolbar.js, extensions/pinshot@dgxz99/icons/, extensions/pinshot@dgxz99/schemas/, extensions/pinshot@dgxz99/stylesheet.css, extensions/pinshot@dgxz99/prefs.js]

- [x] 4.1 在 `extensions/pinshot@dgxz99/icons/` 新增 8 标注工具、撤销/重做与样式切换单色符号 SVG 图标；在 `extensions/pinshot@dgxz99/schemas/io.github.dgxz99.pinshot.gschema.xml` 新增 `annotation-preferences` 字符串键并移除 `selection-edit` 键；在 `extensions/pinshot@dgxz99/stylesheet.css` 补充合并主工具条、二级属性浮条、色块、防误触提示气泡与无窗口输入法候选条样式（验证：`glib-compile-schemas --strict --dry-run extensions/pinshot@dgxz99/schemas`）
- [x] 4.2 实现 `extensions/pinshot@dgxz99/annotationToolbar.js`（主工具条标注区、撤销/重做敏感态同步、选中工具展开二级属性浮条与 GSettings 偏好读写）并更新 `extensions/pinshot@dgxz99/prefs.js`（移除已废弃框选 Satty 项，更新贴图操作速查及 `pinshot-capture-edit` 说明）（验证：ESM 语法校验通过 + `node --test tests/*.mjs` 通过）

## Batch 5: 区域截图框选标注一体化接入 [Depends: Batch 1, Batch 3, Batch 4] [Mode: standard] [Scope: extensions/pinshot@dgxz99/regionSelector.js, extensions/pinshot@dgxz99/screenshot.js]

- [x] 5.1 升级 `extensions/pinshot@dgxz99/regionSelector.js` 支持 `annotation` 配置开关（保持长截图/GIF 纯框选零变更）：叠加 `St.DrawingArea` 预览层、集成合并主工具条与二级属性条、接入 `AnnotationEngine` 与 `AnnotationTextInput`，确保选区 8 手柄随时可调且图元贴合原像素不漂移、数字键 `1`–`8` 与滚轮调参正常、`Esc`/右键分级防误触生效且退出时彻底释放资源（验证：ESM 语法校验通过 + `node --test tests/*.mjs` 通过）
- [x] 5.2 更新 `extensions/pinshot@dgxz99/screenshot.js`：零标注时继续直通原 `Shell.Screenshot.composite_to_stream` 零开销路径；含标注时调用 `annotationRenderer.js` 按物理分辨率合成 PNG 并经 `Gio.MemoryInputStream.new_from_bytes() + splice_async()` 写回 `output_fd`；兼容 `defaultAction === 'edit'`（来自 `pinshot capture-edit`）自动预激活上次标注工具且回车默认贴图（验证：ESM 语法校验通过）

## Batch 6: 已有贴图与长截图通用内置画布及 D-Bus EditImage 接入 [Depends: Batch 1, Batch 3, Batch 4] [Mode: standard] [Scope: extensions/pinshot@dgxz99/imageAnnotator.js, extensions/pinshot@dgxz99/dbusService.js, extensions/pinshot@dgxz99/pinActor.js, extensions/pinshot@dgxz99/pinManager.js, extensions/pinshot@dgxz99/contextMenu.js, extensions/pinshot@dgxz99/longshot.js]

- [x] 6.1 为 `extensions/pinshot@dgxz99/pinActor.js` 新增只读 `getEditAnchor()`（基于 `contentBoxFromActor` 返回不含外框的屏幕内容矩形与迷你态），并实现 `extensions/pinshot@dgxz99/imageAnnotator.js`（支持 `pin` 原位优先/迷你态展开/超工作区居中与 `longshot` 居中缩放平移视口、空格/中键拖拽平移、滚轮缩放、高清 PNG 合成经 `splice_async` 回传，以及锁屏/显示器变化/调用方断开自动清理与恢复原贴图显示）（验证：ESM 语法校验通过 + `node --test tests/pinGeometry.test.mjs tests/annotationViewport.test.mjs` 通过）
- [x] 6.2 在 `extensions/pinshot@dgxz99/dbusService.js` 的 `Frontend1` 接口增量新增 `EditImage(input_path, output_fd, options_json) -> action`（与截图/长截图会话互斥并保持既有方法向后兼容）；更新 `contextMenu.js`（「标注编辑」触发 `internal edit-pin`）、`pinManager.js`（按 `E` 触发 `internal edit-pin`）与 `longshot.js`（HUD 使用 `LONGSHOT_OUTPUT_ACTIONS`）（验证：ESM 语法校验通过）

## Batch 7: Rust Core / CLI 移除 Satty 与内置编辑回流重构 [Depends: none] [Mode: TDD] [Scope: crates/pinshot-core/, crates/pinshot-cli/]

- [x] 7.1 删除 `crates/pinshot-core/src/annotate.rs` 及 `crates/pinshot-core/src/lib.rs` 导出；在 `crates/pinshot-core/src/dbus_client.rs` 增量新增 `edit_image()` 客户端方法并对旧扩展 `UnknownMethod` 返回“请更新 GNOME Shell 扩展并重新登录”提示（验证：`cargo check --locked --all-targets --all-features`）
- [x] 7.2 按 TDD 重构 `crates/pinshot-cli/src/main.rs` 及单测：将 `InternalCommands::EditSatty` 替换为 `InternalCommands::EditPin` 并经 `frontend.edit_image` 完成已有贴图原地替换/取消保持不变/同步带 `psCL` 剪贴板；重构长截图 `ScreenshotAction::Edit` 经 `0600` 临时文件调用 `frontend.edit_image` 并按返回动作精确交付（`copy` / `pin` / `save` / 取消）；更新 `capture-edit` 描述与精确交付单测（验证：`cargo test --locked && cargo test --locked --all-features && cargo clippy --locked --all-targets -- -D warnings && cargo clippy --locked --all-targets --all-features -- -D warnings`）

## Batch 8: 文档同步、全量 CI 校验与 GNOME 51 端到端实机验收 [Depends: Batch 5, Batch 6, Batch 7] [Mode: standard] [Scope: README.md, README.zh-CN.md, openspec/config.yaml, integration]

- [x] 8.1 同步更新 `README.md`、`README.zh-CN.md` 与 `openspec/config.yaml` 中关于内置无窗口原地标注、8 工具与快捷键说明以及移除 `satty` 运行依赖的表述（确认未触碰受保护打包文件）（验证：`git status` 检查变更范围纯净）
- [x] 8.2 运行全量 CI 对齐静态检查与单测：`cargo fmt --check`、默认与 `--all-features` 双配置 `clippy`/`test`、`node --test tests/*.mjs`、扩展 ESM 语法校验、`glib-compile-schemas --strict --dry-run extensions/pinshot@dgxz99/schemas`、`desktop-file-validate data/io.github.dgxz99.pinshot.desktop`、`bash -n scripts/*.sh`（验证：全部命令零告警、零失败通过）
- [x] 8.3 实机反馈迭代打磨（序号连线 Bug 修复与空心/实心、椭圆空心/实心、箭头 4 样式：细尾锥形/常规/直线/虚线、二级属性条全图标化去中文、无窗口 HSV 自定义颜色选择器、点击「贴图」/更新贴图无缝零闪烁过渡及选区首帧挂载告警消除），完成全量单测与 release 编译验证（验证：双配置 Cargo/Node/ESM/无头 GJS 全通过）
- [x] 8.4 编译安装扩展与 CLI 并注销重登录 GNOME 51 Wayland（1.25x 分数缩放 + Fcitx5）执行实机端到端验收：验证区域截图 8 工具原地标注、选区 8 手柄二次调整不漂移、数字键 `1`–`8` 与滚轮调参、分级防误触、Fcitx5 无窗口中文输入与光标候选条、精确交付（复制/贴图零闪烁/保存）、`pinshot capture-edit` 兼容入口、已有贴图原位编辑/取消/OCR 重算，以及滚动长截图缩放平移标注与交付（验证：全部场景实机验收通过，无 GNOME Shell 报错或残留进程/资源）

## Workflow follow-up

- 触发并行双轴 `/code-review`（工程规范与质量轴 + OpenSpec 意图与规格合规轴）并修复全部阻塞问题。
- 核对是否需要将「图元（`AnnotationItem`）」补充至 `openspec/glossary.md`，以及检查 [ADR-001](../../adr/001-inline-shell-annotation.md) 与最终落地实现是否完全一致。
- 向用户汇报最终改动、双轴审查结论与全量验证/实机验收结果，经明确确认后再执行 `/opsx:sync` 与 `/opsx:archive`。
