# satty-annotation-flow Delta Specification

## REMOVED Requirements

### Requirement: Satty 保存与复制操作均触发标注结果回流
**Reason**: Pinshot 已全面内置 GNOME Shell 非窗口原地标注能力并彻底移除外部可选依赖 `satty`，不再启动外部 Satty 进程或通过临时文件回流。
**Migration**: 所有标注会话的确认与取消回流由新能力 `inline-annotation` 统一规范与承接。

### Requirement: 框选进入 Satty 标注完成后直接原位贴图并同步剪贴板
**Reason**: 移除外部 Satty 跳窗后，区域截图与滚动长截图均直接在内置画布中标注并独立呈现贴图、复制、保存与取消动作，不再需要以“标注后强制贴图”弥补跳窗割裂。
**Migration**: 迁移至 `inline-annotation` 的「区域截图与滚动长截图标注精确交付」需求，按用户实际触发的交付动作精准执行；`pinshot capture-edit` 保留为默认预激活标注工具且默认回车贴图的向后兼容入口。

### Requirement: 已有贴图经 Satty 标注完成后原地更新并同步剪贴板
**Reason**: 已有桌面贴图的二次标注改为直接在桌面原位调用内置无窗口标注画布完成，不再依赖外部 Satty 进程。
**Migration**: 迁移至 `inline-annotation` 的「已有桌面贴图原位内置标注与回流」需求，继续保留原地替换、历史备份、OCR 重算与带 `psCL` 同步剪贴板的核心回流契约。
