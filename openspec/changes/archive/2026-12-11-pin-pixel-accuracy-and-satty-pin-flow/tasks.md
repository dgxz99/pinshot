# Tasks

## Batch 1: 剪贴板与本地图片默认物理 1:1 倍率解析 [Depends: none] [Mode: TDD]

- [x] 1.1 在 `crates/pinshot-core/src/clipboard.rs` 先补充单元测试覆盖本地 PNG 文件携带 `psCL` 与无 `psCL` 场景，再实现 `text/uri-list` 解析本地 PNG 时优先读取 `psCL` 倍率块（验证：`cargo test --locked clipboard::tests`）
- [x] 1.2 将 `extensions/pinshot@dgxz99/schemas/io.github.dgxz99.pinshot.gschema.xml` 的 `clipboard-image-device-pixels` 默认值改为 `true`，并同步更新 `extensions/pinshot@dgxz99/prefs.js` 选项描述（验证：`glib-compile-schemas --strict --dry-run extensions/pinshot@dgxz99/schemas` 与扩展 ESM 语法校验通过）

## Batch 2: 贴图精确裁剪、外扩边框 1:1 几何与纹理上限修复 [Depends: none] [Mode: TDD]

- [x] 2.1 抽取分数缩放裁剪取整（`Math.round` 与画布边界钳制）、外扩边框容器尺寸与原位坐标抵消、图像内容区坐标映射、极小图等比保形及物理纹理上限的纯函数几何模块，先在 `tests/*.mjs` 编写失败单测再实现通过（验证：`node --test tests/*.mjs` 全部通过）
- [x] 2.2 将上述纯几何计算接入 `extensions/pinshot@dgxz99/screenshot.js`、`extensions/pinshot@dgxz99/pinActor.js` 与 `extensions/pinshot@dgxz99/stylesheet.css`：确保视觉边框不挤压 `_imageWidget`、原位贴图与 OCR 划词坐标精准对齐图像内容区，并修复 `_computeMaxTextureEdge()` 改用 `global.display.get_monitor_scale(...)`（验证：`node --test tests/*.mjs` 与扩展 ESM 语法校验通过）

## Batch 3: Satty 保存与复制统一回流及原位贴图交付 [Depends: Batch 1] [Mode: TDD]

- [x] 3.1 实测确认本机 `satty` 下 `--save-after-copy` 与 `--early-exit` 参数组合在保存（`Enter`/保存按钮）、复制（`Ctrl+C`/复制按钮）与取消（`Esc`/关闭窗口）三种操作中的落盘与退出时序，先在 `crates/pinshot-core/src/annotate.rs` 补充参数与回流判定单测，再更新 Satty 启动参数（验证：`cargo test --locked annotate::tests`）
- [x] 3.2 调整 `crates/pinshot-cli/src/main.rs` 两条标注交付链路：框选/长截图进入 Satty 完成回流后直接执行原位贴图（长截图适屏居中）+ 带 `psCL` 写入剪贴板 + 自动保存/通知；已有贴图进入 Satty 完成回流后在原地更新贴图的同时同步将带 `psCL` 的标注结果写入剪贴板，取消时保持原状且不改写剪贴板（验证：`cargo test --locked && cargo test --locked --all-features` 通过）

## Batch 4: 文档同步与全量回归验证 [Depends: Batch 2, Batch 3] [Mode: standard]

- [x] 4.1 同步更新 `README.zh-CN.md` 与 `README.md` 中关于 Satty 标注回流（保存与复制均自动原位贴图并同步剪贴板）及剪贴板外部图片默认物理像素 1:1 的说明（验证：核对文档描述与最终源码一致）
- [x] 4.2 运行全量 CI 对齐检查（`cargo fmt --check`、默认与 `--all-features` 双配置 `clippy`/`test`、`node --test tests/*.mjs`、扩展 ESM 语法校验、`glib-compile-schemas --strict --dry-run`、`desktop-file-validate`、`bash -n scripts/*.sh`），并在真实 GNOME 51 Wayland（1.25x）会话中实测确认原位贴图 1:1 尺寸清晰度、OCR 划词对齐及 Satty 复制/保存/取消回流（验证：全量命令零告警通过 + 实机验收通过）

## Workflow follow-up

- 运行 `/opsx:verify` 核对实现与规格一致性，必要时补充回归验证。
- 向用户汇报改动与验证结果，等待明确确认后再执行 `/opsx:sync` 与 `/opsx:archive`。
