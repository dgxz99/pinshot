import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {createActionButton} from './actionIcons.js';
import {samplePixbufColor, samplePixbufGrid} from './annotationColor.js';
import {AnnotationEngine} from './annotationEngine.js';
import {
    composeImageAnnotationsToPngBytes,
    measureTextMetrics,
    MosaicAssetCache,
    paintScene,
} from './annotationRenderer.js';
import {AnnotationTextInput} from './annotationTextInput.js';
import {
    AnnotationToolbarController,
    cursorTypeForAnnotationHint,
    loadAnnotationPreferences,
    saveAnnotationPreferences,
} from './annotationToolbar.js';
import {
    computeInitialViewport,
    imageToScreen,
    panViewport,
    screenToImage,
    zoomViewportAround,
} from './annotationViewport.js';
import {computeMaxTextureEdge} from './pinGeometry.js';
import {toolbarMonitor, toolbarPosition} from './selectionGeometry.js';
import {CAPTURE_OUTPUT_ACTIONS, parseSelectionShortcut} from './selectionShortcuts.js';

Gio._promisify(Gio.OutputStream.prototype, 'splice_async');

const DOUBLE_CLICK_MS = 320;
const DOUBLE_CLICK_MAX_DELTA = 6;
const DEFAULT_MAX_TEXTURE_EDGE = 4096;
const FRAME_BORDER_PX = 2;
const SHORTCUT_MODIFIERS = Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.META_MASK |
    Clutter.ModifierType.HYPER_MASK;

function isPointerEvent(type) {
    return type === Clutter.EventType.MOTION ||
        type === Clutter.EventType.BUTTON_PRESS ||
        type === Clutter.EventType.BUTTON_RELEASE;
}

function loadImageContent(filePath, maxEdge) {
    const [, imgW, imgH] = GdkPixbuf.Pixbuf.get_file_info(filePath);
    if (!imgW || !imgH) {
        throw new Error('无法读取待标注图片尺寸');
    }
    const pixbuf = (imgW > maxEdge || imgH > maxEdge)
        ? GdkPixbuf.Pixbuf.new_from_file_at_scale(filePath, maxEdge, maxEdge, true)
        : GdkPixbuf.Pixbuf.new_from_file(filePath);
    const width = pixbuf.get_width();
    const height = pixbuf.get_height();
    const rowstride = pixbuf.get_rowstride();
    const hasAlpha = pixbuf.get_has_alpha();
    const pixelBytes = pixbuf.read_pixel_bytes();
    const pixelFormat = hasAlpha ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888;
    const coglContext = global.stage.get_context().get_backend().get_cogl_context();
    const content = St.ImageContent.new_with_preferred_size(width, height);
    content.set_bytes(coglContext, pixelBytes, pixelFormat, width, height, rowstride);
    return {content, pixelWidth: imgW, pixelHeight: imgH};
}

/**
 * 通用无窗口内置图片标注画布：
 * - `mode === 'pin'`：已有桌面贴图原位编辑（迷你态先展开、超工作区适屏居中），支持滚轮缩放与空格/中键平移；
 * - `mode === 'longshot'`：滚动长截图适屏居中编辑，支持滚轮缩放与空格/中键平移浏览全长。
 */
export class PinshotImageAnnotator {
    constructor(pinManager, settings) {
        this._pinManager = pinManager;
        this._settings = settings;
        this._session = null;
    }

    get active() {
        return this._session !== null;
    }

    async editImage(inputPath, stream, options, owner, connection) {
        if (this.active) {
            throw new Error('请先完成或取消当前标注会话');
        }
        if (Main.sessionMode.isLocked) {
            return '';
        }
        if (!inputPath || !GLib.file_test(inputPath, GLib.FileTest.EXISTS)) {
            throw new Error('待标注源图片不存在');
        }
        this._pinManager?.clearPendingPinTransition();

        const mode = options?.mode === 'longshot' ? 'longshot' : 'pin';
        const pinId = typeof options?.pin_id === 'string' && options.pin_id ? options.pin_id : null;
        const sourceScale = Number(options?.source_scale) > 0 ? Number(options.source_scale) : 1.0;

        const monitors = Main.layoutManager.monitors.map((monitor, index) => ({
            width: monitor.width,
            height: monitor.height,
            scale: global.display.get_monitor_scale(monitor.index ?? index),
        }));
        const maxEdge = computeMaxTextureEdge(monitors, DEFAULT_MAX_TEXTURE_EDGE);
        const {content, pixelWidth, pixelHeight} = loadImageContent(inputPath, maxEdge);
        // 严格使用真实逻辑尺寸 pixel / sourceScale，与高清导出及马赛克缓存共享唯一坐标系
        const logicalWidth = pixelWidth / sourceScale;
        const logicalHeight = pixelHeight / sourceScale;

        const rawAnchorRect = Array.isArray(options?.anchor_rect) && options.anchor_rect.length === 4 &&
            options.anchor_rect.every(v => Number.isFinite(Number(v)))
            ? options.anchor_rect.map(Number)
            : null;
        const anchor = mode === 'pin' && pinId
            ? this._pinManager.getPinEditAnchor(pinId)
            : (rawAnchorRect
                ? {x: rawAnchorRect[0], y: rawAnchorRect[1], width: rawAnchorRect[2], height: rawAnchorRect[3]}
                : null);

        let monitorIdx = Main.layoutManager.currentMonitor?.index ?? Main.layoutManager.primaryIndex;
        if (Number.isInteger(anchor?.monitorIndex) && Main.layoutManager.monitors[anchor.monitorIndex]) {
            monitorIdx = anchor.monitorIndex;
        } else if (rawAnchorRect) {
            const cx = rawAnchorRect[0] + rawAnchorRect[2] / 2;
            const cy = rawAnchorRect[1] + rawAnchorRect[3] / 2;
            const matched = Main.layoutManager.monitors.findIndex(m =>
                cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height);
            if (matched >= 0) {
                monitorIdx = matched;
            }
        }
        const monitor = Main.layoutManager.monitors[monitorIdx] ?? Main.layoutManager.primaryMonitor;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index ?? monitorIdx);

