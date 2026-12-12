import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createActionButton} from './actionIcons.js';
import {AnnotationEngine} from './annotationEngine.js';
import {finishSurface, measureTextMetrics, MosaicAssetCache, paintScene} from './annotationRenderer.js';
import {AnnotationTextInput} from './annotationTextInput.js';
import {
    AnnotationToolbarController,
    cursorTypeForAnnotationHint,
    loadAnnotationPreferences,
    saveAnnotationPreferences,
} from './annotationToolbar.js';
import {
    actionMenuPosition, containsPoint, handleAt, handlesFor, isClickGesture, moveRegion, regionBetween,
    resizeRegion, sameRect, sizeBadgePosition, snapStackAt, toolbarMonitor, toolbarPosition,
} from './selectionGeometry.js';

const HANDLE_SIZE = 8;
const HANDLE_RADIUS = 7;
const DOUBLE_CLICK_MS = 320;
const DOUBLE_CLICK_MAX_DELTA = 6;
const SHORTCUT_MODIFIERS = Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.META_MASK |
    Clutter.ModifierType.HYPER_MASK;
const CURSORS = [
    [Clutter.CursorType.NW_RESIZE, Clutter.CursorType.N_RESIZE, Clutter.CursorType.NE_RESIZE],
    [Clutter.CursorType.W_RESIZE, Clutter.CursorType.MOVE, Clutter.CursorType.E_RESIZE],
    [Clutter.CursorType.SW_RESIZE, Clutter.CursorType.S_RESIZE, Clutter.CursorType.SE_RESIZE],
];

function isPointerEvent(type) {
    return type === Clutter.EventType.MOTION ||
        type === Clutter.EventType.BUTTON_PRESS ||
        type === Clutter.EventType.BUTTON_RELEASE;
}

export const CANCELLED_REGION = [0, 0, 0, 0];

/** 保留可调整的选区，按需在同一非窗口模态层内启用原地标注，确认或取消才释放输入 */
export class RegionSelector {
    constructor(area, {name, bounds, minEdge = 8, hint = null, background = null, actions, defaultAction,
        windowTargets = [], monitorTargets = [], snapTargets = [], annotation = null}) {
        this._area = area;
        this._name = name;
        this._bounds = bounds ?? {left: 0, top: 0, right: area.width, bottom: area.height};
        this._minEdge = minEdge;
        this._hintPlacement = hint;
        this._background = background;
        this._actions = actions;
        this._defaultAction = defaultAction;
        this._windowTargets = windowTargets;
        this._monitorTargets = windowTargets.length > 0 || monitorTargets.length > 0 ? monitorTargets : snapTargets;
        this._subRegionsByWindow = null;
        this._annotationConfig = annotation?.enabled ? annotation : null;

        this._rect = null;
        this._visibleRect = null;
        this._hoverStack = [];
        this._hoverDepth = 0;
        this._hoverRect = null;
        this._lastPoint = null;
        this._smoothScrollAcc = 0;
        this._drag = null;
        this._actionMenu = null;
        this._grab = null;
        this._capturedEventId = 0;
        this._handoffMode = false;
        this._handedOff = false;

        // 原地标注子系统（仅当 annotation.enabled 为真时初始化）
        this._engine = null;
        this._annotationCanvas = null;
        this._annotationRepaintId = 0;
        this._annotationToolbar = null;
        this._textInput = null;
        this._mosaicCache = null;
        this._mosaicLoading = false;
        this._annotatingPointer = false;
        this._initialToolApplied = false;
        this._lastClickTimeUs = 0;
        this._lastClickPoint = null;
    }

    /** 后台视觉检测完成后无缝合入各窗口内部子区域；若仍处于悬停态则立即刷新高亮 */
    setWindowSubRegions(subRegionsByWindow) {
        this._subRegionsByWindow = subRegionsByWindow;
        if (!this._layer || this._rect || this._drag) {
            return;
        }
        const point = this._lastPoint ?? this._currentPointerPoint();
        this._refreshHoverAt(point, {preserveDepth: false});
    }

    _hasSnapTargets() {
        return this._windowTargets.length > 0 || this._monitorTargets.length > 0;
    }

    _currentPointerPoint() {
        const [px, py] = global.get_pointer();
        return [Math.round(px - this._area.x), Math.round(py - this._area.y)];
    }

