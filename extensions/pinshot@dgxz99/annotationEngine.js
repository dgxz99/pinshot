/** 纯 JS 核心标注引擎（零 GNOME 依赖，支持 Node.js 单测与 GJS 运行时复用） */

import {normalizeHexColor, recordRecentColor} from './annotationColor.js';

export const ANNOTATION_TOOLS = Object.freeze([
    {id: 'rect', label: '矩形', shortcut: '1', icon: 'tool-rect'},
    {id: 'ellipse', label: '椭圆', shortcut: '2', icon: 'tool-ellipse'},
    {id: 'arrow', label: '箭头', shortcut: '3', icon: 'tool-arrow'},
    {id: 'brush', label: '画笔', shortcut: '4', icon: 'tool-brush'},
    {id: 'highlighter', label: '荧光笔', shortcut: '5', icon: 'tool-highlighter'},
    {id: 'mosaic', label: '马赛克', shortcut: '6', icon: 'tool-mosaic'},
    {id: 'text', label: '文字', shortcut: '7', icon: 'tool-text'},
    {id: 'step', label: '序号', shortcut: '8', icon: 'tool-step'},
]);

const ARROW_STYLES = Object.freeze(['tapered', 'solid', 'line', 'dashed']);
const ARROW_STYLE_SET = new Set(ARROW_STYLES);

export const COLOR_PRESETS = Object.freeze([
    '#ff3b30', // 红
    '#ff9500', // 橙
    '#ffcc00', // 黄
    '#34c759', // 绿
    '#3584e4', // 蓝
    '#af52de', // 紫
    '#ffffff', // 白
    '#1c1c1e', // 黑
]);

const TOOL_ID_SET = new Set(ANNOTATION_TOOLS.map(t => t.id));
const MIN_SHAPE_SPAN = 3;
const HIT_TOLERANCE = 8;