        const viewport = computeInitialViewport({
            mode,
            logicalWidth,
            logicalHeight,
            workArea,
            anchor,
        });

        let hiddenPin = false;
        if (mode === 'pin' && pinId) {
            hiddenPin = Boolean(this._pinManager.setPinTemporaryHidden(pinId, true));
        }

        const session = {
            mode,
            pinId,
            inputPath,
            sourceScale,
            pixelWidth,
            pixelHeight,
            maxEdge,
            workArea,
            monitor,
            viewport,
            cancellable: new Gio.Cancellable(),
            layer: null,
            frameWidget: null,
            imageWidget: null,
            canvas: null,
            canvasRepaintId: 0,
            toolbar: null,
            engine: new AnnotationEngine(),
            annotationToolbar: null,
            textInput: null,
            mosaicCache: null,
            pixelSampler: null,
            grab: null,
            revokedId: 0,
            capturedEventId: 0,
            handoffMode: false,
            handedOff: false,
            hiddenPin,
            spacePressed: false,
            panning: null,
            annotatingPointer: false,
            smoothScrollAcc: 0,
            lastPoint: null,
            lastClickTimeUs: 0,
            lastClickPoint: null,
            resolve: null,
        };
        this._session = session;
        loadAnnotationPreferences(this._settings, session.engine);
        session.engine.setTool(session.engine.lastTool);