    select() {
        const {x, y, width, height} = this._area;
        this._layer = new St.Widget({
            name: this._name, reactive: true, can_focus: true, content: this._background,
            x, y, width, height, clip_to_allocation: true,
        });
        this._layer.set_cursor_type(Clutter.CursorType.CROSSHAIR);

        if (this._annotationConfig) {
            this._engine = new AnnotationEngine();
            loadAnnotationPreferences(this._annotationConfig.settings, this._engine);
            this._annotationCanvas = new St.DrawingArea({
                x: 0,
                y: 0,
                width,
                height,
                reactive: false,
            });
            this._annotationRepaintId = this._annotationCanvas.connect('repaint', area => this._repaintAnnotations(area));
            this._layer.add_child(this._annotationCanvas);
        }

        this._shades = Array.from({length: 4}, () => new St.Widget({style_class: 'pinshot-selection-shade'}));
        this._outline = new St.Widget({name: 'pinshot-selection-rect', style_class: 'pinshot-selection-outline'});
        this._handles = Array.from({length: 8}, () => new St.Widget({
            style_class: 'pinshot-selection-handle', width: HANDLE_SIZE, height: HANDLE_SIZE, visible: false,
        }));
        this._sizeBadge = new St.Label({
            style_class: 'pinshot-selection-size-badge',
            reactive: false,
            visible: false,
        });
        for (const actor of [...this._shades, this._outline, ...this._handles, this._sizeBadge]) {
            this._layer.add_child(actor);
        }
        if (this._hintPlacement) {
            const {x: hintX, y: hintY, width: hintWidth, text} = this._hintPlacement;
            this._hint = new St.Label({style_class: 'pinshot-selection-hint', text});
            this._hint.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            this._hint.set_position(hintX, hintY);
            this._hint.set_width(hintWidth);
            this._layer.add_child(this._hint);
        }
        if (this._annotationConfig) {
            this._annotationToolbar = new AnnotationToolbarController(
                this._layer,
                this._engine,
                this._annotationConfig.settings,
                {
                    onChange: reason => this._onAnnotationToolbarChange(reason),
                    requestPixelSampler: this._annotationConfig.getPixelSamplerAsync ?? null,
                    onEyedropperChange: active => {
                        if (!this._layer) {
                            return;
                        }
                        if (active) {
                            this._layer.set_cursor_type(Clutter.CursorType.CROSSHAIR);
                        } else if (this._lastPoint) {
                            this._updateCursor(this._lastPoint);
                        }
                    },
                }
            );
            this._textInput = new AnnotationTextInput(this._layer, {
                onUpdate: (snapshot, mode) => this._onTextEditingUpdate(snapshot, mode),
                onCommit: text => this._onTextEditingCommit(text),
                onCancel: () => this._onTextEditingCancel(),
                getCursorScreenRect: snapshot => this._computeTextCursorScreenRect(snapshot),
            });
        }
        this._toolbar = this._createToolbar();
        this._layer.add_child(this._toolbar);
        // 先挂载到 stage 再刷新首帧选区与尺寸徽标，避免未入舞台时读取主题节点告警
        Main.layoutManager.uiGroup.add_child(this._layer);
        if (this._hasSnapTargets()) {
            this._lastPoint = this._currentPointerPoint();
            this._refreshHoverAt(this._lastPoint, {preserveDepth: false});
        } else {
            this._draw(null, {showHandles: false});
        }
        this._grab = Main.pushModal(this._layer, {actionMode: Shell.ActionMode.SYSTEM_MODAL});
        if (this._grab.is_revoked()) {
            this.close();
            throw new Error('无法进入截图框选，请先关闭其他 GNOME 弹层');
        }
        this._revokedId = this._grab.connect('notify::revoked', () => {
            if (this._grab?.is_revoked()) {
                this.close();
            }
        });
        this._capturedEventId = this._layer.connect('captured-event', (_actor, event) => this._onEvent(event));
        this._layer.connect('destroy', () => {
            this._cleanupAnnotationResources();
            this._layer = null;
            this._clearGrabHandler();
            this._grab = null;
            this._resolveSelection(null);
        });
        return new Promise(resolve => {
            this._resolve = resolve;
        });
    }

    _createToolbar() {
        const toolbar = new St.BoxLayout({
            name: 'pinshot-selection-toolbar',
            style_class: 'pinshot-selection-toolbar',
            reactive: true,
            visible: false,
        });
        toolbar.set_cursor_type(Clutter.CursorType.DEFAULT);
        if (this._annotationToolbar) {
            this._annotationToolbar.populateMainToolbar(toolbar, 'pinshot-selection-tool');
        }
        for (const action of this._actions) {
            const button = createActionButton('pinshot-selection-action', action, () => {
                if (this._textInput?.isActive()) {
                    this._textInput.commit();
                }
                if (action.id === 'cancel') {
                    this.close();
                } else if (action.choices) {
                    this._openActionMenu(button, action.choices);
                } else {
                    this._confirm(action.id === 'confirm' ? this._defaultAction : action.id);
                }
            });
            toolbar.add_child(button);
        }
        return toolbar;
    }

    _onAnnotationToolbarChange(reason) {
        if (this._textInput?.isActive()) {
            if (reason === 'style') {
                this._textInput.updateStyle(this._engine?.style);
                this._queueAnnotationRepaint();
                return;
            }
            this._textInput.commit();
        }
        if (this._engine?.activeTool === 'mosaic' || this._engine?.activeTool === 'highlighter') {
            this._ensureMosaicSurfaceAsync();
        }
        if (reason === 'tool' && this._lastPoint) {
            this._updateCursor(this._lastPoint);
        }
        this._queueAnnotationRepaint();
    }

    _queueAnnotationRepaint() {
        this._annotationCanvas?.queue_repaint();
    }

    _repaintAnnotations(area) {
        const clipRect = this._visibleRect ?? this._rect;
        if (!this._engine || !clipRect || clipRect[2] <= 0 || clipRect[3] <= 0) {
            return;
        }
        const scene = this._engine.getRenderScene();
        if (!scene.hasAnnotations && !scene.draft && !scene.textEditing) {
            return;
        }
        const cr = area.get_context();
        try {
            const [rx, ry, rw, rh] = clipRect;
            cr.save();
            cr.rectangle(rx, ry, rw, rh);
            cr.clip();
            paintScene(cr, scene, this._mosaicCache, {interactive: !this._handoffMode});
            cr.restore();
        } finally {
            cr.$dispose();
        }
    }

