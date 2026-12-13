import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {hexToHsv, hexToRgb, hsvToHex, hsvToRgb, normalizeHexColor} from './annotationColor.js';
import {colorPopoverPosition, eyedropperLoupePosition} from './annotationViewport.js';

const ICON_DIR = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('icons');
const SV_WIDTH = 192;
const SV_HEIGHT = 122;
const HUE_HEIGHT = 14;
const LOUPE_GRID_RADIUS = 5;
const LOUPE_GRID_COUNT = LOUPE_GRID_RADIUS * 2 + 1;
const LOUPE_CELL_PX = 9;
const LOUPE_GRID_SIZE = LOUPE_GRID_COUNT * LOUPE_CELL_PX;
const LOUPE_PAD = 6;
const LOUPE_WIDTH = LOUPE_GRID_SIZE + LOUPE_PAD * 2;
const LOUPE_HEIGHT = LOUPE_GRID_SIZE + LOUPE_PAD * 2 + 26;

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function roundedRect(cr, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    cr.newPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

function monitorAtPoint(x, y) {
    for (const m of Main.layoutManager.monitors) {
        if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height) {
            return m;
        }
    }
    return Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
}

/**
 * 纯 GNOME Shell 无窗口 HSV 自定义颜色弹层（含屏幕/图像吸管取色放大镜）：
 * - 挂载在标注层顶层容器，支持 2D 饱和度/亮度面板、1D 彩虹色相条、吸管取色、十六进制色值与最近自定义色；
 * - 拖拽期间实时预览当前图元/文字颜色，仅在首次变动记录单步撤销并松手写入最近自定义色。
 */