function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-6) {
        return Math.hypot(px - x1, py - y1);
    }
    const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hitTestItem(item, [px, py], tolerance = HIT_TOLERANCE) {
    const pad = Math.max(tolerance, (item.strokeWidth ?? 3) / 2 + 4);
    if (item.type === 'rect' || (item.type === 'mosaic' && item.shape === 'rect')) {
        const inside = px >= item.x - pad && px <= item.x + item.width + pad &&
            py >= item.y - pad && py <= item.y + item.height + pad;
        if (!inside) {
            return false;
        }
        if (item.filled || item.type === 'mosaic') {
            return true;
        }
        const inner = px > item.x + pad && px < item.x + item.width - pad &&
            py > item.y + pad && py < item.y + item.height - pad;
        return !inner;
    }
    if (item.type === 'ellipse') {
        const rx = item.width / 2;
        const ry = item.height / 2;
        if (rx < 1 || ry < 1) {
            return false;
        }
        const cx = item.x + rx;
        const cy = item.y + ry;
        const dx = px - cx;
        const dy = py - cy;
        const outerX = rx + pad;
        const outerY = ry + pad;
        const inOuter = (dx * dx) / (outerX * outerX) + (dy * dy) / (outerY * outerY) <= 1;
        if (!inOuter) {
            return false;
        }
        if (item.filled) {
            return true;
        }
        const innerX = rx - pad;
        const innerY = ry - pad;
        if (innerX <= 0 || innerY <= 0) {
            return true;
        }
        const inInner = (dx * dx) / (innerX * innerX) + (dy * dy) / (innerY * innerY) < 1;
        return !inInner;
    }
    if (item.type === 'arrow') {
        return distToSegment(px, py, item.x1, item.y1, item.x2, item.y2) <= pad;
    }
    if (item.type === 'brush' || item.type === 'highlighter' || (item.type === 'mosaic' && item.shape === 'brush')) {
        const pts = item.points ?? [];
        for (let i = 1; i < pts.length; i += 1) {
            if (distToSegment(px, py, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= pad) {
                return true;
            }
        }
        return false;
    }
    if (item.type === 'text') {
        return px >= item.x - 4 && px <= item.x + item.width + 4 &&
            py >= item.y - 4 && py <= item.y + item.height + 4;
    }
    if (item.type === 'step') {
        const radius = (item.size ?? 26) / 2 + 4;
        return Math.hypot(px - item.x, py - item.y) <= radius;
    }
    return false;
}

function translateItem(item, dx, dy) {
    if (item.type === 'arrow') {
        item.x1 += dx;
        item.y1 += dy;
        item.x2 += dx;
        item.y2 += dy;
        return;
    }
    if (Array.isArray(item.points)) {
        for (const pt of item.points) {
            pt[0] += dx;
            pt[1] += dy;
        }
        return;
    }
    item.x += dx;
    item.y += dy;
}

function handlesForItem(item) {
    if (!item) {
        return [];
    }
    if (item.type === 'rect' || item.type === 'ellipse' || (item.type === 'mosaic' && item.shape === 'rect')) {
        return [
            {id: 'nw', x: item.x, y: item.y},
            {id: 'ne', x: item.x + item.width, y: item.y},
            {id: 'sw', x: item.x, y: item.y + item.height},
            {id: 'se', x: item.x + item.width, y: item.y + item.height},
        ];
    }
    if (item.type === 'arrow') {
        return [
            {id: 'start', x: item.x1, y: item.y1},
            {id: 'end', x: item.x2, y: item.y2},
        ];
    }
    return [];
}

function hitHandleForItem(item, [px, py], radius = 8) {
    for (const handle of handlesForItem(item)) {
        if (Math.hypot(px - handle.x, py - handle.y) <= radius) {
            return handle;
        }
    }
    return null;
}

function resizeItemByHandle(item, handleId, [px, py], anchor) {
    if (item.type === 'arrow') {
        if (handleId === 'start') {
            item.x1 = px;
            item.y1 = py;
        } else {
            item.x2 = px;
            item.y2 = py;
        }
        return;
    }
    if (item.type === 'rect' || item.type === 'ellipse' || (item.type === 'mosaic' && item.shape === 'rect')) {
        const box = normalizeBox(anchor, [px, py]);
        item.x = box.x;
        item.y = box.y;
        item.width = Math.max(MIN_SHAPE_SPAN, box.width);
        item.height = Math.max(MIN_SHAPE_SPAN, box.height);
    }
}

function oppositeCornerForHandle(item, handleId) {
    const right = item.x + item.width;
    const bottom = item.y + item.height;
    switch (handleId) {
    case 'nw':
        return [right, bottom];
    case 'ne':
        return [item.x, bottom];
    case 'sw':
        return [right, item.y];
    case 'se':
    default:
        return [item.x, item.y];
    }
}

const DEFAULT_STYLE = Object.freeze({
    color: '#ff3b30',
    highlighterColor: '#ffcc00',
    strokeWidth: 3,
    rectStrokeWidth: 3,
    ellipseStrokeWidth: 3,
    arrowStrokeWidth: 3,
    brushStrokeWidth: 3,
    highlighterWidth: 16,
    fontSize: 18,
    mosaicSize: 10,
    mosaicBrushWidth: 20,
    stepSize: 26,
    filled: false,
    stepFilled: true,
    arrowStyle: 'tapered', // 'tapered' | 'solid' | 'line' | 'dashed'
    mosaicEffect: 'pixel', // 'pixel' | 'blur'
    mosaicShape: 'rect', // 'rect' | 'brush'
    recentColors: Object.freeze([]),
});

const STROKE_WIDTH_KEYS = Object.freeze({
    rect: 'rectStrokeWidth',
    ellipse: 'ellipseStrokeWidth',
    arrow: 'arrowStrokeWidth',
    brush: 'brushStrokeWidth',
});

function strokeWidthKeyForTool(tool) {
    return STROKE_WIDTH_KEYS[tool] ?? null;
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function cloneItem(item) {
    if (!item) {
        return null;
    }
    if (Array.isArray(item.points)) {
        return {...item, points: item.points.map(([x, y]) => [x, y])};
    }
    return {...item};
}

function normalizeBox([x0, y0], [x1, y1]) {
    const x = Math.min(x0, x1);
    const y = Math.min(y0, y1);
    return {x, y, width: Math.abs(x1 - x0), height: Math.abs(y1 - y0)};
}

function estimateTextBounds(text, fontSize) {
    const lines = String(text || ' ').split('\n');
    let maxUnits = 1;
    for (const line of lines) {
        let units = 0;
        for (const ch of line) {
            units += ch.codePointAt(0) > 0xff ? 1.05 : 0.62;
        }
        if (units > maxUnits) {
            maxUnits = units;
        }
    }
    const lineHeight = Math.round(fontSize * 1.35);
    return {
        width: Math.max(Math.round(fontSize * 1.2), Math.ceil(maxUnits * fontSize) + 8),
        height: Math.max(lineHeight, lines.length * lineHeight + 4),
    };
}

/** 标注文档、工具状态机、命中再编辑与撤销重做引擎 */
export class AnnotationEngine {
    constructor() {
        this._items = [];
        this._nextId = 1;
        this._nextStep = 1;
        this._activeTool = null;
        this._lastTool = 'arrow';
        this._style = {...DEFAULT_STYLE, recentColors: []};
        this._draft = null;
        this._interaction = null;
        this._textEditing = null;
        this._selectedId = null;
        this._undoStack = [];
        this._redoStack = [];
        this._discardConfirmPending = false;
    }

    get activeTool() {
        return this._activeTool;
    }

    get lastTool() {
        return this._lastTool;
    }

    get style() {
        return {...this._style, recentColors: [...this._style.recentColors]};
    }

    get canUndo() {
        return this._undoStack.length > 0;
    }

    get canRedo() {
        return this._redoStack.length > 0;
    }

    _snapshot() {
        return {
            items: this._items.map(cloneItem),
            nextStep: this._nextStep,
            selectedId: this._selectedId,
        };
    }

    _restore(snapshot) {
        this._items = snapshot.items.map(cloneItem);
        this._nextStep = snapshot.nextStep;
        this._selectedId = snapshot.selectedId;
    }

    _pushHistory() {
        this._undoStack.push(this._snapshot());
        this._redoStack = [];
    }

    undo() {
        if (this._draft || this._interaction) {
            this._draft = null;
            if (this._interaction) {
                this._restore(this._interaction.beforeSnapshot);
                this._interaction = null;
            }
        }
        if (this._undoStack.length === 0) {
            return false;
        }
        this._redoStack.push(this._snapshot());
        this._restore(this._undoStack.pop());
        return true;
    }

    redo() {
        if (this._draft || this._interaction) {
            this._draft = null;
            if (this._interaction) {
                this._restore(this._interaction.beforeSnapshot);
                this._interaction = null;
            }
        }
        if (this._redoStack.length === 0) {
            return false;
        }
        this._undoStack.push(this._snapshot());
        this._restore(this._redoStack.pop());
        return true;
    }

    setTool(toolId) {
        if (this._interaction) {
            this._restore(this._interaction.beforeSnapshot);
            this._interaction = null;
        }
        this._draft = null;
        if (toolId === null || toolId === undefined) {
            this._activeTool = null;
            return null;
        }
        if (!TOOL_ID_SET.has(toolId)) {
            return this._activeTool;
        }
        this._activeTool = toolId;
        this._lastTool = toolId;
        this._selectedId = null;
        this._discardConfirmPending = false;
        return this._activeTool;
    }

    toggleTool(toolId) {
        if (this._activeTool === toolId) {
            return this.setTool(null);
        }
        return this.setTool(toolId);
    }

    adjustSizeByWheel(step) {
        let dir = 0;
        if (step > 0) {
            dir = 1;
        } else if (step < 0) {
            dir = -1;
        }
        if (dir === 0) {
            return false;
        }
        if (this._textEditing) {
            const before = this._textEditing.fontSize;
            const next = clamp(Math.round(before + dir * 2), 10, 72);
            this.updateStyle({fontSize: next});
            return this._textEditing.fontSize !== before;
        }
        const selected = this._findSelectedItem();
        const target = selected?.type ?? this._activeTool;
        if (!target) {
            return false;
        }
        if (target === 'text') {
            const base = selected?.type === 'text' ? selected.fontSize : this._style.fontSize;
            const next = clamp(Math.round(base + dir * 2), 10, 72);
            const prevStyle = this._style.fontSize;
            this.updateStyle({fontSize: next});
            return (selected?.type === 'text' ? this._findSelectedItem()?.fontSize !== base : false) ||
                this._style.fontSize !== prevStyle;
        }
        if (target === 'highlighter') {
            const base = selected?.type === 'highlighter' ? selected.strokeWidth : this._style.highlighterWidth;
            const next = clamp(Math.round(base + dir * 2), 6, 48);
            const prevStyle = this._style.highlighterWidth;
            this.updateStyle({highlighterWidth: next});
            return (selected?.type === 'highlighter' ? this._findSelectedItem()?.strokeWidth !== base : false) ||
                this._style.highlighterWidth !== prevStyle;
        }
        if (target === 'mosaic') {
            const base = selected?.type === 'mosaic' ? selected.mosaicSize : this._style.mosaicSize;
            const next = clamp(Math.round(base + dir * 2), 4, 32);
            const prevStyle = this._style.mosaicSize;
            this.updateStyle({mosaicSize: next});
            return (selected?.type === 'mosaic' ? this._findSelectedItem()?.mosaicSize !== base : false) ||
                this._style.mosaicSize !== prevStyle;
        }
        if (target === 'step') {
            const base = selected?.type === 'step' ? selected.size : this._style.stepSize;
            const next = clamp(Math.round(base + dir * 2), 18, 48);
            const prevStyle = this._style.stepSize;
            this.updateStyle({stepSize: next});
            return (selected?.type === 'step' ? this._findSelectedItem()?.size !== base : false) ||
                this._style.stepSize !== prevStyle;
        }
        const strokeKey = strokeWidthKeyForTool(target);
        if (strokeKey) {
            const base = selected && Number.isFinite(selected.strokeWidth)
                ? selected.strokeWidth
                : this._style[strokeKey];
            const next = clamp(Math.round(base + dir), 1, 24);
            const prevStyle = this._style[strokeKey];
            this.updateStyle({[strokeKey]: next});
            return (selected ? this._findSelectedItem()?.strokeWidth !== base : false) ||
                this._style[strokeKey] !== prevStyle;
        }
        const base = selected && Number.isFinite(selected.strokeWidth) ? selected.strokeWidth : this._style.strokeWidth;
        const next = clamp(Math.round(base + dir), 1, 24);
        const prevStyle = this._style.strokeWidth;
        this.updateStyle({strokeWidth: next});
        return (selected ? this._findSelectedItem()?.strokeWidth !== base : false) ||
            this._style.strokeWidth !== prevStyle;
    }

    handleKey({key, control = false, shift = false, alt = false}) {
        if (alt) {
            return {type: 'unhandled'};
        }
        const lower = typeof key === 'string' && key.length === 1 ? key.toLowerCase() : key;
        if (control && !shift && lower === 'z') {
            return this.undo() ? {type: 'undo'} : {type: 'noop'};
        }
        if ((control && shift && lower === 'z') || (control && !shift && lower === 'y')) {
            return this.redo() ? {type: 'redo'} : {type: 'noop'};
        }
        if (!control && !shift && (key === 'Delete' || key === 'BackSpace' || key === 'Backspace')) {
            return this.deleteSelected() ? {type: 'deleted'} : {type: 'noop'};
        }
        if (!control && !shift && typeof key === 'string' && key.length === 1 && key >= '1' && key <= '8') {
            const tool = ANNOTATION_TOOLS[Number(key) - 1];
            if (tool) {
                const next = this.toggleTool(tool.id);
                return {type: 'tool-changed', tool: next};
            }
        }
        return {type: 'unhandled'};
    }

    _stepBackDismissal() {
        if (this._textEditing) {
            this.cancelText();
            this._discardConfirmPending = false;
            return {type: 'consumed', stage: 'cancel-text'};
        }
        if (this._draft) {
            this._draft = null;
            this._discardConfirmPending = false;
            return {type: 'consumed', stage: 'cancel-draft'};
        }
        if (this._interaction) {
            this._restore(this._interaction.beforeSnapshot);
            this._interaction = null;
            this._discardConfirmPending = false;
            return {type: 'consumed', stage: 'cancel-interaction'};
        }
        if (this._selectedId !== null) {
            this._selectedId = null;
            this._discardConfirmPending = false;
            return {type: 'consumed', stage: 'deselect'};
        }
        if (this._activeTool !== null) {
            this._activeTool = null;
            this._discardConfirmPending = false;
            return {type: 'consumed', stage: 'exit-tool'};
        }
        if (this._items.length > 0) {
            if (!this._discardConfirmPending) {
                this._discardConfirmPending = true;
                return {type: 'warn-discard'};
            }
            this._discardConfirmPending = false;
            return {type: 'cancel-session'};
        }
        return {type: 'cancel-session'};
    }

    handleEscape() {
        return this._stepBackDismissal();
    }

    handleSecondaryClick() {
        return this._stepBackDismissal();
    }

    clearDiscardConfirm() {
        this._discardConfirmPending = false;
    }

    clearSelection() {
        this._selectedId = null;
    }

    updateStyle(patch) {
        if (!patch || typeof patch !== 'object') {
            return;
        }
        if (Array.isArray(patch.recentColors)) {
            const presetSet = new Set(COLOR_PRESETS);
            const cleaned = [];
            for (const entry of patch.recentColors) {
                const hex = normalizeHexColor(entry);
                if (hex && !presetSet.has(hex) && !cleaned.includes(hex)) {
                    cleaned.push(hex);
                }
                if (cleaned.length >= 5) {
                    break;
                }
            }
            this._style.recentColors = cleaned;
        }
        const normalizedColor = typeof patch.color === 'string' ? normalizeHexColor(patch.color) : null;
        if (normalizedColor) {
            if (this._activeTool === 'highlighter') {
                this._style.highlighterColor = normalizedColor;
            } else {
                this._style.color = normalizedColor;
            }
            if (patch.recordRecent !== false) {
                this._style.recentColors = recordRecentColor(this._style.recentColors, normalizedColor, COLOR_PRESETS, 5);
            }
        }
        const normalizedHighlighter = typeof patch.highlighterColor === 'string'
            ? normalizeHexColor(patch.highlighterColor)
            : null;
        if (normalizedHighlighter) {
            this._style.highlighterColor = normalizedHighlighter;
            if (patch.recordRecent !== false) {
                this._style.recentColors = recordRecentColor(this._style.recentColors, normalizedHighlighter, COLOR_PRESETS, 5);
            }
        }
        if (Number.isFinite(patch.strokeWidth)) {
            const clamped = clamp(Math.round(patch.strokeWidth), 1, 24);
            this._style.strokeWidth = clamped;
            if (patch._seedLegacyStrokeWidths) {
                for (const key of Object.values(STROKE_WIDTH_KEYS)) {
                    if (!Number.isFinite(patch[key])) {
                        this._style[key] = clamped;
                    }
                }
            } else {
                const targetTool = this._findSelectedItem()?.type ?? this._activeTool;
                const targetKey = strokeWidthKeyForTool(targetTool);
                if (targetKey && !Number.isFinite(patch[targetKey])) {
                    this._style[targetKey] = clamped;
                }
            }
        }
        for (const key of Object.values(STROKE_WIDTH_KEYS)) {
            if (Number.isFinite(patch[key])) {
                this._style[key] = clamp(Math.round(patch[key]), 1, 24);
            }
        }
        if (Number.isFinite(patch.highlighterWidth)) {
            this._style.highlighterWidth = clamp(Math.round(patch.highlighterWidth), 6, 48);
        }
        if (Number.isFinite(patch.fontSize)) {
            this._style.fontSize = clamp(Math.round(patch.fontSize), 10, 72);
        }
        if (Number.isFinite(patch.mosaicSize)) {
            this._style.mosaicSize = clamp(Math.round(patch.mosaicSize), 4, 32);
        }
        if (Number.isFinite(patch.mosaicBrushWidth)) {
            this._style.mosaicBrushWidth = clamp(Math.round(patch.mosaicBrushWidth), 8, 64);
        }
        if (Number.isFinite(patch.stepSize)) {
            this._style.stepSize = clamp(Math.round(patch.stepSize), 18, 48);
        }
        if (typeof patch.filled === 'boolean') {
            this._style.filled = patch.filled;
        }
        if (typeof patch.stepFilled === 'boolean') {
            this._style.stepFilled = patch.stepFilled;
        }
        if (typeof patch.arrowStyle === 'string' && ARROW_STYLE_SET.has(patch.arrowStyle)) {
            this._style.arrowStyle = patch.arrowStyle;
        }
        if (patch.mosaicEffect === 'pixel' || patch.mosaicEffect === 'blur') {
            this._style.mosaicEffect = patch.mosaicEffect;
        }
        if (patch.mosaicShape === 'rect' || patch.mosaicShape === 'brush') {
            this._style.mosaicShape = patch.mosaicShape;
        }
        if (this._textEditing) {
            if (normalizedColor) {
                this._textEditing.color = normalizedColor;
            }
            if (Number.isFinite(patch.fontSize)) {
                this._textEditing.fontSize = this._style.fontSize;
            }
        }
        this._applyStyleToSelected({
            ...patch,
            color: normalizedColor ?? undefined,
            highlighterColor: normalizedHighlighter ?? undefined,
        });
    }

    _applyStyleToSelected(patch) {
        const item = this._findSelectedItem();
        if (!item) {
            return;
        }
        // 双击重编已有文字图元期间，仅先更新 _textEditing 草稿，避免 Esc 取消时污染原图元与撤销栈
        if (this._textEditing && this._textEditing.itemId === item.id) {
            return;
        }
        const next = cloneItem(item);
        let changed = false;
        if (typeof patch.color === 'string' && patch.color.trim() && item.type !== 'mosaic') {
            next.color = patch.color.trim();
            changed = changed || next.color !== item.color;
        }
        if (typeof patch.highlighterColor === 'string' && patch.highlighterColor.trim() && item.type === 'highlighter') {
            next.color = patch.highlighterColor.trim();
            changed = changed || next.color !== item.color;
        }
        const itemStrokeKey = strokeWidthKeyForTool(item.type);
        if (itemStrokeKey) {
            if (Number.isFinite(patch[itemStrokeKey])) {
                next.strokeWidth = this._style[itemStrokeKey];
                changed = changed || next.strokeWidth !== item.strokeWidth;
            } else if (Number.isFinite(patch.strokeWidth)) {
                next.strokeWidth = this._style.strokeWidth;
                changed = changed || next.strokeWidth !== item.strokeWidth;
            }
        }
        if (Number.isFinite(patch.highlighterWidth) && item.type === 'highlighter') {
            next.strokeWidth = this._style.highlighterWidth;
            changed = changed || next.strokeWidth !== item.strokeWidth;
        }
        if (Number.isFinite(patch.fontSize) && item.type === 'text') {
            next.fontSize = this._style.fontSize;
            const bounds = estimateTextBounds(next.text, next.fontSize);
            next.width = bounds.width;
            next.height = bounds.height;
            changed = changed || next.fontSize !== item.fontSize;
        }
        if (Number.isFinite(patch.stepSize) && item.type === 'step') {
            next.size = this._style.stepSize;
            changed = changed || next.size !== item.size;
        }
        if (typeof patch.filled === 'boolean' && (item.type === 'rect' || item.type === 'ellipse')) {
            next.filled = patch.filled;
            changed = changed || next.filled !== item.filled;
        }
        if (typeof patch.stepFilled === 'boolean' && item.type === 'step') {
            next.filled = patch.stepFilled;
            changed = changed || Boolean(next.filled) !== Boolean(item.filled);
        }
        if (typeof patch.arrowStyle === 'string' && ARROW_STYLE_SET.has(patch.arrowStyle) && item.type === 'arrow') {
            next.arrowStyle = patch.arrowStyle;
            changed = changed || (next.arrowStyle ?? 'tapered') !== (item.arrowStyle ?? 'tapered');
        }
        if (item.type === 'mosaic') {
            if (patch.mosaicEffect === 'pixel' || patch.mosaicEffect === 'blur') {
                next.effect = patch.mosaicEffect;
                changed = changed || next.effect !== item.effect;
            }
            if (Number.isFinite(patch.mosaicSize)) {
                next.mosaicSize = this._style.mosaicSize;
                changed = changed || next.mosaicSize !== item.mosaicSize;
            }
            if (Number.isFinite(patch.mosaicBrushWidth) && item.shape === 'brush') {
                next.strokeWidth = this._style.mosaicBrushWidth;
                changed = changed || next.strokeWidth !== item.strokeWidth;
            }
        }
        if (!changed) {
            return;
        }
        if (patch.recordHistory !== false) {
            this._pushHistory();
        }
        const idx = this._items.findIndex(it => it.id === item.id);
        this._items[idx] = next;
    }

    _findSelectedItem() {
        if (this._selectedId === null) {
            return null;
        }
        return this._items.find(it => it.id === this._selectedId) ?? null;
    }

    _hitTestTop(point, {skipFilledOverlays = false} = {}) {
        for (let i = this._items.length - 1; i >= 0; i -= 1) {
            const item = this._items[i];
            // 激活绘图工具时，允许在已打码马赛克或实心矩形/椭圆上方继续叠加新箭头/文字/序号而不被底层抢占
            if (skipFilledOverlays &&
                (item.type === 'mosaic' || ((item.type === 'rect' || item.type === 'ellipse') && item.filled))) {
                continue;
            }
            if (hitTestItem(item, point)) {
                return item;
            }
        }
        return null;
    }

    deleteSelected() {
        if (this._selectedId === null) {
            return false;
        }
        const idx = this._items.findIndex(it => it.id === this._selectedId);
        if (idx < 0) {
            this._selectedId = null;
            return false;
        }
        this._pushHistory();
        this._items.splice(idx, 1);
        this._selectedId = null;
        return true;
    }

    /**
     * 按当前交互状态或指针坐标返回光标语义提示，供前端切换缩放/抓取/拖拽指针样式：
     * - `resize-nw` / `resize-ne` / `resize-sw` / `resize-se`：矩形/椭圆/矩形马赛克四角手柄
     * - `resize-endpoint` / `resizing-endpoint`：箭头起止端点手柄（悬停 / 拖拽中）
     * - `move-item` / `moving-item`：可移动已画图元主体（悬停 / 拖拽中）
     * - `null`：未命中可再编辑图元或手柄，由上层按当前工具决定默认指针
     */
    getCursorHint(point) {
        if (this._interaction) {
            if (this._interaction.type === 'moving') {
                return 'moving-item';
            }
            if (this._interaction.type === 'resizing') {
                const hid = this._interaction.handleId;
                if (hid === 'start' || hid === 'end') {
                    return 'resizing-endpoint';
                }
                return `resize-${hid}`;
            }
        }
        if (this._draft || !Array.isArray(point)) {
            return null;
        }
        const selected = this._findSelectedItem();
        if (selected) {
            const handle = hitHandleForItem(selected, point);
            if (handle) {
                if (handle.id === 'start' || handle.id === 'end') {
                    return 'resize-endpoint';
                }
                return `resize-${handle.id}`;
            }
            if (hitTestItem(selected, point)) {
                return 'move-item';
            }
        }
        const allowHitOther = !this._activeTool ||
            (this._activeTool !== 'brush' && this._activeTool !== 'highlighter' && this._activeTool !== 'mosaic');
        if (allowHitOther) {
            const hit = this._hitTestTop(point, {skipFilledOverlays: Boolean(this._activeTool)});
            if (hit) {
                return 'move-item';
            }
        }
        return null;
    }

    pointerDown(point) {
        this._discardConfirmPending = false;
        const [x, y] = point;
        const selected = this._findSelectedItem();
        if (selected) {
            const handle = hitHandleForItem(selected, point);
            if (handle) {
                this._interaction = {
                    type: 'resizing',
                    itemId: selected.id,
                    handleId: handle.id,
                    anchor: selected.type === 'arrow' ? null : oppositeCornerForHandle(selected, handle.id),
                    origin: [x, y],
                    last: [x, y],
                    moved: false,
                    beforeSnapshot: this._snapshot(),
                };
                return {type: 'resizing', itemId: selected.id, handleId: handle.id};
            }
            if (hitTestItem(selected, point)) {
                this._interaction = {
                    type: 'moving',
                    itemId: selected.id,
                    origin: [x, y],
                    last: [x, y],
                    moved: false,
                    beforeSnapshot: this._snapshot(),
                };
                return {type: 'moving', itemId: selected.id};
            }
        }

        const allowHitOther = !this._activeTool ||
            (this._activeTool !== 'brush' && this._activeTool !== 'highlighter' && this._activeTool !== 'mosaic');
        if (allowHitOther) {
            const hit = this._hitTestTop(point, {skipFilledOverlays: Boolean(this._activeTool)});
            if (hit) {
                this._selectedId = hit.id;
                this._interaction = {
                    type: 'moving',
                    itemId: hit.id,
                    origin: [x, y],
                    last: [x, y],
                    moved: false,
                    beforeSnapshot: this._snapshot(),
                };
                return {type: 'moving', itemId: hit.id};
            }
        }

        if (!this._activeTool) {
            this._selectedId = null;
            return {type: 'noop'};
        }
        if (this._activeTool === 'text') {
            this._selectedId = null;
            return this.beginText(point);
        }
        if (this._activeTool === 'step') {
            this._pushHistory();
            const item = {
                id: this._nextId++,
                type: 'step',
                x,
                y,
                number: this._nextStep++,
                color: this._style.color,
                size: this._style.stepSize,
                filled: this._style.stepFilled,
            };
            this._items.push(item);
            this._selectedId = null;
            return {type: 'committed', itemId: item.id};
        }

        if (this._activeTool === 'rect' || this._activeTool === 'ellipse') {
            const strokeKey = strokeWidthKeyForTool(this._activeTool);
            this._draft = {
                id: this._nextId++,
                type: this._activeTool,
                origin: [x, y],
                x,
                y,
                width: 0,
                height: 0,
                color: this._style.color,
                strokeWidth: this._style[strokeKey],
                filled: this._style.filled,
            };
        } else if (this._activeTool === 'arrow') {
            this._draft = {
                id: this._nextId++,
                type: 'arrow',
                x1: x,
                y1: y,
                x2: x,
                y2: y,
                color: this._style.color,
                strokeWidth: this._style.arrowStrokeWidth,
                arrowStyle: this._style.arrowStyle,
            };
        } else if (this._activeTool === 'brush' || this._activeTool === 'highlighter') {
            const isHighlighter = this._activeTool === 'highlighter';
            this._draft = {
                id: this._nextId++,
                type: this._activeTool,
                points: [[x, y]],
                color: isHighlighter ? this._style.highlighterColor : this._style.color,
                strokeWidth: isHighlighter ? this._style.highlighterWidth : this._style.brushStrokeWidth,
            };
        } else if (this._activeTool === 'mosaic') {
            if (this._style.mosaicShape === 'brush') {
                this._draft = {
                    id: this._nextId++,
                    type: 'mosaic',
                    shape: 'brush',
                    effect: this._style.mosaicEffect,
                    mosaicSize: this._style.mosaicSize,
                    strokeWidth: this._style.mosaicBrushWidth,
                    points: [[x, y]],
                };
            } else {
                this._draft = {
                    id: this._nextId++,
                    type: 'mosaic',
                    shape: 'rect',
                    effect: this._style.mosaicEffect,
                    mosaicSize: this._style.mosaicSize,
                    origin: [x, y],
                    x,
                    y,
                    width: 0,
                    height: 0,
                };
            }
        }
        return {type: 'drawing'};
    }

    pointerMove(point) {
        if (this._interaction) {
            const [x, y] = point;
            const item = this._items.find(it => it.id === this._interaction.itemId);
            if (!item) {
                return {type: 'noop'};
            }
            const dx = x - this._interaction.last[0];
            const dy = y - this._interaction.last[1];
            if (dx === 0 && dy === 0) {
                return {type: this._interaction.type};
            }
            if (this._interaction.type === 'resizing') {
                resizeItemByHandle(item, this._interaction.handleId, [x, y], this._interaction.anchor);
            } else {
                translateItem(item, dx, dy);
            }
            this._interaction.last = [x, y];
            this._interaction.moved = true;
            return {type: this._interaction.type, itemId: item.id};
        }
        if (!this._draft) {
            return {type: 'noop'};
        }
        const [x, y] = point;
        const d = this._draft;
        if (d.type === 'rect' || d.type === 'ellipse' || (d.type === 'mosaic' && d.shape === 'rect')) {
            Object.assign(d, normalizeBox(d.origin, [x, y]));
        } else if (d.type === 'arrow') {
            d.x2 = x;
            d.y2 = y;
        } else if (Array.isArray(d.points)) {
            const last = d.points[d.points.length - 1];
            if (!last || Math.hypot(x - last[0], y - last[1]) >= 1.5) {
                d.points.push([x, y]);
            }
        }
        return {type: 'drawing'};
    }

    pointerUp(point) {
        if (this._interaction) {
            this.pointerMove(point);
            const interaction = this._interaction;
            this._interaction = null;
            if (interaction.moved) {
                this._undoStack.push(interaction.beforeSnapshot);
                this._redoStack = [];
                return {type: 'committed', itemId: interaction.itemId};
            }
            return {type: 'selected', itemId: interaction.itemId};
        }
        if (!this._draft) {
            return {type: 'noop'};
        }
        this.pointerMove(point);
        const draft = this._draft;
        this._draft = null;
        delete draft.origin;

        let valid = false;
        if (draft.type === 'rect' || draft.type === 'ellipse' || (draft.type === 'mosaic' && draft.shape === 'rect')) {
            valid = draft.width >= MIN_SHAPE_SPAN || draft.height >= MIN_SHAPE_SPAN;
        } else if (draft.type === 'arrow') {
            valid = Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) >= MIN_SHAPE_SPAN;
        } else if (Array.isArray(draft.points)) {
            valid = draft.points.length >= 2;
        }
        if (!valid) {
            return {type: 'discarded'};
        }
        this._pushHistory();
        this._items.push(draft);
        this._selectedId = null;
        return {type: 'committed', itemId: draft.id};
    }

    doubleClick(point) {
        const hit = this._hitTestTop(point);
        if (!hit || hit.type !== 'text') {
            return {type: 'noop'};
        }
        this._selectedId = hit.id;
        this._textEditing = {
            itemId: hit.id,
            x: hit.x,
            y: hit.y,
            text: hit.text,
            color: hit.color,
            fontSize: hit.fontSize,
        };
        return {
            type: 'editing-text',
            itemId: hit.id,
            initialText: hit.text,
            x: hit.x,
            y: hit.y,
            color: hit.color,
            fontSize: hit.fontSize,
        };
    }

    beginText(point) {
        const [x, y] = point;
        this._textEditing = {
            itemId: null,
            x,
            y,
            text: '',
            color: this._style.color,
            fontSize: this._style.fontSize,
        };
        return {
            type: 'editing-text',
            itemId: null,
            initialText: '',
            x,
            y,
            color: this._style.color,
            fontSize: this._style.fontSize,
        };
    }

    updateTextEditingPreview(snapshot, {nativeEntry = false} = {}) {
        if (!this._textEditing) {
            return;
        }
        this._textEditing.text = snapshot?.text ?? '';
        this._textEditing.preeditStart = snapshot?.preeditStart ?? 0;
        this._textEditing.preeditEnd = snapshot?.preeditEnd ?? 0;
        this._textEditing.caretIndex = snapshot?.caretIndex ?? this._textEditing.text.length;
        this._textEditing.nativeEntry = Boolean(nativeEntry);
    }

    cancelText() {
        if (!this._textEditing) {
            return false;
        }
        this._textEditing = null;
        return true;
    }

    commitText(text, measuredBounds = null) {
        if (!this._textEditing) {
            return {type: 'noop'};
        }
        const edit = this._textEditing;
        this._textEditing = null;
        const value = String(text ?? '');
        if (edit.itemId !== null) {
            const idx = this._items.findIndex(it => it.id === edit.itemId);
            if (idx < 0) {
                return {type: 'discarded'};
            }
            if (!value.trim()) {
                this._pushHistory();
                this._items.splice(idx, 1);
                this._selectedId = null;
                return {type: 'deleted', itemId: edit.itemId};
            }
            const existing = this._items[idx];
            if (existing.text === value && existing.color === edit.color && existing.fontSize === edit.fontSize) {
                return {type: 'unchanged', itemId: edit.itemId};
            }
            const bounds = measuredBounds ?? estimateTextBounds(value, edit.fontSize);
            this._pushHistory();
            this._items[idx] = {
                ...this._items[idx],
                text: value,
                color: edit.color,
                fontSize: edit.fontSize,
                width: bounds.width,
                height: bounds.height,
            };
            this._selectedId = edit.itemId;
            return {type: 'committed', itemId: edit.itemId};
        }
        if (!value.trim()) {
            return {type: 'discarded'};
        }
        const bounds = measuredBounds ?? estimateTextBounds(value, edit.fontSize);
        this._pushHistory();
        const item = {
            id: this._nextId++,
            type: 'text',
            x: edit.x,
            y: edit.y,
            width: bounds.width,
            height: bounds.height,
            text: value,
            color: edit.color,
            fontSize: edit.fontSize,
        };
        this._items.push(item);
        this._selectedId = null;
        return {type: 'committed', itemId: item.id};
    }

    getRenderScene() {
        const selected = this._findSelectedItem();
        return {
            items: this._items.map(cloneItem),
            draft: cloneItem(this._draft),
            textEditing: this._textEditing ? {...this._textEditing} : null,
            selectedId: this._selectedId,
            selectionHandles: handlesForItem(selected),
            activeTool: this._activeTool,
            hasAnnotations: this._items.length > 0,
            canUndo: this.canUndo,
            canRedo: this.canRedo,
        };
    }

    exportPreferences() {
        return JSON.stringify({
            lastTool: this._lastTool,
            ...this._style,
        });
    }

    loadPreferences(raw) {
        if (typeof raw !== 'string' || !raw.trim()) {
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (_err) {
            return;
        }
        if (!parsed || typeof parsed !== 'object') {
            return;
        }
        if (typeof parsed.lastTool === 'string' && TOOL_ID_SET.has(parsed.lastTool)) {
            this._lastTool = parsed.lastTool;
        }
        const savedTool = this._activeTool;
        this._activeTool = null;
        this.updateStyle({...parsed, recordRecent: false, _seedLegacyStrokeWidths: true});
        this._activeTool = savedTool;
    }
}