    async _ensureMosaicSurfaceAsync() {
        if (!this._annotationConfig?.getMosaicBaseSurfaceAsync || this._mosaicCache || this._mosaicLoading) {
            return;
        }
        this._mosaicLoading = true;
        try {
            const surface = await this._annotationConfig.getMosaicBaseSurfaceAsync();
            if (!surface) {
                return;
            }
            if (!this._layer) {
                finishSurface(surface);
                return;
            }
            const scale = this._annotationConfig.scale > 0 ? this._annotationConfig.scale : 1.0;
            this._mosaicCache = new MosaicAssetCache(surface, scale, 0, 0, {ownsBase: true});
            this._queueAnnotationRepaint();
        } catch (err) {
            console.warn(`[pinshot] 初始化马赛克/荧光笔预览底图失败: ${err}`);
        } finally {
            this._mosaicLoading = false;
        }
    }

    _startTextInput(editInfo) {
        if (!this._textInput || !editInfo) {
            return;
        }
        const anchorRect = {
            x: this._area.x + editInfo.x,
            y: this._area.y + editInfo.y,
            width: 2,
            height: Math.round((editInfo.fontSize ?? 18) * 1.35),
        };
        this._textInput.start(editInfo.initialText ?? '', {
            fontSize: editInfo.fontSize,
            color: editInfo.color,
        }, anchorRect);
        this._annotationToolbar?.sync();
        this._queueAnnotationRepaint();
    }

    _computeTextCursorScreenRect(snapshot) {
        const edit = this._engine?.getRenderScene().textEditing;
        if (!edit) {
            return null;
        }
        const metrics = measureTextMetrics(snapshot?.text ?? '', edit.fontSize, snapshot?.caretIndex ?? 0);
        return {
            x: this._area.x + edit.x + metrics.caret.x,
            y: this._area.y + edit.y + metrics.caret.y,
            width: metrics.caret.width,
            height: metrics.caret.height,
        };
    }

    _onTextEditingUpdate(snapshot, mode) {
        this._engine?.updateTextEditingPreview(snapshot, {nativeEntry: mode === 'entry'});
        this._queueAnnotationRepaint();
    }

    _onTextEditingCommit(text) {
        if (!this._engine) {
            return;
        }
        const edit = this._engine.getRenderScene().textEditing;
        const measured = edit && text.trim()
            ? measureTextMetrics(text, edit.fontSize)
            : null;
        this._engine.commitText(text, measured ? {width: measured.width, height: measured.height} : null);
        this._layer?.grab_key_focus();
        this._annotationToolbar?.sync();
        this._queueAnnotationRepaint();
    }

    _onTextEditingCancel() {
        this._engine?.cancelText();
        this._layer?.grab_key_focus();
        this._annotationToolbar?.sync();
        this._queueAnnotationRepaint();
    }

    /** 在当前模态层中展开选项，避免第二次抓取输入或重新框选 */
    _openActionMenu(button, choices) {
        const [x, y] = button.get_transformed_position();
        const anchor = [x, y, ...button.get_transformed_size()];
        const monitor = toolbarMonitor(anchor, Main.layoutManager.monitors);
        if (!monitor) {
            return;
        }
        const menu = new St.BoxLayout({
            name: 'pinshot-selection-action-menu',
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: 'pinshot-selection-action-menu',
            reactive: true,
        });
        menu.set_cursor_type(Clutter.CursorType.DEFAULT);
        for (const choice of choices) {
            menu.add_child(createActionButton('pinshot-selection-choice', choice,
                () => this._confirm(choice.id), {showLabel: false, canFocus: true}));
        }
        this._actionMenu = menu;
        this._layer.add_child(menu);
        const [, width] = menu.get_preferred_width(-1);
        const [, height] = menu.get_preferred_height(width);
        const [mx, my] = actionMenuPosition(anchor, [width, height], monitor);
        menu.set_position(mx - this._area.x, my - this._area.y);
        menu.set_size(width, height);
        menu.get_first_child().grab_key_focus();
    }

    _dismissActionMenu() {
        this._actionMenu.destroy();
        this._actionMenu = null;
        this._layer.grab_key_focus();
    }

    _onActionMenuEvent(type, event) {
        if (type === Clutter.EventType.KEY_PRESS) {
            const key = event.get_key_symbol();
            if (key === Clutter.KEY_Escape) {
                this._dismissActionMenu();
                return Clutter.EVENT_STOP;
            }
            if (key === Clutter.KEY_Right || key === Clutter.KEY_Left ||
                key === Clutter.KEY_Down || key === Clutter.KEY_Up ||
                key === Clutter.KEY_Tab || key === Clutter.KEY_ISO_Left_Tab) {
                const items = this._actionMenu.get_children();
                const current = items.indexOf(global.stage.get_key_focus());
                const step = (key === Clutter.KEY_Right || key === Clutter.KEY_Down || key === Clutter.KEY_Tab) ? 1 : -1;
                items[(current + step + items.length) % items.length].grab_key_focus();
                return Clutter.EVENT_STOP;
            }
        }
        const target = isPointerEvent(type) ? global.stage.get_event_actor(event) : global.stage.get_key_focus();
        if (target && this._actionMenu.contains(target)) {
            return Clutter.EVENT_PROPAGATE;
        }
        if (type === Clutter.EventType.BUTTON_PRESS) {
            this._dismissActionMenu();
        }
        return Clutter.EVENT_STOP;
    }