export class AnnotationColorPicker {
    constructor(parentLayer, {
        onColorPreview,
        onColorCommit,
        onClose,
        requestPixelSampler = null,
        onEyedropperChange = null,
    } = {}) {
        this._parentLayer = parentLayer;
        this._onColorPreview = onColorPreview;
        this._onColorCommit = onColorCommit;
        this._onClose = onClose;
        this._requestPixelSampler = requestPixelSampler;
        this._onEyedropperChange = onEyedropperChange;

        this._open = false;
        this._draggingMode = null; // null | 'sv' | 'hue'
        this._pushedDragHistory = false;
        this._hsv = {h: 0, s: 1, v: 1};
        this._hex = '#ff3b30';
        this._recentColors = [];
        this._areaOffset = [0, 0];
        this._lastSubbarRect = null;
        this._lastMonitor = null;

        this._eyedropping = false;
        this._eyedropperToken = 0;
        this._pixelSampler = null;
        this._loupeSample = null;
        this._loupe = null;
        this._loupeRepaintId = 0;

        this._popover = new St.BoxLayout({
            name: 'pinshot-color-popover',
            style_class: 'pinshot-color-popover',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            visible: false,
        });
        this._popover.set_cursor_type(Clutter.CursorType.DEFAULT);

        this._svArea = new St.DrawingArea({
            style_class: 'pinshot-color-sv-area',
            width: SV_WIDTH,
            height: SV_HEIGHT,
            reactive: true,
        });
        this._svRepaintId = this._svArea.connect('repaint', area => this._repaintSv(area));
        this._svPressId = this._svArea.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY) {
                return Clutter.EVENT_PROPAGATE;
            }
            this._draggingMode = 'sv';
            this._pushedDragHistory = false;
            this._updateSvFromStage(event.get_coords());
            return Clutter.EVENT_STOP;
        });
        this._popover.add_child(this._svArea);

        this._hueArea = new St.DrawingArea({
            style_class: 'pinshot-color-hue-area',
            width: SV_WIDTH,
            height: HUE_HEIGHT,
            reactive: true,
        });
        this._hueRepaintId = this._hueArea.connect('repaint', area => this._repaintHue(area));
        this._huePressId = this._hueArea.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY) {
                return Clutter.EVENT_PROPAGATE;
            }
            this._draggingMode = 'hue';
            this._pushedDragHistory = false;
            this._updateHueFromStage(event.get_coords());
            return Clutter.EVENT_STOP;
        });
        this._popover.add_child(this._hueArea);

        const footer = new St.BoxLayout({
            style_class: 'pinshot-color-footer',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._previewDot = new St.Widget({
            style_class: 'pinshot-color-preview-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hexLabel = new St.Label({
            text: '#FF3B30',
            style_class: 'pinshot-color-hex',
            y_align: Clutter.ActorAlign.CENTER,
        });
        footer.add_child(this._previewDot);
        footer.add_child(this._hexLabel);

        if (typeof this._requestPixelSampler === 'function') {
            const gicon = new Gio.FileIcon({file: ICON_DIR.get_child('color-eyedropper-symbolic.svg')});
            const eyedropperBtn = new St.Button({
                child: new St.Icon({icon_size: 14, gicon}),
                style_class: 'pinshot-color-eyedropper-btn',
                reactive: true,
                track_hover: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            eyedropperBtn.set_accessible_name('Eyedropper');
            eyedropperBtn.connect('clicked', () => {
                this._startEyedropperAsync();
            });
            footer.add_child(eyedropperBtn);
        }

        this._recentBox = new St.BoxLayout({
            style_class: 'pinshot-color-recent-box',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        footer.add_child(this._recentBox);
        this._popover.add_child(footer);

        this._parentLayer.add_child(this._popover);
    }

    get isOpen() {
        return this._open;
    }

    get isDragging() {
        return this._open && this._draggingMode !== null;
    }

    get isEyedropping() {
        return this._eyedropping;
    }

    containsActor(actor) {
        if (!this._open || !actor || !this._popover || !this._popover.visible) {
            return false;
        }
        return actor === this._popover || this._popover.contains(actor);
    }

    open(hex, recentColors, subbarRect, monitor, areaOffset = [0, 0]) {
        this._stopEyedropper({reopenPopover: false});
        this._open = true;
        this._draggingMode = null;
        this._pushedDragHistory = false;
        this._lastSubbarRect = subbarRect;
        this._lastMonitor = monitor;
        this._areaOffset = areaOffset;
        this.syncColor(hex, recentColors);
        this._popover.show();
        this.reposition(subbarRect, monitor, areaOffset);
    }

    reposition(subbarRect, monitor, areaOffset = [0, 0]) {
        this._lastSubbarRect = subbarRect;
        this._lastMonitor = monitor;
        this._areaOffset = areaOffset;
        if (!this._open || !this._popover || !this._popover.visible || !subbarRect || !monitor) {
            return;
        }
        // 由父层按实时自然尺寸分配，确保最近自定义色增减时弹层随内容自适应
        this._popover.ensure_style();
        const [, rawW] = this._popover.get_preferred_width(-1);
        const [, rawH] = this._popover.get_preferred_height(rawW);
        const pw = Math.ceil(rawW);
        const ph = Math.ceil(rawH);
        const [px, py] = colorPopoverPosition(subbarRect, [pw, ph], monitor);
        const [ox, oy] = areaOffset;
        this._popover.set_position(px - ox, py - oy);
        this._parentLayer?.set_child_above_sibling(this._popover, null);
    }

    syncColor(hex, recentColors = null) {
        const normalized = normalizeHexColor(hex) ?? '#ff3b30';
        this._hex = normalized;
        if (!this._draggingMode) {
            const nextHsv = hexToHsv(normalized);
            // 灰阶色相为 0 时保留当前色相条位置，避免滑块来回跳动
            if (nextHsv.s > 1e-4) {
                this._hsv.h = nextHsv.h;
            }
            this._hsv.s = nextHsv.s;
            this._hsv.v = nextHsv.v;
        }
        let recentUpdated = false;
        if (Array.isArray(recentColors)) {
            this._recentColors = recentColors;
            this._rebuildRecentSwatches();
            recentUpdated = true;
        }
        this._syncReadout();
        this._svArea?.queue_repaint();
        this._hueArea?.queue_repaint();
        if (recentUpdated && this._open && this._popover?.visible) {
            this.reposition(this._lastSubbarRect, this._lastMonitor, this._areaOffset);
        }
    }

    close({notify = false} = {}) {
        this._stopEyedropper({reopenPopover: false});
        if (!this._open) {
            return;
        }
        this._open = false;
        this._draggingMode = null;
        this._pushedDragHistory = false;
        this._popover?.hide();
        if (notify) {
            this._onClose?.();
        }
    }

    async _startEyedropperAsync() {
        if (!this._requestPixelSampler || !this._parentLayer) {
            return;
        }
        this._draggingMode = null;
        this._pushedDragHistory = false;
        const token = ++this._eyedropperToken;
        let sampler = null;
        try {
            sampler = await this._requestPixelSampler();
        } catch (err) {
            console.warn(`[pinshot] 初始化吸管取色失败: ${err}`);
            return;
        }
        if (token !== this._eyedropperToken || !this._parentLayer || !sampler) {
            return;
        }
        // 异步等待采样器期间用户可能按下 SV/Hue 面板，进入吸管态前必须复位拖拽状态
        this._draggingMode = null;
        this._pushedDragHistory = false;
        this._pixelSampler = sampler;
        this._eyedropping = true;
        this._popover?.hide();
        this._ensureLoupe();
        const [px, py] = global.get_pointer();
        this._updateLoupeAt(px, py);
        this._loupe.show();
        this._parentLayer.set_child_above_sibling(this._loupe, null);
        this._onEyedropperChange?.(true);
    }

    _stopEyedropper({reopenPopover = false} = {}) {
        this._eyedropperToken += 1;
        const wasActive = this._eyedropping;
        this._eyedropping = false;
        this._loupeSample = null;
        this._loupe?.hide();
        if (wasActive) {
            this._onEyedropperChange?.(false);
            if (reopenPopover && this._open && this._popover) {
                this._popover.show();
                this.reposition(this._lastSubbarRect, this._lastMonitor, this._areaOffset);
            }
        }
    }

    _ensureLoupe() {
        if (this._loupe || !this._parentLayer) {
            return;
        }
        this._loupe = new St.DrawingArea({
            name: 'pinshot-eyedropper-loupe',
            width: LOUPE_WIDTH,
            height: LOUPE_HEIGHT,
            reactive: false,
            visible: false,
        });
        this._loupeRepaintId = this._loupe.connect('repaint', area => this._repaintLoupe(area));
        this._parentLayer.add_child(this._loupe);
    }

    _updateLoupeAt(stageX, stageY) {
        if (!this._loupe || !this._pixelSampler) {
            return;
        }
        this._loupeSample = this._pixelSampler.sampleAt(stageX, stageY);
        const monitor = monitorAtPoint(stageX, stageY) ?? this._lastMonitor;
        if (monitor) {
            const [lx, ly] = eyedropperLoupePosition([stageX, stageY], [LOUPE_WIDTH, LOUPE_HEIGHT], monitor);
            const [ox, oy] = this._areaOffset;
            this._loupe.set_position(lx - ox, ly - oy);
        }
        this._loupe.queue_repaint();
    }

    handleEyedropperPointerEvent(type, event) {
        if (!this._eyedropping) {
            return false;
        }
        const [stageX, stageY] = event.get_coords();
        if (type === Clutter.EventType.MOTION) {
            this._updateLoupeAt(stageX, stageY);
            return true;
        }
        if (type === Clutter.EventType.BUTTON_PRESS) {
            const button = event.get_button();
            if (button === Clutter.BUTTON_SECONDARY) {
                this._stopEyedropper({reopenPopover: true});
                return true;
            }
            if (button === Clutter.BUTTON_PRIMARY) {
                this._updateLoupeAt(stageX, stageY);
                const picked = this._loupeSample?.hex ?? null;
                this._stopEyedropper({reopenPopover: false});
                if (picked) {
                    this._hex = picked;
                    this._hsv = hexToHsv(picked);
                    this._syncReadout();
                    this._open = false;
                    this._popover?.hide();
                    this._onColorCommit?.(picked, {recordHistory: true});
                    this._onClose?.();
                } else if (this._open && this._popover) {
                    this._popover.show();
                    this.reposition(this._lastSubbarRect, this._lastMonitor, this._areaOffset);
                }
                return true;
            }
        }
        return true;
    }

    handleEyedropperKeyEvent(event) {
        if (!this._eyedropping) {
            return false;
        }
        if (event.get_key_symbol() === Clutter.KEY_Escape) {
            this._stopEyedropper({reopenPopover: true});
        }
        return true;
    }

    /** 在 SV 面板或色相条拖拽期间持续追踪指针，即便拖出弹层边界也保持丝滑 */
    handlePointerEvent(type, event) {
        if (!this.isDragging) {
            return false;
        }
        if (type === Clutter.EventType.MOTION) {
            if (this._draggingMode === 'sv') {
                this._updateSvFromStage(event.get_coords());
            } else if (this._draggingMode === 'hue') {
                this._updateHueFromStage(event.get_coords());
            }
            return true;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === Clutter.BUTTON_PRIMARY) {
            if (this._draggingMode === 'sv') {
                this._updateSvFromStage(event.get_coords());
            } else if (this._draggingMode === 'hue') {
                this._updateHueFromStage(event.get_coords());
            }
            this._draggingMode = null;
            this._onColorCommit?.(this._hex, {recordHistory: !this._pushedDragHistory});
            this._pushedDragHistory = false;
            return true;
        }
        return false;
    }

    /** 弹层开启时支持 Esc 收起以及非文本编辑态下 Ctrl+V 直接粘贴 #RRGGBB 色值 */
    handleKeyEvent(event, {allowPaste = true} = {}) {
        if (!this._open) {
            return false;
        }
        const key = event.get_key_symbol();
        if (key === Clutter.KEY_Escape) {
            this.close({notify: true});
            return true;
        }
        if (!allowPaste) {
            return false;
        }
        const state = event.get_state();
        const hasControl = Boolean(state & Clutter.ModifierType.CONTROL_MASK);
        const hasAlt = Boolean(state & Clutter.ModifierType.MOD1_MASK);
        const unicode = Clutter.keysym_to_unicode(key);
        const ch = unicode > 0 ? String.fromCodePoint(unicode).toLowerCase() : '';
        if (hasControl && !hasAlt && ch === 'v') {
            St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_cb, text) => {
                if (!this._open || !text) {
                    return;
                }
                const hex = normalizeHexColor(text);
                if (!hex) {
                    return;
                }
                this._hex = hex;
                this._hsv = hexToHsv(hex);
                this._syncReadout();
                this._svArea?.queue_repaint();
                this._hueArea?.queue_repaint();
                this._onColorCommit?.(hex, {recordHistory: true});
            });
            return true;
        }
        return false;
    }

    _updateSvFromStage([stageX, stageY]) {
        const [ax, ay] = this._svArea.get_transformed_position();
        const [aw, ah] = this._svArea.get_transformed_size();
        const w = Math.max(1, aw || SV_WIDTH);
        const h = Math.max(1, ah || SV_HEIGHT);
        this._hsv.s = clamp((stageX - ax) / w, 0, 1);
        this._hsv.v = clamp(1 - (stageY - ay) / h, 0, 1);
        this._emitDragPreview();
    }

    _updateHueFromStage([stageX]) {
        const [ax] = this._hueArea.get_transformed_position();
        const [aw] = this._hueArea.get_transformed_size();
        const w = Math.max(1, aw || SV_WIDTH);
        this._hsv.h = clamp((stageX - ax) / w, 0, 1) * 359.99;
        this._emitDragPreview();
    }

    _emitDragPreview() {
        const nextHex = hsvToHex(this._hsv.h, this._hsv.s, this._hsv.v);
        this._hex = nextHex;
        this._syncReadout();
        this._svArea?.queue_repaint();
        this._hueArea?.queue_repaint();
        const recordHistory = !this._pushedDragHistory;
        this._pushedDragHistory = true;
        this._onColorPreview?.(nextHex, {recordHistory});
    }

    _syncReadout() {
        if (this._previewDot) {
            this._previewDot.style = `background-color: ${this._hex};`;
        }
        if (this._hexLabel) {
            this._hexLabel.text = this._hex.toUpperCase();
        }
    }

    _rebuildRecentSwatches() {
        if (!this._recentBox) {
            return;
        }
        this._recentBox.destroy_all_children();
        for (const hex of this._recentColors) {
            const btn = new St.Button({
                style_class: this._hex.toLowerCase() === hex.toLowerCase()
                    ? 'pinshot-color-recent-swatch pinshot-color-recent-swatch-active'
                    : 'pinshot-color-recent-swatch',
                style: `background-color: ${hex};`,
                reactive: true,
                track_hover: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            btn.set_accessible_name(hex.toUpperCase());
            btn.connect('clicked', () => {
                this._hex = hex;
                this._hsv = hexToHsv(hex);
                this._syncReadout();
                this._svArea?.queue_repaint();
                this._hueArea?.queue_repaint();
                this._onColorCommit?.(hex, {recordHistory: true});
            });
            this._recentBox.add_child(btn);
        }
    }

    _repaintLoupe(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            cr.save();
            roundedRect(cr, 0.5, 0.5, w - 1, h - 1, 8);
            cr.setSourceRGBA(0.105, 0.105, 0.13, 0.96);
            cr.fillPreserve();
            cr.setSourceRGBA(1, 1, 1, 0.24);
            cr.setLineWidth(1);
            cr.stroke();

            // 11×11 像素放大网格
            cr.save();
            roundedRect(cr, LOUPE_PAD, LOUPE_PAD, LOUPE_GRID_SIZE, LOUPE_GRID_SIZE, 4);
            cr.clip();
            const rows = this._loupeSample?.grid?.rows ?? null;
            for (let row = 0; row < LOUPE_GRID_COUNT; row += 1) {
                for (let col = 0; col < LOUPE_GRID_COUNT; col += 1) {
                    const rgb = rows?.[row]?.[col] ?? null;
                    if (rgb) {
                        cr.setSourceRGBA(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1);
                    } else {
                        const checker = (row + col) % 2 === 0 ? 0.16 : 0.22;
                        cr.setSourceRGBA(checker, checker, checker + 0.02, 1);
                    }
                    cr.newPath();
                    cr.rectangle(
                        LOUPE_PAD + col * LOUPE_CELL_PX,
                        LOUPE_PAD + row * LOUPE_CELL_PX,
                        LOUPE_CELL_PX,
                        LOUPE_CELL_PX
                    );
                    cr.fill();
                }
            }

            // 网格细线与中心精准拾色准星框
            cr.setSourceRGBA(1, 1, 1, 0.10);
            cr.setLineWidth(0.6);
            for (let i = 1; i < LOUPE_GRID_COUNT; i += 1) {
                const pos = LOUPE_PAD + i * LOUPE_CELL_PX;
                cr.newPath();
                cr.moveTo(pos, LOUPE_PAD);
                cr.lineTo(pos, LOUPE_PAD + LOUPE_GRID_SIZE);
                cr.stroke();
                cr.newPath();
                cr.moveTo(LOUPE_PAD, pos);
                cr.lineTo(LOUPE_PAD + LOUPE_GRID_SIZE, pos);
                cr.stroke();
            }

            const cx = LOUPE_PAD + LOUPE_GRID_RADIUS * LOUPE_CELL_PX;
            const cy = LOUPE_PAD + LOUPE_GRID_RADIUS * LOUPE_CELL_PX;
            cr.newPath();
            cr.setSourceRGBA(0, 0, 0, 0.8);
            cr.setLineWidth(2.2);
            cr.rectangle(cx + 0.5, cy + 0.5, LOUPE_CELL_PX - 1, LOUPE_CELL_PX - 1);
            cr.stroke();
            cr.newPath();
            cr.setSourceRGBA(0.47, 0.68, 0.93, 1);
            cr.setLineWidth(1.2);
            cr.rectangle(cx + 0.5, cy + 0.5, LOUPE_CELL_PX - 1, LOUPE_CELL_PX - 1);
            cr.stroke();
            cr.restore();

            // 底部实时颜色色块与十六进制读数
            const footY = LOUPE_PAD + LOUPE_GRID_SIZE + 6;
            const sampleHex = this._loupeSample?.hex ?? null;
            roundedRect(cr, LOUPE_PAD + 1, footY, 15, 15, 4);
            if (sampleHex) {
                const {r, g, b} = hexToRgb(sampleHex);
                cr.setSourceRGBA(r / 255, g / 255, b / 255, 1);
            } else {
                cr.setSourceRGBA(0.22, 0.22, 0.25, 1);
            }
            cr.fillPreserve();
            cr.setSourceRGBA(1, 1, 1, 0.45);
            cr.setLineWidth(1);
            cr.stroke();

            const layout = PangoCairo.create_layout(cr);
            layout.set_font_description(Pango.FontDescription.from_string('Monospace Bold 11px'));
            layout.set_text(sampleHex ? sampleHex.toUpperCase() : '—', -1);
            const [, th] = layout.get_pixel_size();
            cr.newPath();
            cr.moveTo(LOUPE_PAD + 22, footY + (15 - th) / 2);
            cr.setSourceRGBA(0.95, 0.95, 0.97, 1);
            PangoCairo.show_layout(cr, layout);
            cr.newPath();
            cr.restore();
        } finally {
            cr.$dispose();
        }
    }

    _repaintSv(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            const hueRgb = hsvToRgb(this._hsv.h, 1, 1);

            cr.save();
            roundedRect(cr, 0, 0, w, h, 5);
            cr.clip();

            const satGrad = new Cairo.LinearGradient(0, 0, w, 0);
            satGrad.addColorStopRGBA(0, 1, 1, 1, 1);
            satGrad.addColorStopRGBA(1, hueRgb.r / 255, hueRgb.g / 255, hueRgb.b / 255, 1);
            cr.setSource(satGrad);
            cr.paint();

            const valGrad = new Cairo.LinearGradient(0, 0, 0, h);
            valGrad.addColorStopRGBA(0, 0, 0, 0, 0);
            valGrad.addColorStopRGBA(1, 0, 0, 0, 1);
            cr.setSource(valGrad);
            cr.paint();

            const tx = clamp(this._hsv.s * w, 5, w - 5);
            const ty = clamp((1 - this._hsv.v) * h, 5, h - 5);
            cr.newPath();
            cr.setSourceRGBA(0, 0, 0, 0.72);
            cr.setLineWidth(2.6);
            cr.arc(tx, ty, 5.5, 0, Math.PI * 2);
            cr.stroke();

            cr.newPath();
            cr.setSourceRGBA(1, 1, 1, 0.96);
            cr.setLineWidth(1.8);
            cr.arc(tx, ty, 5.5, 0, Math.PI * 2);
            cr.stroke();
            cr.restore();
        } finally {
            cr.$dispose();
        }
    }

    _repaintHue(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            const barY = 2;
            const barH = Math.max(4, h - 4);

            cr.save();
            roundedRect(cr, 0, barY, w, barH, barH / 2);
            cr.clip();

            const grad = new Cairo.LinearGradient(0, 0, w, 0);
            grad.addColorStopRGB(0 / 6, 1, 0, 0);
            grad.addColorStopRGB(1 / 6, 1, 1, 0);
            grad.addColorStopRGB(2 / 6, 0, 1, 0);
            grad.addColorStopRGB(3 / 6, 0, 1, 1);
            grad.addColorStopRGB(4 / 6, 0, 0, 1);
            grad.addColorStopRGB(5 / 6, 1, 0, 1);
            grad.addColorStopRGB(6 / 6, 1, 0, 0);
            cr.setSource(grad);
            cr.paint();
            cr.restore();

            const tx = clamp((this._hsv.h / 360) * w, 6, w - 6);
            const ty = h / 2;
            const {r, g, b} = hexToRgb(hsvToHex(this._hsv.h, 1, 1));
            cr.newPath();
            cr.setSourceRGBA(r / 255, g / 255, b / 255, 1);
            cr.arc(tx, ty, 5.5, 0, Math.PI * 2);
            cr.fillPreserve();
            cr.setSourceRGBA(1, 1, 1, 0.96);
            cr.setLineWidth(1.8);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }

    destroy() {
        this._stopEyedropper({reopenPopover: false});
        this._open = false;
        this._draggingMode = null;
        this._pixelSampler = null;
        if (this._loupe) {
            if (this._loupeRepaintId) {
                this._loupe.disconnect(this._loupeRepaintId);
                this._loupeRepaintId = 0;
            }
            this._loupe.destroy();
            this._loupe = null;
        }
        if (this._svArea) {
            if (this._svRepaintId) {
                this._svArea.disconnect(this._svRepaintId);
                this._svRepaintId = 0;
            }
            if (this._svPressId) {
                this._svArea.disconnect(this._svPressId);
                this._svPressId = 0;
            }
            this._svArea = null;
        }
        if (this._hueArea) {
            if (this._hueRepaintId) {
                this._hueArea.disconnect(this._hueRepaintId);
                this._hueRepaintId = 0;
            }
            if (this._huePressId) {
                this._hueArea.disconnect(this._huePressId);
                this._huePressId = 0;
            }
            this._hueArea = null;
        }
        if (this._popover) {
            this._popover.destroy();
            this._popover = null;
        }
        this._previewDot = null;
        this._hexLabel = null;
        this._recentBox = null;
        this._parentLayer = null;
    }
}