        try {
            session.watch = Gio.bus_watch_name_on_connection(connection, owner, Gio.BusNameWatcherFlags.NONE,
                null, () => this._closeSession(session, null));
            session.monitorsChanged = Main.layoutManager.connect('monitors-changed',
                () => this._closeSession(session, null));
            session.modeChanged = Main.sessionMode.connect('updated', () => {
                if (Main.sessionMode.isLocked) {
                    this._closeSession(session, null);
                }
            });

            this._buildOverlay(session, content);
            if (session.engine.activeTool === 'mosaic' || session.engine.activeTool === 'highlighter') {
                this._ensureMosaicCache(session);
            }

            const result = await new Promise(resolve => {
                session.resolve = resolve;
            });
            if (!result || session.cancellable.is_cancelled()) {
                return '';
            }
            // 零标注确认时直接流式转发原 PNG，避免对超长图做多余解码重编码
            if (!result.scene?.hasAnnotations) {
                const srcInput = Gio.File.new_for_path(inputPath).read(session.cancellable);
                await stream.splice_async(srcInput, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE,
                    GLib.PRIORITY_DEFAULT, session.cancellable);
            } else {
                const pngBytes = composeImageAnnotationsToPngBytes(inputPath, sourceScale, result.scene);
                const input = Gio.MemoryInputStream.new_from_bytes(pngBytes);
                await stream.splice_async(input, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE,
                    GLib.PRIORITY_DEFAULT, session.cancellable);
            }
            if (session.cancellable.is_cancelled()) {
                if (session.handedOff) {
                    this._pinManager.clearPendingPinTransition({restoreHiddenPin: true});
                }
                return '';
            }
            return result.action;
        } catch (error) {
            if (session.handedOff) {
                this._pinManager.clearPendingPinTransition({restoreHiddenPin: true});
            }
            if (session.cancellable.is_cancelled()) {
                return '';
            }
            throw error;
        } finally {
            if (!session.handedOff) {
                this._closeSession(session, null);
            }
            if (session.watch) {
                Gio.bus_unwatch_name(session.watch);
            }
            if (session.monitorsChanged) {
                Main.layoutManager.disconnect(session.monitorsChanged);
            }
            if (session.modeChanged) {
                Main.sessionMode.disconnect(session.modeChanged);
            }
            if (hiddenPin && pinId && !session.handedOff) {
                this._pinManager.setPinTemporaryHidden(pinId, false);
            }
            if (this._session === session) {
                this._session = null;
            }
        }
    }

    _buildOverlay(session, imageContent) {
        const [stageW, stageH] = global.stage.get_size();
        const layer = new St.Widget({
            name: 'pinshot-image-annotator',
            style_class: 'pinshot-annotator-backdrop',
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: stageW,
            height: stageH,
            clip_to_allocation: true,
        });
        session.layer = layer;

        // 独立外扩边框装饰层，避免 CSS border 向内压缩 imageWidget 导致与矢量画布偏移
        const frameWidget = new St.Widget({
            name: 'pinshot-annotator-frame',
            style_class: 'pinshot-annotator-frame',
            reactive: false,
        });
        session.frameWidget = frameWidget;
        layer.add_child(frameWidget);

        const imageWidget = new St.Widget({
            name: 'pinshot-annotator-image',
            reactive: false,
            content: imageContent,
            content_gravity: Clutter.ContentGravity.RESIZE_FILL,
        });
        session.imageWidget = imageWidget;
        layer.add_child(imageWidget);

        const canvas = new St.DrawingArea({
            x: 0,
            y: 0,
            width: stageW,
            height: stageH,
            reactive: false,
        });
        session.canvasRepaintId = canvas.connect('repaint', area => this._repaint(session, area));
        session.canvas = canvas;
        layer.add_child(canvas);

        session.annotationToolbar = new AnnotationToolbarController(
            layer,
            session.engine,
            this._settings,
            {
                onChange: reason => {
                    if (session.textInput?.isActive()) {
                        if (reason === 'style') {
                            session.textInput.updateStyle({
                                color: session.engine.style.color,
                                fontSize: Math.round(session.engine.style.fontSize * session.viewport.zoom),
                            });
                            session.canvas?.queue_repaint();
                            return;
                        }
                        session.textInput.commit();
                    }
                    if (session.engine.activeTool === 'mosaic' || session.engine.activeTool === 'highlighter') {
                        this._ensureMosaicCache(session);
                    }
                    this._updateCursor(session);
                    session.canvas?.queue_repaint();
                },
                requestPixelSampler: () => this._getPixelSamplerAsync(session),
                onEyedropperChange: active => {
                    if (!session.layer) {
                        return;
                    }
                    if (active) {
                        session.layer.set_cursor_type(Clutter.CursorType.CROSSHAIR);
                    } else {
                        this._updateCursor(session);
                    }
                },
            }
        );

        session.textInput = new AnnotationTextInput(layer, {
            onUpdate: (snapshot, mode) => {
                session.engine.updateTextEditingPreview(snapshot, {nativeEntry: mode === 'entry'});
                session.canvas?.queue_repaint();
            },
            onCommit: text => {
                const edit = session.engine.getRenderScene().textEditing;
                const measured = edit && text.trim() ? measureTextMetrics(text, edit.fontSize) : null;
                session.engine.commitText(text, measured ? {width: measured.width, height: measured.height} : null);
                session.layer?.grab_key_focus();
                session.annotationToolbar?.sync();
                session.canvas?.queue_repaint();
            },
            onCancel: () => {
                session.engine.cancelText();
                session.layer?.grab_key_focus();
                session.annotationToolbar?.sync();
                session.canvas?.queue_repaint();
            },
            getCursorScreenRect: snapshot => this._textCursorScreenRect(session, snapshot),
        });

        session.toolbar = this._createToolbar(session);
        layer.add_child(session.toolbar);

        Main.layoutManager.uiGroup.add_child(layer);
        session.grab = Main.pushModal(layer, {actionMode: Shell.ActionMode.SYSTEM_MODAL});
        if (session.grab.is_revoked()) {
            this._closeSession(session, null);
            throw new Error('无法进入内置标注，请先关闭其他 GNOME 弹层');
        }
        session.revokedId = session.grab.connect('notify::revoked', () => {
            if (session.grab?.is_revoked()) {
                this._closeSession(session, null);
            }
        });

        session.capturedEventId = layer.connect('captured-event', (_actor, event) => this._onEvent(session, event));
        layer.connect('destroy', () => {
            this._cleanupOverlayResources(session);
            session.layer = null;
            this._clearGrabHandler(session);
            session.grab = null;
            this._resolveSession(session, null);
        });

        this._syncViewportLayout(session);
        session.annotationToolbar.sync();
        this._updateCursor(session);
    }

    _createToolbar(session) {
        const toolbar = new St.BoxLayout({
            name: 'pinshot-annotator-toolbar',
            style_class: 'pinshot-selection-toolbar',
            reactive: true,
        });
        toolbar.set_cursor_type(Clutter.CursorType.DEFAULT);
        session.annotationToolbar.populateMainToolbar(toolbar, 'pinshot-annotator-tool');

        const outputActions = session.mode === 'pin'
            ? [
                {id: 'cancel', label: '取消'},
                {id: 'copy', label: '更新并复制 (Ctrl+C)', icon: 'copy'},
                {id: 'apply', label: '更新贴图 (Enter)', icon: 'confirm'},
            ]
            : CAPTURE_OUTPUT_ACTIONS.map(action => ({
                ...action,
                shortcut: action.key ? parseSelectionShortcut(this._settings.get_strv(action.key)[0] ?? '') : null,
            }));
        session.outputActions = outputActions;

        for (const action of outputActions) {
            const btn = createActionButton('pinshot-annotator-action', action, () => {
                if (session.textInput?.isActive()) {
                    session.textInput.commit();
                }
                if (action.id === 'cancel') {
                    this._closeSession(session, null);
                } else {
                    this._confirmSession(session, action.id);
                }
            });
            toolbar.add_child(btn);
        }
        return toolbar;
    }

    _ensureMosaicCache(session) {
        if (session.mosaicCache) {
            return;
        }
        try {
            const baseSurface = Cairo.ImageSurface.createFromPNG(session.inputPath);
            session.mosaicCache = new MosaicAssetCache(baseSurface, session.sourceScale, 0, 0, {ownsBase: true});
            session.canvas?.queue_repaint();
        } catch (err) {
            console.warn(`[pinshot] 加载马赛克/荧光笔底图失败: ${err}`);
        }
    }

    async _getPixelSamplerAsync(session) {
        if (session.pixelSampler) {
            return session.pixelSampler;
        }
        const file = Gio.File.new_for_path(session.inputPath);
        const input = await new Promise((resolve, reject) => {
            file.read_async(GLib.PRIORITY_DEFAULT, session.cancellable, (_src, res) => {
                try {
                    resolve(file.read_finish(res));
                } catch (err) {
                    reject(err);
                }
            });
        });
        let pixbuf;
        try {
            const limit = Math.max(512, Number(session.maxEdge) || DEFAULT_MAX_TEXTURE_EDGE);
            const needsDownscale = session.pixelWidth > limit || session.pixelHeight > limit;
            pixbuf = await new Promise((resolve, reject) => {
                const onDone = (_src, res) => {
                    try {
                        resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
                    } catch (err) {
                        reject(err);
                    }
                };
                if (needsDownscale) {
                    GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                        input, limit, limit, true, session.cancellable, onDone
                    );
                } else {
                    GdkPixbuf.Pixbuf.new_from_stream_async(input, session.cancellable, onDone);
                }
            });
        } finally {
            input.close(null);
        }
        const pixels = pixbuf.get_pixels();
        const width = pixbuf.get_width();
        const height = pixbuf.get_height();
        const rowstride = pixbuf.get_rowstride();
        const channels = pixbuf.get_n_channels();
        session.pixelSampler = {
            sampleAt(stageX, stageY) {
                const vp = session.viewport;
                if (!vp || stageX < vp.x || stageX > vp.x + vp.width || stageY < vp.y || stageY > vp.y + vp.height) {
                    return null;
                }
                const [ix, iy] = screenToImage([stageX, stageY], vp);
                const px = Math.round(ix * (width / Math.max(1, vp.logicalWidth)));
                const py = Math.round(iy * (height / Math.max(1, vp.logicalHeight)));
                const color = samplePixbufColor(pixels, width, height, rowstride, channels, px, py);
                if (!color) {
                    return null;
                }
                const grid = samplePixbufGrid(pixels, width, height, rowstride, channels, px, py, 5);
                return {...color, grid};
            },
        };
        return session.pixelSampler;
    }

    _syncViewportLayout(session) {
        const vp = session.viewport;
        const x = Math.round(vp.x);
        const y = Math.round(vp.y);
        const w = Math.max(1, Math.round(vp.width));
        const h = Math.max(1, Math.round(vp.height));
        session.frameWidget.set_position(x - FRAME_BORDER_PX, y - FRAME_BORDER_PX);
        session.frameWidget.set_size(w + FRAME_BORDER_PX * 2, h + FRAME_BORDER_PX * 2);
        session.imageWidget.set_position(x, y);
        session.imageWidget.set_size(w, h);

        const rect = [x, y, w, h];
        const monitor = toolbarMonitor(rect, Main.layoutManager.monitors) ?? session.monitor;
        session.toolbar.show();
        const [, tw] = session.toolbar.get_preferred_width(-1);
        const [, th] = session.toolbar.get_preferred_height(tw);
        const [tx, ty] = toolbarPosition(rect, [tw, th], monitor);
        session.toolbar.set_position(tx, ty);
        session.toolbar.set_size(tw, th);
        session.annotationToolbar.updateLayout(rect, [tx, ty, tw, th], monitor, [0, 0]);
        session.canvas?.queue_repaint();
    }

    _repaint(session, area) {
        const scene = session.engine.getRenderScene();
        if (!scene.hasAnnotations && !scene.draft && !scene.textEditing) {
            return;
        }
        const cr = area.get_context();
        try {
            const vp = session.viewport;
            cr.save();
            cr.rectangle(vp.x, vp.y, vp.width, vp.height);
            cr.clip();
            cr.translate(vp.x, vp.y);
            cr.scale(vp.zoom, vp.zoom);
            paintScene(cr, scene, session.mosaicCache, {interactive: !session.handoffMode});
            cr.restore();
        } finally {
            cr.$dispose();
        }
    }

    _textCursorScreenRect(session, snapshot) {
        const edit = session.engine.getRenderScene().textEditing;
        if (!edit) {
            return null;
        }
        const metrics = measureTextMetrics(snapshot?.text ?? '', edit.fontSize, snapshot?.caretIndex ?? 0);
        const [sx, sy] = imageToScreen([edit.x + metrics.caret.x, edit.y + metrics.caret.y], session.viewport);
        return {
            x: sx,
            y: sy,
            width: Math.max(2, metrics.caret.width * session.viewport.zoom),
            height: Math.max(16, metrics.caret.height * session.viewport.zoom),
        };
    }

    _startTextInput(session, editInfo) {
        const [sx, sy] = imageToScreen([editInfo.x, editInfo.y], session.viewport);
        session.textInput.start(editInfo.initialText ?? '', {
            fontSize: Math.round((editInfo.fontSize ?? 18) * session.viewport.zoom),
            color: editInfo.color,
        }, {
            x: sx,
            y: sy,
            width: 2,
            height: Math.max(16, Math.round((editInfo.fontSize ?? 18) * 1.35 * session.viewport.zoom)),
        });
        session.annotationToolbar.sync();
        session.canvas?.queue_repaint();
    }

    _onEvent(session, event) {
        const type = event.type();
        if (!session.layer || type === Clutter.EventType.ENTER || type === Clutter.EventType.LEAVE) {
            return Clutter.EVENT_PROPAGATE;
        }

        if (session.annotationToolbar?.isEyedropping()) {
            if (isPointerEvent(type)) {
                session.annotationToolbar.handleEyedropperPointerEvent(type, event);
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.KEY_PRESS) {
                session.annotationToolbar.handleEyedropperKeyEvent(event);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_STOP;
        }

        if (session.annotationToolbar?.isColorPickerDragging() && isPointerEvent(type)) {
            if (session.annotationToolbar.handleColorPickerPointerEvent(type, event)) {
                return Clutter.EVENT_STOP;
            }
        }
        if (session.annotationToolbar?.isColorPickerOpen()) {
            if (type === Clutter.EventType.KEY_PRESS &&
                session.annotationToolbar.handleColorPickerKey(event, {allowPaste: !session.textInput?.isActive()})) {
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const target = global.stage.get_event_actor(event);
                if (!session.annotationToolbar.containsActor(target)) {
                    const onMainToolbar = Boolean(target && session.toolbar.contains(target));
                    session.annotationToolbar.closeColorPicker();
                    if (!onMainToolbar) {
                        return Clutter.EVENT_STOP;
                    }
                }
            }
        }

        if (session.textInput?.isActive()) {
            if (type === Clutter.EventType.KEY_PRESS || type === Clutter.EventType.KEY_RELEASE) {
                return session.textInput.handleKeyEvent(event);
            }
            if (isPointerEvent(type)) {
                const target = global.stage.get_event_actor(event);
                if (session.textInput.containsActor(target)) {
                    return Clutter.EVENT_PROPAGATE;
                }
                if (target && session.annotationToolbar.containsActor(target)) {
                    return Clutter.EVENT_PROPAGATE;
                }
                if (type === Clutter.EventType.BUTTON_PRESS) {
                    if (event.get_button() === Clutter.BUTTON_SECONDARY) {
                        session.textInput.cancel();
                        return Clutter.EVENT_STOP;
                    }
                    const onToolbar = Boolean(target && session.toolbar.contains(target));
                    session.textInput.commit();
                    return onToolbar ? Clutter.EVENT_PROPAGATE : Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.KEY_PRESS) {
            this._onKeyPress(session, event);
        } else if (type === Clutter.EventType.KEY_RELEASE) {
            if (event.get_key_symbol() === Clutter.KEY_space) {
                session.spacePressed = false;
                this._updateCursor(session);
            }
        } else if (type === Clutter.EventType.SCROLL) {
            this._onScroll(session, event);
        } else if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_SECONDARY) {
            if (session.panning) {
                session.panning = null;
                this._updateCursor(session);
            } else {
                this._handleDismissal(session, session.engine.handleSecondaryClick(), '再点一次右键放弃当前标注');
            }
        } else if (isPointerEvent(type)) {
            if (!session.panning && !session.annotatingPointer) {
                const target = global.stage.get_event_actor(event);
                if (target && (session.toolbar.contains(target) || session.annotationToolbar.containsActor(target))) {
                    return Clutter.EVENT_PROPAGATE;
                }
            }
            this._onPointer(session, type, event);
        }
        return Clutter.EVENT_STOP;
    }

    _handleDismissal(session, decision, toastText) {
        if (decision.type === 'cancel-session') {
            this._closeSession(session, null);
            return;
        }
        if (decision.type === 'warn-discard') {
            session.annotationToolbar.showToast(toastText, session.monitor);
            return;
        }
        if (decision.stage === 'cancel-draft' || decision.stage === 'cancel-interaction') {
            session.annotatingPointer = false;
        }
        session.annotationToolbar.hideToast();
        session.annotationToolbar.sync();
        session.canvas?.queue_repaint();
        this._updateCursor(session);
    }

    _onKeyPress(session, event) {
        const key = event.get_key_symbol();
        if (key === Clutter.KEY_space) {
            session.spacePressed = true;
            this._updateCursor(session);
            return;
        }
        if (key === Clutter.KEY_Escape) {
            if (session.panning) {
                session.panning = null;
                this._updateCursor(session);
            } else {
                this._handleDismissal(session, session.engine.handleEscape(), '再按一次 Esc 放弃当前标注');
            }
            return;
        }
        // 拖拽绘制或平移进行中，屏蔽撤销/删除/切换工具等快捷键，避免污染撤销栈
        if (session.annotatingPointer || session.panning) {
            return;
        }

        const modifiers = event.get_state() & SHORTCUT_MODIFIERS;
        const hasControl = Boolean(modifiers & Clutter.ModifierType.CONTROL_MASK);
        const hasShift = Boolean(modifiers & Clutter.ModifierType.SHIFT_MASK);
        const hasAlt = Boolean(modifiers & Clutter.ModifierType.MOD1_MASK);
        const unicode = Clutter.keysym_to_unicode(key);
        const character = unicode > 0 ? String.fromCodePoint(unicode).toLowerCase() : '';

        let engineKey = character;
        if (key === Clutter.KEY_Delete) {
            engineKey = 'Delete';
        } else if (key === Clutter.KEY_BackSpace) {
            engineKey = 'Backspace';
        }
        const handled = session.engine.handleKey({
            key: engineKey,
            control: hasControl,
            shift: hasShift,
            alt: hasAlt,
        });
        if (handled.type !== 'unhandled') {
            if (handled.type === 'tool-changed') {
                saveAnnotationPreferences(this._settings, session.engine);
                if (handled.tool === 'mosaic' || handled.tool === 'highlighter') {
                    this._ensureMosaicCache(session);
                }
            }
            session.annotationToolbar.hideToast();
            session.annotationToolbar.sync();
            session.canvas?.queue_repaint();
            this._updateCursor(session);
            return;
        }

        if (modifiers === 0 && (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter)) {
            this._confirmSession(session, session.mode === 'pin' ? 'apply' : 'pin');
            return;
        }
        // 长截图画布优先匹配用户在首选项自定义的框选输出快捷键（与区域截图行为严格一致）
        if (session.mode === 'longshot') {
            const matched = session.outputActions.find(({shortcut}) => {
                if (!shortcut) {
                    return false;
                }
                const sm = (shortcut.control ? Clutter.ModifierType.CONTROL_MASK : 0) |
                    (shortcut.shift ? Clutter.ModifierType.SHIFT_MASK : 0);
                return modifiers === sm &&
                    (shortcut.key.length === 1 ? shortcut.key === character : key === Clutter[`KEY_${shortcut.key}`]);
            });
            if (matched) {
                this._confirmSession(session, matched.id);
                return;
            }
        }
        if (session.mode === 'pin' && hasControl && !hasShift && !hasAlt && character === 'c') {
            this._confirmSession(session, 'copy');
            return;
        }
        if (hasControl && !hasShift && !hasAlt && character === 's') {
            if (session.mode === 'longshot') {
                this._confirmSession(session, 'save');
            } else {
                this._confirmSession(session, 'apply');
            }
        }
    }

    _readScrollStep(session, event) {
        const dir = event.get_scroll_direction();
        if (dir === Clutter.ScrollDirection.UP) {
            session.smoothScrollAcc = 0;
            return 1;
        }
        if (dir === Clutter.ScrollDirection.DOWN) {
            session.smoothScrollAcc = 0;
            return -1;
        }
        if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = event.get_scroll_delta();
            if (!Number.isFinite(dy) || dy === 0) {
                return 0;
            }
            session.smoothScrollAcc += dy;
            if (Math.abs(session.smoothScrollAcc) < 0.35) {
                return 0;
            }
            const step = session.smoothScrollAcc < 0 ? 1 : -1;
            session.smoothScrollAcc = 0;
            return step;
        }
        return 0;
    }

    _onScroll(session, event) {
        const step = this._readScrollStep(session, event);
        if (step === 0) {
            return;
        }
        const state = event.get_state();
        const adjustMod = Boolean(state & (Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.SHIFT_MASK));
        // 在缩放/平移画布（长截图与已有贴图）中，无修饰键滚轮默认围绕指针缩放画布；按 Ctrl/Shift+滚轮微调工具粗细或字号
        if (adjustMod && (session.engine.activeTool || session.engine.getRenderScene().selectedId !== null)) {
            if (session.engine.adjustSizeByWheel(step)) {
                saveAnnotationPreferences(this._settings, session.engine);
                session.annotationToolbar.sync();
                session.canvas?.queue_repaint();
            }
            return;
        }
        const [sx, sy] = event.get_coords();
        const factor = step > 0 ? 1.12 : (1 / 1.12);
        session.viewport = zoomViewportAround(session.viewport, session.viewport.zoom * factor, [sx, sy], session.workArea);
        this._syncViewportLayout(session);
    }

    _pointInsideImage(session, [sx, sy]) {
        const vp = session.viewport;
        return sx >= vp.x && sx <= vp.x + vp.width && sy >= vp.y && sy <= vp.y + vp.height;
    }

    _onPointer(session, type, event) {
        const [sx, sy] = event.get_coords();
        session.lastPoint = [sx, sy];

        if (type === Clutter.EventType.BUTTON_PRESS) {
            const button = event.get_button();
            if (button === Clutter.BUTTON_MIDDLE || (button === Clutter.BUTTON_PRIMARY && session.spacePressed)) {
                session.panning = {last: [sx, sy]};
                this._updateCursor(session);
                return;
            }
            if (button !== Clutter.BUTTON_PRIMARY) {
                return;
            }
            session.annotationToolbar.hideToast();
            if (!this._pointInsideImage(session, [sx, sy])) {
                if (!session.engine.activeTool) {
                    session.panning = {last: [sx, sy]};
                    this._updateCursor(session);
                }
                return;
            }
            const imgPt = screenToImage([sx, sy], session.viewport);
            const nowUs = GLib.get_monotonic_time();
            const isDouble = session.lastClickPoint &&
                (nowUs - session.lastClickTimeUs) / 1000 <= DOUBLE_CLICK_MS &&
                Math.hypot(sx - session.lastClickPoint[0], sy - session.lastClickPoint[1]) <= DOUBLE_CLICK_MAX_DELTA;
            session.lastClickTimeUs = nowUs;
            session.lastClickPoint = [sx, sy];

            if (isDouble) {
                const dbl = session.engine.doubleClick(imgPt);
                if (dbl.type === 'editing-text') {
                    this._startTextInput(session, dbl);
                    return;
                }
            }

            const res = session.engine.pointerDown(imgPt);
            if (res.type === 'editing-text') {
                this._startTextInput(session, res);
                return;
            }
            if (res.type === 'committed') {
                session.annotationToolbar.sync();
                session.canvas?.queue_repaint();
                return;
            }
            if (res.type === 'drawing' || res.type === 'moving' || res.type === 'resizing') {
                session.annotatingPointer = true;
                if (session.engine.activeTool === 'mosaic' || session.engine.activeTool === 'highlighter') {
                    this._ensureMosaicCache(session);
                }
                session.canvas?.queue_repaint();
                this._updateCursor(session, [sx, sy]);
                return;
            }
            session.panning = {last: [sx, sy]};
            session.annotationToolbar.sync();
            session.canvas?.queue_repaint();
            this._updateCursor(session);
            return;
        }

        if (type === Clutter.EventType.MOTION) {
            if (session.panning) {
                const dx = sx - session.panning.last[0];
                const dy = sy - session.panning.last[1];
                session.panning.last = [sx, sy];
                session.viewport = panViewport(session.viewport, [dx, dy], session.workArea);
                this._syncViewportLayout(session);
                return;
            }
            if (session.annotatingPointer) {
                const imgPt = screenToImage([sx, sy], session.viewport);
                session.engine.pointerMove(imgPt);
                session.canvas?.queue_repaint();
                return;
            }
            this._updateCursor(session, [sx, sy]);
            return;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE) {
            if (session.panning) {
                session.panning = null;
                this._updateCursor(session);
                return;
            }
            if (session.annotatingPointer) {
                session.annotatingPointer = false;
                const imgPt = screenToImage([sx, sy], session.viewport);
                session.engine.pointerUp(imgPt);
                session.annotationToolbar.sync();
                session.canvas?.queue_repaint();
                this._updateCursor(session);
            }
        }
    }

    _updateCursor(session, screenPoint = session.lastPoint) {
        if (!session.layer) {
            return;
        }
        if (session.annotationToolbar?.isEyedropping()) {
            session.layer.set_cursor_type(Clutter.CursorType.CROSSHAIR);
            return;
        }
        if (session.panning || session.spacePressed) {
            session.layer.set_cursor_type(Clutter.CursorType.MOVE);
            return;
        }
        if (session.annotatingPointer) {
            const activeCursor = cursorTypeForAnnotationHint(session.engine.getCursorHint(null));
            session.layer.set_cursor_type(activeCursor ?? Clutter.CursorType.CROSSHAIR);
            return;
        }
        if (screenPoint && this._pointInsideImage(session, screenPoint)) {
            const imgPt = screenToImage(screenPoint, session.viewport);
            const hintCursor = cursorTypeForAnnotationHint(session.engine.getCursorHint(imgPt));
            if (hintCursor !== null) {
                session.layer.set_cursor_type(hintCursor);
                return;
            }
        }
        const tool = session.engine.activeTool;
        if (!tool) {
            session.layer.set_cursor_type(Clutter.CursorType.DEFAULT);
        } else if (tool === 'text') {
            session.layer.set_cursor_type(Clutter.CursorType.TEXT);
        } else {
            session.layer.set_cursor_type(Clutter.CursorType.CROSSHAIR);
        }
    }

    _confirmSession(session, action) {
        if (session.textInput?.isActive()) {
            session.textInput.commit();
        }
        session.annotationToolbar?.closeColorPicker();
        const scene = session.engine.getRenderScene();
        if (session.mode === 'pin' && session.pinId && (action === 'apply' || action === 'copy')) {
            this._handoffToPin(session, action, scene, {
                hiddenPinId: session.hiddenPin ? session.pinId : null,
                expectedPinId: session.pinId,
                expectedKind: null,
                overrideGeometry: null,
            });
            return;
        }
        if (session.mode === 'longshot' && action === 'pin') {
            this._handoffToPin(session, action, scene, {
                hiddenPinId: null,
                expectedPinId: null,
                expectedKind: 'longshot',
                overrideGeometry: {
                    x: session.viewport.x,
                    y: session.viewport.y,
                    scale: session.viewport.zoom,
                },
            });
            return;
        }
        this._closeSession(session, {action, scene});
    }

    /** 贴图原位更新或长截图标注转贴图时保持无闪烁过渡视图，直到真实贴图在同一帧挂载后撤掉 */
    _handoffToPin(session, action, scene, {
        hiddenPinId = null,
        expectedPinId = null,
        expectedKind = null,
        overrideGeometry = null,
    } = {}) {
        const grab = session.grab;
        this._clearGrabHandler(session);
        session.grab = null;
        if (grab && !grab.is_revoked()) {
            Main.popModal(grab);
        }
        if (session.layer && session.capturedEventId) {
            try {
                session.layer.disconnect(session.capturedEventId);
            } catch (err) {
                console.warn(`[pinshot] 断开标注层事件监听失败: ${err}`);
            }
            session.capturedEventId = 0;
        }
        session.textInput?.destroy();
        session.textInput = null;
        session.annotationToolbar?.hideSubbar();
        session.annotationToolbar?.hideToast();
        session.toolbar?.hide();
        session.frameWidget?.hide();

        session.handoffMode = true;
        session.handedOff = true;
        session.engine.clearSelection();
        session.canvas?.queue_repaint();

        if (session.layer) {
            session.layer.remove_style_class_name('pinshot-annotator-backdrop');
            session.layer.reactive = false;
            session.layer.can_focus = false;
            session.layer.set_cursor_type(Clutter.CursorType.DEFAULT);
        }

        let cleaned = false;
        const cleanup = () => {
            if (cleaned) {
                return;
            }
            cleaned = true;
            this._cleanupOverlayResources(session);
            const layer = session.layer;
            session.layer = null;
            layer?.destroy();
        };
        this._pinManager.setPendingPinTransition(cleanup, {
            hiddenPinId,
            expectedPinId,
            expectedKind,
            overrideGeometry,
        });
        this._resolveSession(session, {action, scene});
    }

    _cleanupOverlayResources(session) {
        if (session.canvas && session.canvasRepaintId) {
            try {
                session.canvas.disconnect(session.canvasRepaintId);
            } catch (err) {
                console.warn(`[pinshot] 断开标注画布重绘信号失败: ${err}`);
            }
            session.canvasRepaintId = 0;
        }
        session.canvas = null;
        if (session.imageWidget) {
            session.imageWidget.content = null;
            session.imageWidget = null;
        }
        session.frameWidget = null;
        session.textInput?.destroy();
        session.textInput = null;
        session.annotationToolbar?.destroy();
        session.annotationToolbar = null;
        session.mosaicCache?.dispose();
        session.mosaicCache = null;
        session.pixelSampler = null;
    }

    _clearGrabHandler(session) {
        if (session.revokedId && session.grab) {
            try {
                session.grab.disconnect(session.revokedId);
            } catch (err) {
                console.warn(`[pinshot] 断开标注模态 grab 信号失败: ${err}`);
            }
            session.revokedId = 0;
        }
    }

    _resolveSession(session, result) {
        const resolve = session.resolve;
        session.resolve = null;
        resolve?.(result);
    }

    _closeSession(session, result) {
        if (!session) {
            return;
        }
        if (session.handedOff) {
            if (!result) {
                session.cancellable.cancel();
                this._pinManager?.clearPendingPinTransition({restoreHiddenPin: true});
            }
            return;
        }
        if (!result) {
            session.cancellable.cancel();
        }
        const grab = session.grab;
        this._clearGrabHandler(session);
        session.grab = null;
        if (grab && !grab.is_revoked()) {
            Main.popModal(grab);
        }
        if (session.layer && session.capturedEventId) {
            try {
                session.layer.disconnect(session.capturedEventId);
            } catch (err) {
                console.warn(`[pinshot] 断开标注层事件监听失败: ${err}`);
            }
            session.capturedEventId = 0;
        }
        this._cleanupOverlayResources(session);
        this._resolveSession(session, result);
        const layer = session.layer;
        session.layer = null;
        layer?.destroy();
    }

    destroy() {
        if (this._session) {
            this._closeSession(this._session, null);
            this._session = null;
        }
    }
}