    _onEvent(event) {
        const type = event.type();
        if (!this._layer || type === Clutter.EventType.ENTER || type === Clutter.EventType.LEAVE) {
            return Clutter.EVENT_PROPAGATE;
        }
        if (this._actionMenu) {
            return this._onActionMenuEvent(type, event);
        }

        // 吸管吸附颜色态：接管全部鼠标与按键事件，左键吸附即用、右键/Esc 回退
        if (this._annotationToolbar?.isEyedropping()) {
            if (isPointerEvent(type)) {
                this._annotationToolbar.handleEyedropperPointerEvent(type, event);
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.KEY_PRESS) {
                this._annotationToolbar.handleEyedropperKeyEvent(event);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_STOP;
        }

        // 自定义取色弹层拖拽与按键优先路由（允许在文字编辑或常规模式下流畅拖出边界取色）
        if (this._annotationToolbar?.isColorPickerDragging() && isPointerEvent(type)) {
            if (this._annotationToolbar.handleColorPickerPointerEvent(type, event)) {
                return Clutter.EVENT_STOP;
            }
        }
        if (this._annotationToolbar?.isColorPickerOpen()) {
            if (type === Clutter.EventType.KEY_PRESS &&
                this._annotationToolbar.handleColorPickerKey(event, {allowPaste: !this._textInput?.isActive()})) {
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const target = global.stage.get_event_actor(event);
                if (!this._annotationToolbar.containsActor(target)) {
                    const onMainToolbar = Boolean(target && this._toolbar.contains(target));
                    this._annotationToolbar.closeColorPicker();
                    if (!onMainToolbar) {
                        return Clutter.EVENT_STOP;
                    }
                }
            }
        }

        // 文字输入活跃态：全部键盘事件直通输入控制器，绝不泄漏到画布快捷键
        if (this._textInput?.isActive()) {
            if (type === Clutter.EventType.KEY_PRESS || type === Clutter.EventType.KEY_RELEASE) {
                return this._textInput.handleKeyEvent(event);
            }
            if (isPointerEvent(type)) {
                const target = global.stage.get_event_actor(event);
                if (this._textInput.containsActor(target)) {
                    return Clutter.EVENT_PROPAGATE;
                }
                // 左键点击二级属性条实时改色/字号而不打断当前文字输入
                if (target && this._annotationToolbar?.containsActor(target)) {
                    return Clutter.EVENT_PROPAGATE;
                }
                if (type === Clutter.EventType.BUTTON_PRESS) {
                    if (event.get_button() === Clutter.BUTTON_SECONDARY) {
                        this._textInput.cancel();
                        return Clutter.EVENT_STOP;
                    }
                    const onToolbar = Boolean(target && this._toolbar.contains(target));
                    this._textInput.commit();
                    return onToolbar ? Clutter.EVENT_PROPAGATE : Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.KEY_PRESS) {
            this._onKey(event);
        } else if (type === Clutter.EventType.SCROLL) {
            this._onScroll(event);
        } else if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_SECONDARY) {
            this._onSecondaryClick();
        } else if (isPointerEvent(type)) {
            if (!this._drag && !this._annotatingPointer && this._toolbar.visible) {
                const target = global.stage.get_event_actor(event);
                if (target && (this._toolbar.contains(target) || this._annotationToolbar?.containsActor(target))) {
                    return Clutter.EVENT_PROPAGATE;
                }
            }
            this._onPointer(type, event);
        }
        return Clutter.EVENT_STOP;
    }

    _onSecondaryClick() {
        if (this._drag) {
            this._cancelActiveRegionDrag();
            return;
        }
        if (!this._engine || !this._rect) {
            this.close();
            return;
        }
        this._handleDismissalDecision(this._engine.handleSecondaryClick(), '再点一次右键放弃当前标注');
    }

    _cancelActiveRegionDrag() {
        this._drag = null;
        if (this._rect) {
            this._draw(this._rect, {showHandles: true});
            this._showToolbar();
            this._annotationToolbar?.sync();
            this._queueAnnotationRepaint();
        } else {
            this._draw(this._hoverRect, {showHandles: false});
        }
        if (this._lastPoint) {
            this._updateCursor(this._lastPoint);
        }
    }

    _handleDismissalDecision(decision, toastText) {
        if (decision.type === 'cancel-session') {
            this.close();
            return;
        }
        if (decision.type === 'warn-discard') {
            const monitor = this._currentSelectionMonitor();
            this._annotationToolbar?.showToast(toastText, monitor);
            return;
        }
        if (decision.stage === 'cancel-draft' || decision.stage === 'cancel-interaction') {
            this._annotatingPointer = false;
            this._showToolbar();
        }
        this._annotationToolbar?.hideToast();
        this._annotationToolbar?.sync();
        this._queueAnnotationRepaint();
        if (this._lastPoint) {
            this._updateCursor(this._lastPoint);
        }
    }

    _currentSelectionMonitor() {
        if (!this._rect) {
            return Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        }
        const [x, y, w, h] = this._rect;
        return toolbarMonitor([x + this._area.x, y + this._area.y, w, h], Main.layoutManager.monitors);
    }

    _readScrollStep(event) {
        const dir = event.get_scroll_direction();
        if (dir === Clutter.ScrollDirection.UP) {
            this._smoothScrollAcc = 0;
            return 1;
        }
        if (dir === Clutter.ScrollDirection.DOWN) {
            this._smoothScrollAcc = 0;
            return -1;
        }
        if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = event.get_scroll_delta();
            if (!Number.isFinite(dy) || dy === 0) {
                return 0;
            }
            this._smoothScrollAcc += dy;
            if (Math.abs(this._smoothScrollAcc) < 0.35) {
                return 0;
            }
            const step = this._smoothScrollAcc < 0 ? 1 : -1;
            this._smoothScrollAcc = 0;
            return step;
        }
        return 0;
    }

    _onScroll(event) {
        const step = this._readScrollStep(event);
        if (step === 0) {
            return;
        }
        // 锁定选区且激活标注工具/选中图元时，滚轮直接调节粗细、字号或马赛克粒度
        if (this._rect && !this._drag && !this._annotatingPointer && this._engine) {
            if (this._engine.adjustSizeByWheel(step)) {
                saveAnnotationPreferences(this._annotationConfig?.settings, this._engine);
                this._annotationToolbar?.sync();
                this._queueAnnotationRepaint();
            }
            return;
        }
        if (this._rect || this._drag || this._hoverStack.length <= 1) {
            return;
        }
        const nextDepth = Math.min(Math.max(0, this._hoverDepth + step), this._hoverStack.length - 1);
        if (nextDepth !== this._hoverDepth) {
            this._hoverDepth = nextDepth;
            this._hoverRect = this._hoverStack[this._hoverDepth] ?? null;
            this._draw(this._hoverRect, {showHandles: false});
        }
    }

    _onKey(event) {
        const key = event.get_key_symbol();
        if (key === Clutter.KEY_Escape) {
            if (this._drag) {
                this._cancelActiveRegionDrag();
            } else if (this._engine && this._rect) {
                this._handleDismissalDecision(this._engine.handleEscape(), '再按一次 Esc 放弃当前标注');
            } else {
                this.close();
            }
            return;
        }
        if (!this._rect && !this._drag && this._hoverStack.length > 1 &&
            (key === Clutter.KEY_Tab || key === Clutter.KEY_ISO_Left_Tab)) {
            const step = key === Clutter.KEY_ISO_Left_Tab ? -1 : 1;
            const len = this._hoverStack.length;
            this._hoverDepth = (this._hoverDepth + step + len) % len;
            this._hoverRect = this._hoverStack[this._hoverDepth] ?? null;
            this._draw(this._hoverRect, {showHandles: false});
            return;
        }

        const modifiers = event.get_state() & SHORTCUT_MODIFIERS;
        const hasControl = Boolean(modifiers & Clutter.ModifierType.CONTROL_MASK);
        const hasShift = Boolean(modifiers & Clutter.ModifierType.SHIFT_MASK);
        const hasAlt = Boolean(modifiers & Clutter.ModifierType.MOD1_MASK);
        const unicode = Clutter.keysym_to_unicode(key);
        const character = unicode > 0 ? String.fromCodePoint(unicode).toLowerCase() : '';

        // 锁定选区后的标注引擎快捷键（数字 1-8、Ctrl+Z/Y/Shift+Z、Delete/Backspace）
        if (this._engine && this._rect && !this._drag && !this._annotatingPointer) {
            let engineKey = character;
            if (key === Clutter.KEY_Delete) {
                engineKey = 'Delete';
            } else if (key === Clutter.KEY_BackSpace) {
                engineKey = 'Backspace';
            }
            const handled = this._engine.handleKey({
                key: engineKey,
                control: hasControl,
                shift: hasShift,
                alt: hasAlt,
            });
            if (handled.type !== 'unhandled') {
                if (handled.type === 'tool-changed') {
                    saveAnnotationPreferences(this._annotationConfig?.settings, this._engine);
                    if (handled.tool === 'mosaic' || handled.tool === 'highlighter') {
                        this._ensureMosaicSurfaceAsync();
                    }
                    if (this._lastPoint) {
                        this._updateCursor(this._lastPoint);
                    }
                }
                this._annotationToolbar?.hideToast();
                this._annotationToolbar?.sync();
                this._queueAnnotationRepaint();
                return;
            }
            // Ctrl+S 快捷保存
            if (hasControl && !hasShift && !hasAlt && character === 's') {
                if (this._actions.some(a => a.id === 'save')) {
                    this._confirm('save');
                    return;
                }
            }
        }

        const activeRect = this._rect ?? this._hoverRect;
        if (!activeRect || this._drag || this._annotatingPointer) {
            return;
        }
        if (modifiers === 0 && (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter)) {
            this._rect = activeRect;
            this._confirm(this._defaultAction);
            return;
        }
        const action = this._actions.find(({shortcut}) => {
            if (!shortcut) {
                return false;
            }
            const shortcutModifiers = (shortcut.control ? Clutter.ModifierType.CONTROL_MASK : 0) |
                (shortcut.shift ? Clutter.ModifierType.SHIFT_MASK : 0);
            return modifiers === shortcutModifiers &&
                (shortcut.key.length === 1 ? shortcut.key === character : key === Clutter[`KEY_${shortcut.key}`]);
        });
        if (action) {
            this._rect = activeRect;
            this._confirm(action.id);
        }
    }

    _onPointer(type, event) {
        if (type === Clutter.EventType.MOTION) {
            const point = this._pointAt(event);
            this._lastPoint = point;
            if (this._annotatingPointer && this._engine) {
                this._engine.pointerMove(point);
                this._queueAnnotationRepaint();
                return;
            }
            if (this._drag) {
                if (!this._drag.operation && !this._drag.moved) {
                    if (isClickGesture(this._drag.origin, point)) {
                        return;
                    }
                    this._drag.moved = true;
                }
                this._draw(this._dragRegion(point), {showHandles: false});
                this._queueAnnotationRepaint();
            } else {
                this._updateHover(point);
                this._updateCursor(point);
            }
        } else if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_PRIMARY) {
            const point = this._pointAt(event);
            this._lastPoint = point;
            this._onPrimaryPress(point);
        } else if (type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === Clutter.BUTTON_PRIMARY) {
            const point = this._pointAt(event);
            this._lastPoint = point;
            if (this._annotatingPointer && this._engine) {
                this._annotatingPointer = false;
                this._engine.pointerUp(point);
                this._showToolbar();
                this._annotationToolbar?.sync();
                this._queueAnnotationRepaint();
                this._updateCursor(point);
                return;
            }
            if (this._drag) {
                this._endDrag(point);
            }
        }
    }

