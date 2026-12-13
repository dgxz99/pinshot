import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {createActionButton} from './actionIcons.js';
import {hexToRgb, hsvToRgb, normalizeHexColor} from './annotationColor.js';
import {AnnotationColorPicker} from './annotationColorPicker.js';
import {ANNOTATION_TOOLS, COLOR_PRESETS} from './annotationEngine.js';
import {secondaryBarPosition} from './annotationViewport.js';

const ICON_DIR = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('icons');
const PREF_KEY = 'annotation-preferences';
const TOAST_DURATION_MS = 2200;

/** 将标注引擎返回的光标语义提示映射为 GNOME Shell Clutter.CursorType */
export function cursorTypeForAnnotationHint(hint) {
    switch (hint) {
    case 'resize-nw':
        return Clutter.CursorType.NW_RESIZE;
    case 'resize-ne':
        return Clutter.CursorType.NE_RESIZE;
    case 'resize-sw':
        return Clutter.CursorType.SW_RESIZE;
    case 'resize-se':
        return Clutter.CursorType.SE_RESIZE;
    case 'resize-endpoint':
        return Clutter.CursorType.POINTER;
    case 'resizing-endpoint':
    case 'moving-item':
        return Clutter.CursorType.GRABBING;
    case 'move-item':
        return Clutter.CursorType.GRAB;
    default:
        return null;
    }
}

const ARROW_STYLE_OPTIONS = Object.freeze([
    {id: 'tapered', icon: 'arrow-tapered', label: 'Tapered Arrow'},
    {id: 'solid', icon: 'arrow-solid', label: 'Solid Arrow'},
    {id: 'line', icon: 'arrow-line', label: 'Line'},
    {id: 'dashed', icon: 'arrow-dashed', label: 'Dashed Line'},
]);

function createToolbarSeparator() {
    return new St.Widget({
        style_class: 'pinshot-toolbar-separator',
        reactive: false,
    });
}

export function loadAnnotationPreferences(settings, engine) {
    if (!settings || !engine) {
        return;
    }
    try {
        if (settings.settings_schema?.has_key(PREF_KEY)) {
            engine.loadPreferences(settings.get_string(PREF_KEY));
        }
    } catch (err) {
        console.warn(`[pinshot] 读取标注样式偏好失败，沿用默认样式: ${err}`);
    }
}

export function saveAnnotationPreferences(settings, engine) {
    if (!settings || !engine) {
        return;
    }
    try {
        if (settings.settings_schema?.has_key(PREF_KEY)) {
            settings.set_string(PREF_KEY, engine.exportPreferences());
        }
    } catch (err) {
        console.warn(`[pinshot] 保存标注样式偏好失败: ${err}`);
    }
}

/**
 * 共享标注工具条与图标化二级属性浮条控制器：
 * - 向主工具条注入 8 标注工具按钮与撤销/重做按钮；
 * - 选中工具或已画图元时紧贴主工具条外侧展开无语言耦合的图标化二级属性浮条；
 * - 内置纯 GNOME Shell 无窗口 HSV 自定义取色弹层、防误触轻提示与 GSettings 样式持久化。
 */
export class AnnotationToolbarController {
    constructor(parentLayer, engine, settings, callbacks = {}) {
        this._parentLayer = parentLayer;
        this._engine = engine;
        this._settings = settings;
        this._callbacks = callbacks;

        this._toolButtons = new Map();
        this._swatchButtons = new Map();
        this._undoButton = null;
        this._redoButton = null;
        this._subbar = null;
        this._colorWheelBtn = null;
        this._colorWheelArea = null;
        this._colorWheelRepaintId = 0;
        this._colorWheelActiveHex = null;
        this._colorPicker = null;
        this._toast = null;
        this._toastTimerId = 0;

        this._lastSelectionRect = null;
        this._lastToolbarRect = null;
        this._lastSubbarRect = null;
        this._lastMonitor = null;
        this._areaOffset = [0, 0];
        this._toolbarVisible = false;
        this._subbarTool = null;

        this._createSubbar();
        this._createColorPicker();
    }