    _onPrimaryPress(point) {
        this._annotationToolbar?.hideToast();
        // 锁定选区后：8 个选区外缘手柄始终优先可调；框内优先交给标注引擎
        if (this._rect && this._engine) {
            const borderHandle = handleAt(this._rect, point, HANDLE_RADIUS);
            if (!borderHandle && containsPoint(this._rect, point)) {
                const nowUs = GLib.get_monotonic_time();
                const isDouble = this._lastClickPoint &&
                    (nowUs - this._lastClickTimeUs) / 1000 <= DOUBLE_CLICK_MS &&
                    Math.hypot(point[0] - this._lastClickPoint[0], point[1] - this._lastClickPoint[1]) <= DOUBLE_CLICK_MAX_DELTA;
                this._lastClickTimeUs = nowUs;
                this._lastClickPoint = point;

                if (isDouble) {
                    const dbl = this._engine.doubleClick(point);
                    if (dbl.type === 'editing-text') {
                        this._startTextInput(dbl);
                        return;
                    }
                }

                const res = this._engine.pointerDown(point);
                if (res.type === 'editing-text') {
                    this._startTextInput(res);
                    return;
                }
                if (res.type === 'committed') {
                    this._annotationToolbar?.sync();
                    this._queueAnnotationRepaint();
                    return;
                }
                if (res.type === 'drawing' || res.type === 'moving' || res.type === 'resizing') {
                    this._annotatingPointer = true;
                    if (this._engine.activeTool === 'mosaic' || this._engine.activeTool === 'highlighter') {
                        this._ensureMosaicSurfaceAsync();
                    }
                    this._toolbar.hide();
                    this._annotationToolbar?.hideSubbar();
                    this._queueAnnotationRepaint();
                    this._updateCursor(point);
                    return;
                }
                this._annotationToolbar?.sync();
                this._queueAnnotationRepaint();
            }
        }
        this._startDrag(point);
    }

    _updateHover(point) {
        if (this._rect || !this._hasSnapTargets()) {
            return;
        }
        this._refreshHoverAt(point, {preserveDepth: true});
    }

    _refreshHoverAt(point, {preserveDepth}) {
        const nextStack = snapStackAt(point, this._windowTargets, this._monitorTargets, this._subRegionsByWindow);
        const finestChanged = !sameRect(nextStack[0] ?? null, this._hoverStack[0] ?? null);
        this._hoverStack = nextStack;
        if (!preserveDepth || finestChanged) {
            this._hoverDepth = 0;
            this._smoothScrollAcc = 0;
        } else if (this._hoverDepth >= nextStack.length) {
            this._hoverDepth = Math.max(0, nextStack.length - 1);
        }
        const nextHover = nextStack[this._hoverDepth] ?? null;
        if (!sameRect(nextHover, this._hoverRect) || !preserveDepth) {
            this._hoverRect = nextHover;
            this._draw(this._hoverRect, {showHandles: false});
        }
    }

    _pointAt(event) {
        const [x, y] = event.get_coords();
        return [Math.round(x - this._area.x), Math.round(y - this._area.y)];
    }

    _clampPoint([x, y]) {
        const {left, top, right, bottom} = this._bounds;
        return [Math.min(Math.max(left, x), right), Math.min(Math.max(top, y), bottom)];
    }

    _operationAt(point) {
        if (!this._rect) {
            return null;
        }
        return handleAt(this._rect, point, HANDLE_RADIUS) ??
            (containsPoint(this._rect, point) ? [0, 0] : null);
    }