    /** 将 8 个标注工具与撤销/重做按钮按顺序注入主工具条 */
    populateMainToolbar(toolbar, prefix = 'pinshot-annotation') {
        for (const tool of ANNOTATION_TOOLS) {
            const btn = createActionButton(prefix, {
                id: tool.id,
                label: `${tool.label} (${tool.shortcut})`,
                icon: tool.icon,
            }, () => {
                this.closeColorPicker();
                this._engine.toggleTool(tool.id);
                this._persistAndNotify('tool');
            });
            this._toolButtons.set(tool.id, btn);
            toolbar.add_child(btn);
        }

        toolbar.add_child(createToolbarSeparator());

        this._undoButton = createActionButton(prefix, {id: 'undo', label: '撤销 (Ctrl+Z)', icon: 'undo'}, () => {
            this.closeColorPicker();
            if (this._engine.undo()) {
                this._callbacks.onChange?.('undo');
                this.sync();
            }
        });
        this._redoButton = createActionButton(prefix, {id: 'redo', label: '重做 (Ctrl+Shift+Z)', icon: 'redo'}, () => {
            this.closeColorPicker();
            if (this._engine.redo()) {
                this._callbacks.onChange?.('redo');
                this.sync();
            }
        });
        toolbar.add_child(this._undoButton);
        toolbar.add_child(this._redoButton);
        toolbar.add_child(createToolbarSeparator());
    }