    _updateCursor(point) {
        if (!this._layer) {
            return;
        }
        if (this._annotationToolbar?.isEyedropping()) {
            this._layer.set_cursor_type(Clutter.CursorType.CROSSHAIR);
            return;
        }
        if (this._rect && this._engine) {
            if (this._annotatingPointer) {
                const activeCursor = cursorTypeForAnnotationHint(this._engine.getCursorHint(point));
                this._layer.set_cursor_type(activeCursor ?? Clutter.CursorType.CROSSHAIR);
                return;
            }
            const borderHandle = handleAt(this._rect, point, HANDLE_RADIUS);
            if (borderHandle) {
                const [hx, hy] = borderHandle;
                this._layer.set_cursor_type(CURSORS[hy + 1][hx + 1]);
                return;
            }
            if (containsPoint(this._rect, point)) {
                const hintCursor = cursorTypeForAnnotationHint(this._engine.getCursorHint(point));
                if (hintCursor !== null) {
                    this._layer.set_cursor_type(hintCursor);
                    return;
                }
                if (this._engine.activeTool) {
                    this._layer.set_cursor_type(
                        this._engine.activeTool === 'text' ? Clutter.CursorType.TEXT : Clutter.CursorType.CROSSHAIR
                    );
                    return;
                }
            }
        }
        const operation = this._operationAt(point);
        let cursor = Clutter.CursorType.CROSSHAIR;
        if (operation) {
            const [hx, hy] = operation;
            cursor = CURSORS[hy + 1][hx + 1];
        }
        this._layer.set_cursor_type(cursor);
    }

    _startDrag(point) {
        const [x, y] = point;
        const operation = this._operationAt(point);
        const {left, top, right, bottom} = this._bounds;
        if (!operation && (x < left || x >= right || y < top || y >= bottom)) {
            return;
        }
        const snapRect = !this._rect && !operation ? this._hoverRect : null;
        this._updateCursor(point);
        this._drag = {origin: point, operation, moved: Boolean(operation), snapRect};
        this._toolbar.hide();
        this._annotationToolbar?.hideSubbar();
        // 悬停吸附状态下按下左键时暂保留窗口高亮，直到确认移动超过点击阈值才切到自由拉框，避免单击闪屏
        if (!snapRect) {
            this._draw(this._dragRegion(point), {showHandles: false});
        }
    }

    _dragRegion(point) {
        const {origin, operation} = this._drag;
        if (!operation) {
            return regionBetween(origin, this._clampPoint(point));
        }
        const [hx, hy] = operation;
        const delta = [point[0] - origin[0], point[1] - origin[1]];
        if (hx === 0 && hy === 0) {
            return moveRegion(this._rect, delta, this._bounds);
        }
        return resizeRegion(this._rect, operation, delta, this._bounds, this._minEdge);
    }

    _endDrag(point) {
        const {operation, moved, snapRect} = this._drag;
        const rect = !operation && !moved && snapRect ? snapRect : this._dragRegion(point);
        this._drag = null;
        if (rect[2] >= this._minEdge && rect[3] >= this._minEdge) {
            this._rect = rect;
            this._hoverRect = null;
        } else if (this._hint) {
            this._hint.text = '区域太小，请重新拖动 · Esc 取消';
        }
        if (this._rect) {
            this._hoverStack = [];
            this._hoverDepth = 0;
            if (this._engine && this._annotationConfig?.initialTool && !this._initialToolApplied) {
                this._initialToolApplied = true;
                this._engine.setTool(this._engine.lastTool);
                if (this._engine.activeTool === 'mosaic' || this._engine.activeTool === 'highlighter') {
                    this._ensureMosaicSurfaceAsync();
                }
            }
            this._draw(this._rect, {showHandles: true});
            this._showToolbar();
            this._annotationToolbar?.sync();
            this._queueAnnotationRepaint();
        } else if (this._hasSnapTargets()) {
            this._refreshHoverAt(point, {preserveDepth: false});
        } else {
            this._hoverRect = null;
            this._draw(null, {showHandles: false});
        }
        this._updateCursor(point);
    }

    _draw(rect, {showHandles = Boolean(rect && !this._drag)} = {}) {
        this._visibleRect = rect;
        const [x, y, width, height] = rect ?? CANCELLED_REGION;
        const right = x + width;
        const bottom = y + height;
        const areas = [
            [0, 0, this._area.width, y],
            [0, y, x, height],
            [right, y, this._area.width - right, height],
            [0, bottom, this._area.width, this._area.height - bottom],
        ];
        for (const [index, [sx, sy, sw, sh]] of areas.entries()) {
            this._shades[index].set_position(sx, sy);
            this._shades[index].set_size(sw, sh);
            this._shades[index].visible = sw > 0 && sh > 0;
        }
        this._outline.set_position(x, y);
        this._outline.set_size(width, height);
        this._outline.visible = width > 0 && height > 0;
        for (const [index, [, , hx, hy]] of handlesFor(this._outline.visible ? rect : CANCELLED_REGION).entries()) {
            const handle = this._handles[index];
            handle.set_position(hx - HANDLE_SIZE / 2, hy - HANDLE_SIZE / 2);
            handle.visible = Boolean(this._outline.visible && showHandles);
        }
        if (this._sizeBadge) {
            if (this._outline.visible) {
                const isHoverMulti = !this._rect && !this._drag && this._hoverStack.length > 1;
                const layerHint = isHoverMulti ? ` · ${this._hoverDepth + 1}/${this._hoverStack.length}` : '';
                this._sizeBadge.text = `${Math.round(width)} × ${Math.round(height)}${layerHint}`;
                this._sizeBadge.show();
                const [, bw] = this._sizeBadge.get_preferred_width(-1);
                const [, bh] = this._sizeBadge.get_preferred_height(bw);
                const absolute = [x + this._area.x, y + this._area.y, width, height];
                const monitor = toolbarMonitor(absolute, Main.layoutManager.monitors);
                const badgeBounds = monitor ? {
                    left: monitor.x - this._area.x,
                    top: monitor.y - this._area.y,
                    right: monitor.x + monitor.width - this._area.x,
                    bottom: monitor.y + monitor.height - this._area.y,
                } : this._bounds;
                const [bx, by] = sizeBadgePosition([x, y, width, height], [bw, bh], badgeBounds);
                this._sizeBadge.set_position(bx, by);
            } else {
                this._sizeBadge.hide();
            }
        }
        if (this._hint) {
            this._hint.visible = !rect && !this._drag;
        }
    }