    _createSubbar() {
        this._subbar = new St.BoxLayout({
            name: 'pinshot-annotation-subbar',
            style_class: 'pinshot-annotation-subbar',
            reactive: true,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._subbar.set_cursor_type(Clutter.CursorType.DEFAULT);
        this._parentLayer.add_child(this._subbar);
    }

    _createColorPicker() {
        this._colorPicker = new AnnotationColorPicker(this._parentLayer, {
            onColorPreview: (hex, {recordHistory}) => this._onPickerColorUpdate(hex, {commit: false, recordHistory}),
            onColorCommit: (hex, {recordHistory}) => this._onPickerColorUpdate(hex, {commit: true, recordHistory}),
            onClose: () => this._syncColorWheelHighlight(),
            requestPixelSampler: this._callbacks.requestPixelSampler ?? null,
            onEyedropperChange: active => this._callbacks.onEyedropperChange?.(active),
        });
    }

    containsActor(actor) {
        if (!actor) {
            return false;
        }
        if (this._colorPicker?.containsActor(actor)) {
            return true;
        }
        return Boolean(this._subbar && this._subbar.visible && (actor === this._subbar || this._subbar.contains(actor)));
    }

    isEyedropping() {
        return Boolean(this._colorPicker?.isEyedropping);
    }

    handleEyedropperPointerEvent(type, event) {
        return Boolean(this._colorPicker?.handleEyedropperPointerEvent(type, event));
    }

    handleEyedropperKeyEvent(event) {
        return Boolean(this._colorPicker?.handleEyedropperKeyEvent(event));
    }

    isColorPickerOpen() {
        return Boolean(this._colorPicker?.isOpen);
    }

    isColorPickerDragging() {
        return Boolean(this._colorPicker?.isDragging);
    }

    closeColorPicker() {
        this._colorPicker?.close({notify: false});
        this._syncColorWheelHighlight();
    }

    handleColorPickerPointerEvent(type, event) {
        return Boolean(this._colorPicker?.handlePointerEvent(type, event));
    }

    handleColorPickerKey(event, options = {}) {
        return Boolean(this._colorPicker?.handleKeyEvent(event, options));
    }

    /** 记录当前选区、主工具条与所在显示器绝对坐标，刷新二级属性条位置 */
    updateLayout(selectionRect, toolbarRect, monitor, areaOffset = [0, 0]) {
        this._toolbarVisible = true;
        this._lastSelectionRect = selectionRect;
        this._lastToolbarRect = toolbarRect;
        this._lastMonitor = monitor;
        this._areaOffset = areaOffset;
        this._positionSubbar();
    }

    hideSubbar() {
        this._toolbarVisible = false;
        this.closeColorPicker();
        this._subbar?.hide();
    }

    /** 同步工具激活高亮、撤销/重做敏感态与二级属性浮条内容 */
    sync() {
        const scene = this._engine.getRenderScene();
        for (const [toolId, btn] of this._toolButtons.entries()) {
            if (scene.activeTool === toolId) {
                btn.add_style_class_name('pinshot-action-button-active');
            } else {
                btn.remove_style_class_name('pinshot-action-button-active');
            }
        }
        if (this._undoButton) {
            this._undoButton.reactive = scene.canUndo;
            this._undoButton.set_opacity(scene.canUndo ? 255 : 95);
        }
        if (this._redoButton) {
            this._redoButton.reactive = scene.canRedo;
            this._redoButton.set_opacity(scene.canRedo ? 255 : 95);
        }
        this._rebuildSubbar(scene);
    }

    _resolveSubbarTool(scene) {
        if (scene.textEditing) {
            return 'text';
        }
        if (scene.selectedId !== null) {
            const selected = scene.items.find(it => it.id === scene.selectedId);
            if (selected?.type) {
                return selected.type;
            }
        }
        return scene.activeTool ?? null;
    }

    _detachSubbarChildren() {
        if (this._colorWheelArea && this._colorWheelRepaintId) {
            try {
                this._colorWheelArea.disconnect(this._colorWheelRepaintId);
            } catch (err) {
                console.warn(`[pinshot] 断开色轮重绘信号失败: ${err}`);
            }
            this._colorWheelRepaintId = 0;
        }
        this._colorWheelArea = null;
        this._colorWheelBtn = null;
        this._swatchButtons.clear();
        this._subbar?.destroy_all_children();
    }

    _rebuildSubbar(scene) {
        if (!this._subbar) {
            return;
        }
        const tool = this._resolveSubbarTool(scene);
        if (!tool || !this._toolbarVisible) {
            this._subbarTool = null;
            this.closeColorPicker();
            this._subbar.hide();
            return;
        }
        if (this._subbarTool !== tool || tool === 'mosaic') {
            this.closeColorPicker();
        }
        this._subbarTool = tool;

        const style = this._engine.style;
        const selected = scene.selectedId !== null
            ? scene.items.find(it => it.id === scene.selectedId)
            : null;
        this._detachSubbarChildren();

        // 1. 专属样式图标开关（矩形/椭圆/序号空心实心、箭头四样式、马赛克效果与画法，全图标无中文）
        if (tool === 'rect') {
            const isFilled = selected?.type === 'rect' ? Boolean(selected.filled) : style.filled;
            this._addIconToggle('style-rect-hollow', 'Hollow', !isFilled, () => this._applyStyle({filled: false}));
            this._addIconToggle('style-rect-filled', 'Filled', isFilled, () => this._applyStyle({filled: true}));
            this._subbar.add_child(createToolbarSeparator());
        } else if (tool === 'ellipse') {
            const isFilled = selected?.type === 'ellipse' ? Boolean(selected.filled) : style.filled;
            this._addIconToggle('style-circle-hollow', 'Hollow', !isFilled, () => this._applyStyle({filled: false}));
            this._addIconToggle('style-circle-filled', 'Filled', isFilled, () => this._applyStyle({filled: true}));
            this._subbar.add_child(createToolbarSeparator());
        } else if (tool === 'step') {
            const isFilled = selected?.type === 'step' ? (selected.filled !== false) : style.stepFilled;
            this._addIconToggle('style-circle-filled', 'Filled', isFilled, () => this._applyStyle({stepFilled: true}));
            this._addIconToggle('style-circle-hollow', 'Hollow', !isFilled, () => this._applyStyle({stepFilled: false}));
            this._subbar.add_child(createToolbarSeparator());
        } else if (tool === 'arrow') {
            const currentStyle = selected?.type === 'arrow'
                ? (selected.arrowStyle ?? 'tapered')
                : style.arrowStyle;
            for (const opt of ARROW_STYLE_OPTIONS) {
                this._addIconToggle(
                    opt.icon,
                    opt.label,
                    currentStyle === opt.id,
                    () => this._applyStyle({arrowStyle: opt.id})
                );
            }
            this._subbar.add_child(createToolbarSeparator());
        } else if (tool === 'mosaic') {
            const effect = selected?.type === 'mosaic' ? selected.effect : style.mosaicEffect;
            const shape = selected?.type === 'mosaic' ? selected.shape : style.mosaicShape;
            this._addIconToggle('mosaic-pixel', 'Pixelate', effect === 'pixel', () => this._applyStyle({mosaicEffect: 'pixel'}));
            this._addIconToggle('mosaic-blur', 'Blur', effect === 'blur', () => this._applyStyle({mosaicEffect: 'blur'}));
            this._subbar.add_child(createToolbarSeparator());
            this._addIconToggle('mosaic-rect', 'Rectangle', shape === 'rect', () => this._applyStyle({mosaicShape: 'rect'}));
            this._addIconToggle('mosaic-brush', 'Brush', shape === 'brush', () => this._applyStyle({mosaicShape: 'brush'}));
            this._subbar.add_child(createToolbarSeparator());
        }

        // 2. 粗细 / 字号 / 马赛克粒度纯数值步进控制（不含语言文案）
        const sizeLabel = this._sizeDisplayText(tool, style, selected);
        this._addStepButton('−', 'Decrease', () => {
            if (this._engine.adjustSizeByWheel(-1)) {
                this._persistAndNotify('style');
            }
        });
        this._subbar.add_child(new St.Label({
            text: sizeLabel,
            style_class: 'pinshot-annotation-size-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._addStepButton('+', 'Increase', () => {
            if (this._engine.adjustSizeByWheel(1)) {
                this._persistAndNotify('style');
            }
        });

        // 3. 预设色块 + 末尾彩虹自定义颜色触发按钮（马赛克无色块）
        if (tool !== 'mosaic') {
            this._subbar.add_child(createToolbarSeparator());
            const activeColor = normalizeHexColor(this._activeColorFor(tool, style, selected)) ?? '#ff3b30';
            for (const hex of COLOR_PRESETS) {
                const isActive = activeColor === hex.toLowerCase();
                const swatch = new St.Button({
                    style_class: isActive
                        ? 'pinshot-annotation-swatch pinshot-annotation-swatch-active'
                        : 'pinshot-annotation-swatch',
                    style: `background-color: ${hex};`,
                    reactive: true,
                    track_hover: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                swatch.set_accessible_name(hex.toUpperCase());
                swatch.connect('clicked', () => {
                    this.closeColorPicker();
                    if (tool === 'highlighter') {
                        this._applyStyle({highlighterColor: hex});
                    } else {
                        this._applyStyle({color: hex});
                    }
                });
                this._swatchButtons.set(hex.toLowerCase(), swatch);
                this._subbar.add_child(swatch);
            }

            this._addColorWheelButton(activeColor);
            if (this._colorPicker?.isOpen) {
                this._colorPicker.syncColor(activeColor, style.recentColors);
            }
        }

        this._subbar.show();
        this._positionSubbar();
    }

    _addColorWheelButton(activeColor) {
        const isCustom = !COLOR_PRESETS.includes(activeColor);
        this._colorWheelActiveHex = isCustom ? activeColor : null;

        const area = new St.DrawingArea({
            width: 18,
            height: 18,
            reactive: false,
        });
        this._colorWheelArea = area;
        this._colorWheelRepaintId = area.connect('repaint', target => this._repaintColorWheel(target));

        const btn = new St.Button({
            child: area,
            style_class: (isCustom || this._colorPicker?.isOpen)
                ? 'pinshot-color-wheel-button pinshot-color-wheel-button-active'
                : 'pinshot-color-wheel-button',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        btn.set_accessible_name('Custom Color');
        btn.connect('clicked', () => this._toggleColorPicker());
        this._colorWheelBtn = btn;
        this._subbar.add_child(btn);
    }

    _repaintColorWheel(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            const cx = w / 2;
            const cy = h / 2;
            const outerR = Math.min(w, h) / 2 - 1;
            const innerR = outerR * 0.46;
            const segments = 24;
            const step = (Math.PI * 2) / segments;
            for (let i = 0; i < segments; i += 1) {
                const a0 = i * step;
                const a1 = a0 + step + 0.04;
                const rgb = hsvToRgb((i / segments) * 360, 0.92, 1.0);
                cr.newPath();
                cr.setSourceRGBA(rgb.r / 255, rgb.g / 255, rgb.b / 255, 1);
                cr.arc(cx, cy, outerR, a0, a1);
                cr.arcNegative(cx, cy, innerR, a1, a0);
                cr.closePath();
                cr.fill();
            }

            // 中心圆点：若当前使用自定义颜色则实时展示该色，否则保持深色留空
            cr.newPath();
            if (this._colorWheelActiveHex) {
                const {r, g, b} = hexToRgb(this._colorWheelActiveHex);
                cr.setSourceRGBA(r / 255, g / 255, b / 255, 1);
            } else {
                cr.setSourceRGBA(0.14, 0.14, 0.17, 1);
            }
            cr.arc(cx, cy, innerR + 0.3, 0, Math.PI * 2);
            cr.fill();
        } finally {
            cr.$dispose();
        }
    }

    _toggleColorPicker() {
        if (!this._colorPicker) {
            return;
        }
        if (this._colorPicker.isOpen) {
            this.closeColorPicker();
            return;
        }
        const scene = this._engine.getRenderScene();
        const tool = this._resolveSubbarTool(scene);
        if (!tool || tool === 'mosaic') {
            return;
        }
        const style = this._engine.style;
        const selected = scene.selectedId !== null
            ? scene.items.find(it => it.id === scene.selectedId)
            : null;
        const activeColor = this._activeColorFor(tool, style, selected);
        this._colorPicker.open(
            activeColor,
            style.recentColors,
            this._lastSubbarRect,
            this._lastMonitor,
            this._areaOffset
        );
        this._syncColorWheelHighlight();
    }

    _onPickerColorUpdate(hex, {commit, recordHistory}) {
        const scene = this._engine.getRenderScene();
        const tool = this._resolveSubbarTool(scene);
        if (!tool || tool === 'mosaic') {
            return;
        }
        const patch = tool === 'highlighter'
            ? {highlighterColor: hex, recordRecent: commit, recordHistory}
            : {color: hex, recordRecent: commit, recordHistory};
        this._engine.updateStyle(patch);
        this._syncSwatchStates(hex);
        if (commit) {
            saveAnnotationPreferences(this._settings, this._engine);
            this._colorPicker?.syncColor(hex, this._engine.style.recentColors);
            this._syncUndoRedoButtons();
        }
        this._callbacks.onChange?.('style');
    }

    _syncUndoRedoButtons() {
        const scene = this._engine.getRenderScene();
        if (this._undoButton) {
            this._undoButton.reactive = scene.canUndo;
            this._undoButton.set_opacity(scene.canUndo ? 255 : 95);
        }
        if (this._redoButton) {
            this._redoButton.reactive = scene.canRedo;
            this._redoButton.set_opacity(scene.canRedo ? 255 : 95);
        }
    }

    _syncSwatchStates(activeHex) {
        const normalized = normalizeHexColor(activeHex) ?? '#ff3b30';
        for (const [hex, btn] of this._swatchButtons.entries()) {
            if (hex === normalized) {
                btn.add_style_class_name('pinshot-annotation-swatch-active');
            } else {
                btn.remove_style_class_name('pinshot-annotation-swatch-active');
            }
        }
        this._colorWheelActiveHex = COLOR_PRESETS.includes(normalized) ? null : normalized;
        this._syncColorWheelHighlight();
        this._colorWheelArea?.queue_repaint();
    }

    _syncColorWheelHighlight() {
        if (!this._colorWheelBtn) {
            return;
        }
        if (this._colorWheelActiveHex || this._colorPicker?.isOpen) {
            this._colorWheelBtn.add_style_class_name('pinshot-color-wheel-button-active');
        } else {
            this._colorWheelBtn.remove_style_class_name('pinshot-color-wheel-button-active');
        }
    }

    _activeColorFor(tool, style, selected) {
        const editing = this._engine.getRenderScene().textEditing;
        if (editing && tool === 'text' && editing.color) {
            return editing.color;
        }
        if (selected?.color) {
            return selected.color;
        }
        return tool === 'highlighter' ? style.highlighterColor : style.color;
    }

    _sizeDisplayText(tool, style, selected) {
        const editing = this._engine.getRenderScene().textEditing;
        if (tool === 'text') {
            return `${editing?.fontSize ?? selected?.fontSize ?? style.fontSize}`;
        }
        if (tool === 'mosaic') {
            return `${selected?.mosaicSize ?? style.mosaicSize}`;
        }
        if (tool === 'highlighter') {
            return `${selected?.strokeWidth ?? style.highlighterWidth}`;
        }
        if (tool === 'step') {
            return `${selected?.size ?? style.stepSize}`;
        }
        if (tool === 'rect') {
            return `${selected?.strokeWidth ?? style.rectStrokeWidth}`;
        }
        if (tool === 'ellipse') {
            return `${selected?.strokeWidth ?? style.ellipseStrokeWidth}`;
        }
        if (tool === 'arrow') {
            return `${selected?.strokeWidth ?? style.arrowStrokeWidth}`;
        }
        if (tool === 'brush') {
            return `${selected?.strokeWidth ?? style.brushStrokeWidth}`;
        }
        return `${selected?.strokeWidth ?? style.strokeWidth}`;
    }

    _addIconToggle(iconName, accessibleLabel, active, onClick) {
        const gicon = new Gio.FileIcon({file: ICON_DIR.get_child(`${iconName}-symbolic.svg`)});
        const icon = new St.Icon({icon_size: 15, gicon});
        const btn = new St.Button({
            child: icon,
            style_class: active
                ? 'pinshot-annotation-icon-toggle pinshot-annotation-icon-toggle-active'
                : 'pinshot-annotation-icon-toggle',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        btn.set_accessible_name(accessibleLabel);
        btn.connect('clicked', onClick);
        this._subbar.add_child(btn);
    }

    _addStepButton(symbol, accessibleLabel, onClick) {
        const btn = new St.Button({
            label: symbol,
            style_class: 'pinshot-annotation-step-btn',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        btn.set_accessible_name(accessibleLabel);
        btn.connect('clicked', onClick);
        this._subbar.add_child(btn);
    }

    _applyStyle(patch) {
        this._engine.updateStyle(patch);
        this._persistAndNotify('style');
    }

    _persistAndNotify(reason) {
        saveAnnotationPreferences(this._settings, this._engine);
        this.sync();
        this._callbacks.onChange?.(reason);
    }

    _positionSubbar() {
        if (!this._subbar || !this._subbar.visible || !this._lastSelectionRect || !this._lastToolbarRect || !this._lastMonitor) {
            return;
        }
        // 由父层按子项实时自然尺寸分配，确保切换不同工具项时容器随内容自适应伸缩
        this._subbar.ensure_style();
        const [, rawW] = this._subbar.get_preferred_width(-1);
        const [, rawH] = this._subbar.get_preferred_height(rawW);
        const sw = Math.ceil(rawW);
        const sh = Math.ceil(rawH);
        const [sx, sy] = secondaryBarPosition(this._lastSelectionRect, this._lastToolbarRect, [sw, sh], this._lastMonitor);
        const [ox, oy] = this._areaOffset;
        this._lastSubbarRect = [sx, sy, sw, sh];
        this._subbar.set_position(sx - ox, sy - oy);
        this._parentLayer.set_child_above_sibling(this._subbar, null);
        if (this._colorPicker?.isOpen) {
            this._colorPicker.reposition(this._lastSubbarRect, this._lastMonitor, this._areaOffset);
        }
    }

    /** 在画布上方显示短暂防误触轻提示气泡 */
    showToast(text, monitor) {
        this.hideToast();
        if (!this._parentLayer || !text) {
            return;
        }
        const targetMonitor = monitor ?? this._lastMonitor;
        this._toast = new St.Label({
            text,
            style_class: 'pinshot-annotation-toast',
            reactive: false,
        });
        this._parentLayer.add_child(this._toast);
        const [, tw] = this._toast.get_preferred_width(-1);
        const [ox, oy] = this._areaOffset;
        const cx = targetMonitor
            ? Math.round(targetMonitor.x + (targetMonitor.width - tw) / 2) - ox
            : Math.round((this._parentLayer.width - tw) / 2);
        const cy = targetMonitor
            ? Math.round(targetMonitor.y + 48) - oy
            : 48;
        this._toast.set_position(cx, cy);
        this._parentLayer.set_child_above_sibling(this._toast, null);

        this._toastTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOAST_DURATION_MS, () => {
            this._toastTimerId = 0;
            this.hideToast();
            this._engine?.clearDiscardConfirm?.();
            return GLib.SOURCE_REMOVE;
        });
    }

    hideToast() {
        if (this._toastTimerId) {
            GLib.Source.remove(this._toastTimerId);
            this._toastTimerId = 0;
        }
        if (this._toast) {
            this._toast.destroy();
            this._toast = null;
        }
    }

    destroy() {
        this.hideToast();
        if (this._colorPicker) {
            this._colorPicker.destroy();
            this._colorPicker = null;
        }
        this._detachSubbarChildren();
        if (this._subbar) {
            this._subbar.destroy();
            this._subbar = null;
        }
        this._toolButtons.clear();
        this._undoButton = null;
        this._redoButton = null;
        this._parentLayer = null;
        this._engine = null;
        this._settings = null;
        this._callbacks = {};
    }
}