    _showToolbar() {
        if (!this._rect) {
            return;
        }
        const [x, y, width, height] = this._rect;
        const absolute = [x + this._area.x, y + this._area.y, width, height];
        const monitor = toolbarMonitor(absolute, Main.layoutManager.monitors);
        if (!monitor) {
            return;
        }
        this._toolbar.show();
        const [, tw] = this._toolbar.get_preferred_width(-1);
        const [, th] = this._toolbar.get_preferred_height(tw);
        const [tx, ty] = toolbarPosition(absolute, [tw, th], monitor);
        this._toolbar.set_position(tx - this._area.x, ty - this._area.y);
        this._toolbar.set_size(tw, th);
        this._annotationToolbar?.updateLayout(absolute, [tx, ty, tw, th], monitor, [this._area.x, this._area.y]);
    }

    _confirm(action) {
        if (this._rect && !this._drag) {
            if (this._textInput?.isActive()) {
                this._textInput.commit();
            }
            this._annotationToolbar?.closeColorPicker();
            const scene = this._engine ? this._engine.getRenderScene() : null;
            if (action === 'pin' && this._annotationConfig && this._background) {
                this._handoffForPin(this._rect, scene);
                return;
            }
            this.close({rect: this._rect, action, scene});
        }
    }

    /**
     * 点击「贴图」时立刻释放模态并隐藏遮罩与工具条，仅保留精准裁剪到选区区域的过渡视图，
     * 直到 PinManager 挂载真实 PinActor 时在同一帧无缝销毁，彻底消除闪烁空档。
     */
    _handoffForPin(rect, scene) {
        const grab = this._grab;
        this._clearGrabHandler();
        this._grab = null;
        if (grab && !grab.is_revoked()) {
            Main.popModal(grab);
        }
        if (this._layer && this._capturedEventId) {
            try {
                this._layer.disconnect(this._capturedEventId);
            } catch (err) {
                console.warn(`[pinshot] 断开选区事件监听失败: ${err}`);
            }
            this._capturedEventId = 0;
        }
        if (this._actionMenu) {
            this._actionMenu.destroy();
            this._actionMenu = null;
        }
        this._textInput?.destroy();
        this._textInput = null;
        this._annotationToolbar?.hideSubbar();
        this._annotationToolbar?.hideToast();
        this._toolbar?.hide();
        this._outline?.hide();
        this._sizeBadge?.hide();
        this._hint?.hide();
        for (const actor of [...(this._shades ?? []), ...(this._handles ?? [])]) {
            actor.hide();
        }

        this._handoffMode = true;
        this._handedOff = true;
        if (this._engine) {
            this._engine.clearSelection();
            this._queueAnnotationRepaint();
        }
        if (this._layer) {
            this._layer.reactive = false;
            this._layer.can_focus = false;
            this._layer.set_cursor_type(Clutter.CursorType.DEFAULT);
            this._layer.set_clip(rect[0], rect[1], rect[2], rect[3]);
        }

        let cleaned = false;
        const handoffCleanup = () => {
            if (cleaned) {
                return;
            }
            cleaned = true;
            this._cleanupAnnotationResources();
            const layer = this._layer;
            this._layer = null;
            layer?.destroy();
        };
        this._resolveSelection({rect, action: 'pin', scene, handoffCleanup});
    }

    _cleanupAnnotationResources() {
        if (this._annotationCanvas && this._annotationRepaintId) {
            try {
                this._annotationCanvas.disconnect(this._annotationRepaintId);
            } catch (err) {
                console.warn(`[pinshot] 断开选区标注画布重绘信号失败: ${err}`);
            }
            this._annotationRepaintId = 0;
        }
        this._annotationCanvas = null;
        this._textInput?.destroy();
        this._textInput = null;
        this._annotationToolbar?.destroy();
        this._annotationToolbar = null;
        this._mosaicCache?.dispose();
        this._mosaicCache = null;
        this._engine = null;
        this._annotatingPointer = false;
    }

    close(result = null) {
        if (this._handedOff) {
            return;
        }
        const grab = this._grab;
        this._clearGrabHandler();
        this._grab = null;
        if (grab && !grab.is_revoked()) {
            Main.popModal(grab);
        }
        if (this._layer && this._capturedEventId) {
            try {
                this._layer.disconnect(this._capturedEventId);
            } catch (err) {
                console.warn(`[pinshot] 断开选区事件监听失败: ${err}`);
            }
            this._capturedEventId = 0;
        }
        this._cleanupAnnotationResources();
        this._resolveSelection(result);
        const layer = this._layer;
        this._layer = null;
        layer?.destroy();
    }

    _clearGrabHandler() {
        if (this._revokedId) {
            this._grab.disconnect(this._revokedId);
            this._revokedId = 0;
        }
    }

    _resolveSelection(result) {
        const resolve = this._resolve;
        this._resolve = null;
        resolve?.(result);
    }
}
