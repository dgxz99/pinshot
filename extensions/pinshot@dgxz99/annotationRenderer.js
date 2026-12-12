import Cairo from 'cairo';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';

import {isLightColor} from './annotationColor.js';
import {computeCropPixelRect} from './pinGeometry.js';

const TEXT_PADDING_X = 4;
const TEXT_PADDING_Y = 2;

function disposeContext(cr) {
    if (cr && typeof cr.$dispose === 'function') {
        cr.$dispose();
    }
}

export function finishSurface(surface) {
    if (surface && typeof surface.finish === 'function') {
        surface.finish();
    }
}

function parseHexColor(hex, alpha = 1.0) {
    if (typeof hex !== 'string') {
        return [1, 0.23, 0.19, alpha];
    }
    const clean = hex.trim().replace(/^#/, '');
    if (clean.length === 6) {
        const r = parseInt(clean.slice(0, 2), 16);
        const g = parseInt(clean.slice(2, 4), 16);
        const b = parseInt(clean.slice(4, 6), 16);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            return [r / 255, g / 255, b / 255, alpha];
        }
    }
    return [1, 0.23, 0.19, alpha];
}

function setColor(cr, hex, alpha = 1.0) {
    const [r, g, b, a] = parseHexColor(hex, alpha);
    cr.setSourceRGBA(r, g, b, a);
}

function pointsBoundingBox(points, pad) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of points) {
        if (x < minX) {
            minX = x;
        }
        if (y < minY) {
            minY = y;
        }
        if (x > maxX) {
            maxX = x;
        }
        if (y > maxY) {
            maxY = y;
        }
    }
    return [minX - pad, minY - pad, (maxX - minX) + pad * 2, (maxY - minY) + pad * 2];
}

/**
 * 离屏源底图与马赛克/平滑模糊缓存：
 * - 延迟构建，仅当画布出现马赛克、模糊或荧光笔图元时才生成对应采样；
 * - 统一管理所有离屏缩略 surface 的 finish() 释放；调用方可指定是否接管 baseSurface 生命周期。
 */
export class MosaicAssetCache {
    constructor(baseSurface, surfaceScale = 1.0, originPixelX = 0, originPixelY = 0, {ownsBase = false} = {}) {
        this._baseSurface = baseSurface;
        this._ownsBase = ownsBase;
        this._surfaceScale = surfaceScale > 0 ? surfaceScale : 1.0;
        this._originPixelX = originPixelX;
        this._originPixelY = originPixelY;
        this._pixelWidth = baseSurface ? baseSurface.getWidth() : 0;
        this._pixelHeight = baseSurface ? baseSurface.getHeight() : 0;
        this._cache = new Map();
    }

    get ready() {
        return Boolean(this._baseSurface && this._pixelWidth > 0 && this._pixelHeight > 0);
    }

    /** 返回源底图映射到逻辑坐标系的绘制参数（供荧光笔预览实现与导出一致的真实正片叠底） */
    getBaseEntry() {
        if (!this.ready) {
            return null;
        }
        return {
            surface: this._baseSurface,
            scaleX: 1 / this._surfaceScale,
            scaleY: 1 / this._surfaceScale,
            offsetLogicalX: this._originPixelX / this._surfaceScale,
            offsetLogicalY: this._originPixelY / this._surfaceScale,
            filter: Cairo.Filter.BILINEAR,
        };
    }

    getEntry(effect, mosaicSize) {
        if (!this.ready) {
            return null;
        }
        const safeSize = Math.max(4, Math.round(Number(mosaicSize) || 10));
        const key = `${effect}:${safeSize}`;
        if (this._cache.has(key)) {
            return this._cache.get(key);
        }

        const blockPx = Math.max(2, safeSize * this._surfaceScale);
        if (effect === 'blur') {
            const factor1 = Math.max(2, blockPx * 0.65);
            const w1 = Math.max(1, Math.round(this._pixelWidth / factor1));
            const h1 = Math.max(1, Math.round(this._pixelHeight / factor1));
            const mid = new Cairo.ImageSurface(Cairo.Format.ARGB32, w1, h1);
            try {
                const cr1 = new Cairo.Context(mid);
                try {
                    cr1.scale(w1 / this._pixelWidth, h1 / this._pixelHeight);
                    cr1.setSourceSurface(this._baseSurface, 0, 0);
                    cr1.getSource().setFilter(Cairo.Filter.BILINEAR);
                    cr1.paint();
                } finally {
                    disposeContext(cr1);
                }

                const factor2 = Math.max(1.5, blockPx * 0.35);
                const w2 = Math.max(1, Math.round(w1 / factor2));
                const h2 = Math.max(1, Math.round(h1 / factor2));
                const small = new Cairo.ImageSurface(Cairo.Format.ARGB32, w2, h2);
                const cr2 = new Cairo.Context(small);
                try {
                    cr2.scale(w2 / w1, h2 / h1);
                    cr2.setSourceSurface(mid, 0, 0);
                    cr2.getSource().setFilter(Cairo.Filter.BILINEAR);
                    cr2.paint();
                } finally {
                    disposeContext(cr2);
                }

                const entry = {
                    surface: small,
                    scaleX: (this._pixelWidth / this._surfaceScale) / w2,
                    scaleY: (this._pixelHeight / this._surfaceScale) / h2,
                    offsetLogicalX: this._originPixelX / this._surfaceScale,
                    offsetLogicalY: this._originPixelY / this._surfaceScale,
                    filter: Cairo.Filter.BILINEAR,
                };
                this._cache.set(key, entry);
                return entry;
            } finally {
                finishSurface(mid);
            }
        }

        const smallW = Math.max(1, Math.round(this._pixelWidth / blockPx));
        const smallH = Math.max(1, Math.round(this._pixelHeight / blockPx));
        const small = new Cairo.ImageSurface(Cairo.Format.ARGB32, smallW, smallH);
        const scr = new Cairo.Context(small);
        try {
            scr.scale(smallW / this._pixelWidth, smallH / this._pixelHeight);
            scr.setSourceSurface(this._baseSurface, 0, 0);
            scr.getSource().setFilter(Cairo.Filter.BILINEAR);
            scr.paint();
        } finally {
            disposeContext(scr);
        }

        const entry = {
            surface: small,
            scaleX: (this._pixelWidth / this._surfaceScale) / smallW,
            scaleY: (this._pixelHeight / this._surfaceScale) / smallH,
            offsetLogicalX: this._originPixelX / this._surfaceScale,
            offsetLogicalY: this._originPixelY / this._surfaceScale,
            filter: Cairo.Filter.NEAREST,
        };
        this._cache.set(key, entry);
        return entry;
    }

    dispose() {
        for (const entry of this._cache.values()) {
            finishSurface(entry.surface);
        }
        this._cache.clear();
        if (this._ownsBase) {
            finishSurface(this._baseSurface);
        }
        this._baseSurface = null;
    }
}

function buildTextLayout(cr, text, fontSize) {
    const layout = PangoCairo.create_layout(cr);
    const desc = Pango.FontDescription.from_string(`Sans Bold ${Math.max(10, Math.round(fontSize))}px`);
    layout.set_font_description(desc);
    layout.set_text(String(text ?? ''), -1);
    return layout;
}

/** 精确测量多行文字图元逻辑宽高与指定字符位置对应的光标矩形（供 IME 候选浮窗跟随） */
export function measureTextMetrics(text, fontSize, caretIndex = null) {
    const probe = new Cairo.ImageSurface(Cairo.Format.ARGB32, 1, 1);
    const cr = new Cairo.Context(probe);
    try {
        const safeText = String(text ?? '');
        const layout = buildTextLayout(cr, safeText.length > 0 ? safeText : ' ', fontSize);
        const [pw, ph] = layout.get_pixel_size();
        let caret = {x: TEXT_PADDING_X, y: TEXT_PADDING_Y, width: 2, height: Math.max(16, ph)};
        if (caretIndex !== null && safeText.length > 0) {
            const clamped = Math.min(Math.max(0, caretIndex), safeText.length);
            const prefix = safeText.slice(0, clamped);
            const byteIndex = new TextEncoder().encode(prefix).length;
            const [strong] = layout.get_cursor_pos(byteIndex);
            if (strong) {
                caret = {
                    x: TEXT_PADDING_X + strong.x / Pango.SCALE,
                    y: TEXT_PADDING_Y + strong.y / Pango.SCALE,
                    width: 2,
                    height: Math.max(16, strong.height / Pango.SCALE),
                };
            }
        }
        return {
            width: Math.max(24, pw + TEXT_PADDING_X * 2),
            height: Math.max(Math.round(fontSize * 1.35), ph + TEXT_PADDING_Y * 2),
            caret,
        };
    } finally {
        disposeContext(cr);
        finishSurface(probe);
    }
}

function drawRoundedRectPath(cr, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.arc(x + w - radius, y + h - radius, radius, 0, Math.PI / 2);
    cr.arc(x + radius, y + h - radius, radius, Math.PI / 2, Math.PI);
    cr.arc(x + radius, y + radius, radius, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

function drawRectItem(cr, item) {
    const {x, y, width, height, color, strokeWidth = 3, filled = false} = item;
    if (width <= 0 || height <= 0) {
        return;
    }
    cr.save();
    cr.newPath();
    setColor(cr, color, 1.0);
    cr.rectangle(x, y, width, height);
    if (filled) {
        cr.fill();
    } else {
        cr.setLineWidth(strokeWidth);
        cr.setLineJoin(Cairo.LineJoin.MITER);
        cr.stroke();
    }
    cr.restore();
}

function drawEllipseItem(cr, item) {
    const {x, y, width, height, color, strokeWidth = 3, filled = false} = item;
    if (width < 1 || height < 1) {
        return;
    }
    cr.save();
    cr.newPath();
    cr.translate(x + width / 2, y + height / 2);
    cr.scale(width / 2, height / 2);
    cr.arc(0, 0, 1, 0, Math.PI * 2);
    cr.restore();
    cr.save();
    setColor(cr, color, 1.0);
    if (filled) {
        cr.fill();
    } else {
        cr.setLineWidth(strokeWidth);
        cr.stroke();
    }
    cr.restore();
}

function drawArrowItem(cr, item) {
    const {x1, y1, x2, y2, color, strokeWidth = 3, arrowStyle = 'tapered'} = item;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1) {
        return;
    }

    cr.save();
    cr.newPath();
    setColor(cr, color, 1.0);

    if (arrowStyle === 'line' || arrowStyle === 'dashed') {
        cr.setLineWidth(strokeWidth);
        cr.setLineCap(Cairo.LineCap.ROUND);
        if (arrowStyle === 'dashed') {
            cr.setDash([Math.max(8, strokeWidth * 3.2), Math.max(5, strokeWidth * 2.0)], 0);
        }
        cr.moveTo(x1, y1);
        cr.lineTo(x2, y2);
        cr.stroke();
        cr.restore();
        return;
    }

    const angle = Math.atan2(dy, dx);
    if (arrowStyle === 'tapered') {
        // 细尾锥形实心箭头：尾部圆润细尖、向颈部渐宽并衔接带内凹箭尾的三角箭头
        const ux = dx / len;
        const uy = dy / len;
        const nx = -uy;
        const ny = ux;
        const headLen = Math.min(len * 0.56, Math.max(15, strokeWidth * 5.2));
        const headHalfW = Math.min(len * 0.34, Math.max(6.8, strokeWidth * 2.35));
        const neckLen = headLen * 0.78;
        const neckHalfW = Math.min(headHalfW * 0.55, Math.max(1.8, strokeWidth * 0.82));
        const tailHalfW = Math.min(neckHalfW * 0.45, Math.max(0.55, strokeWidth * 0.22));

        const lWingX = x2 - ux * headLen + nx * headHalfW;
        const lWingY = y2 - uy * headLen + ny * headHalfW;
        const lNeckX = x2 - ux * neckLen + nx * neckHalfW;
        const lNeckY = y2 - uy * neckLen + ny * neckHalfW;
        const rNeckX = x2 - ux * neckLen - nx * neckHalfW;
        const rNeckY = y2 - uy * neckLen - ny * neckHalfW;
        const rWingX = x2 - ux * headLen - nx * headHalfW;
        const rWingY = y2 - uy * headLen - ny * headHalfW;

        cr.moveTo(x2, y2);
        cr.lineTo(lWingX, lWingY);
        cr.lineTo(lNeckX, lNeckY);
        cr.arc(x1, y1, tailHalfW, angle + Math.PI / 2, angle + Math.PI * 1.5);
        cr.lineTo(rNeckX, rNeckY);
        cr.lineTo(rWingX, rWingY);
        cr.closePath();
        cr.fill();
        cr.restore();
        return;
    }

    // 常规等宽实心箭头
    const headLen = Math.min(len * 0.65, Math.max(12, strokeWidth * 4.2));
    const headSpread = Math.PI / 6.5;
    const shaftEndX = x2 - Math.cos(angle) * (headLen * 0.72);
    const shaftEndY = y2 - Math.sin(angle) * (headLen * 0.72);

    cr.setLineWidth(strokeWidth);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.moveTo(x1, y1);
    cr.lineTo(shaftEndX, shaftEndY);
    cr.stroke();

    cr.newPath();
    cr.moveTo(x2, y2);
    cr.lineTo(x2 - headLen * Math.cos(angle - headSpread), y2 - headLen * Math.sin(angle - headSpread));
    cr.lineTo(x2 - headLen * 0.75 * Math.cos(angle), y2 - headLen * 0.75 * Math.sin(angle));
    cr.lineTo(x2 - headLen * Math.cos(angle + headSpread), y2 - headLen * Math.sin(angle + headSpread));
    cr.closePath();
    cr.fill();
    cr.restore();
}

function tracePolyline(cr, pts) {
    cr.newPath();
    cr.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i += 1) {
        cr.lineTo(pts[i][0], pts[i][1]);
    }
}

function drawStrokePathItem(cr, item, isHighlighter, mosaicCache, interactive) {
    const pts = item.points;
    if (!Array.isArray(pts) || pts.length < 2) {
        return;
    }
    const lineWidth = item.strokeWidth ?? (isHighlighter ? 16 : 3);
    cr.save();
    if (isHighlighter) {
        const baseEntry = interactive ? mosaicCache?.getBaseEntry() : null;
        if (baseEntry) {
            // 预览层在透明 St.DrawingArea 上先贴入底图再执行 MULTIPLY，保证与高清导出 100% 视觉一致
            const [bx, by, bw, bh] = pointsBoundingBox(pts, lineWidth / 2 + 2);
            cr.rectangle(bx, by, bw, bh);
            cr.clip();

            cr.pushGroup();
            cr.save();
            cr.translate(baseEntry.offsetLogicalX, baseEntry.offsetLogicalY);
            cr.scale(baseEntry.scaleX, baseEntry.scaleY);
            cr.setSourceSurface(baseEntry.surface, 0, 0);
            cr.getSource().setFilter(baseEntry.filter);
            cr.paint();
            cr.restore();

            cr.setOperator(Cairo.Operator.MULTIPLY);
            setColor(cr, item.color, 0.42);
            cr.setLineWidth(lineWidth);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            tracePolyline(cr, pts);
            cr.stroke();
            const blended = cr.popGroup();

            cr.pushGroup();
            cr.setSourceRGBA(1, 1, 1, 1);
            cr.setLineWidth(lineWidth);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            tracePolyline(cr, pts);
            cr.stroke();
            const mask = cr.popGroup();

            cr.setSource(blended);
            cr.mask(mask);
            cr.restore();
            return;
        }
        cr.setOperator(Cairo.Operator.MULTIPLY);
        setColor(cr, item.color, 0.42);
    } else {
        setColor(cr, item.color, 1.0);
    }
    cr.setLineWidth(lineWidth);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    tracePolyline(cr, pts);
    cr.stroke();
    cr.restore();
}

function drawMosaicItem(cr, item, mosaicCache) {
    const entry = mosaicCache?.getEntry(item.effect ?? 'pixel', item.mosaicSize ?? 10);
    cr.save();
    if (item.shape === 'brush') {
        const pts = item.points ?? [];
        if (pts.length < 2) {
            cr.restore();
            return;
        }
        const radius = Math.max(4, (item.strokeWidth ?? 20) / 2);
        if (!entry) {
            cr.setSourceRGBA(0.3, 0.3, 0.35, 0.75);
            cr.setLineWidth(radius * 2);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            tracePolyline(cr, pts);
            cr.stroke();
            cr.restore();
            return;
        }
        // 先按笔画局部外包框裁剪再 pushGroup，避免超长图单笔画分配整张大图内存
        const [bx, by, bw, bh] = pointsBoundingBox(pts, radius + 2);
        cr.rectangle(bx, by, bw, bh);
        cr.clip();

        cr.pushGroup();
        cr.translate(entry.offsetLogicalX, entry.offsetLogicalY);
        cr.scale(entry.scaleX, entry.scaleY);
        cr.setSourceSurface(entry.surface, 0, 0);
        cr.getSource().setFilter(entry.filter);
        cr.paint();
        const pattern = cr.popGroup();

        cr.pushGroup();
        cr.setSourceRGBA(1, 1, 1, 1);
        cr.setLineWidth(radius * 2);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        tracePolyline(cr, pts);
        cr.stroke();
        const mask = cr.popGroup();

        cr.setSource(pattern);
        cr.mask(mask);
        cr.restore();
        return;
    }

    const {x, y, width, height} = item;
    if (width <= 0 || height <= 0) {
        cr.restore();
        return;
    }
    cr.rectangle(x, y, width, height);
    cr.clip();
    if (entry) {
        cr.translate(entry.offsetLogicalX, entry.offsetLogicalY);
        cr.scale(entry.scaleX, entry.scaleY);
        cr.setSourceSurface(entry.surface, 0, 0);
        cr.getSource().setFilter(entry.filter);
        cr.paint();
    } else {
        cr.setSourceRGBA(0.25, 0.25, 0.3, 0.78);
        cr.paint();
    }
    cr.restore();
}

function drawTextItem(cr, item, editingMeta = null) {
    const {x, y, text, color, fontSize = 18} = item;
    const display = String(text ?? '');
    cr.save();
    cr.newPath();

    const layout = buildTextLayout(cr, display.length > 0 ? display : ' ', fontSize);
    const [pw, ph] = layout.get_pixel_size();
    const boxW = Math.max(28, pw + TEXT_PADDING_X * 2);
    const boxH = Math.max(Math.round(fontSize * 1.35), ph + TEXT_PADDING_Y * 2);

    if (editingMeta) {
        cr.setSourceRGBA(0.08, 0.09, 0.12, 0.58);
        drawRoundedRectPath(cr, x, y, boxW, boxH, 4);
        cr.fillPreserve();
        cr.setSourceRGBA(0.47, 0.68, 0.93, 0.95);
        cr.setLineWidth(1.5);
        cr.stroke();
    }

    if (display.length > 0) {
        cr.moveTo(x + TEXT_PADDING_X + 1, y + TEXT_PADDING_Y + 1);
        cr.setSourceRGBA(0, 0, 0, 0.45);
        PangoCairo.show_layout(cr, layout);

        cr.moveTo(x + TEXT_PADDING_X, y + TEXT_PADDING_Y);
        setColor(cr, color, 1.0);
        PangoCairo.show_layout(cr, layout);
        cr.newPath();
    }

    if (editingMeta) {
        const encoder = new TextEncoder();
        const preStart = editingMeta.preeditStart ?? 0;
        const preEnd = editingMeta.preeditEnd ?? 0;
        if (preEnd > preStart && display.length >= preEnd) {
            const b1 = encoder.encode(display.slice(0, preStart)).length;
            const b2 = encoder.encode(display.slice(0, preEnd)).length;
            const [p1] = layout.get_cursor_pos(b1);
            const [p2] = layout.get_cursor_pos(b2);
            if (p1 && p2) {
                const ux1 = x + TEXT_PADDING_X + p1.x / Pango.SCALE;
                const ux2 = x + TEXT_PADDING_X + p2.x / Pango.SCALE;
                const uy = y + TEXT_PADDING_Y + (p1.y + p1.height) / Pango.SCALE - 1;
                cr.newPath();
                cr.setSourceRGBA(0.47, 0.68, 0.93, 0.95);
                cr.setLineWidth(2);
                cr.moveTo(ux1, uy);
                cr.lineTo(Math.max(ux1 + 6, ux2), uy);
                cr.stroke();
            }
        }
        const caretChars = Math.min(Math.max(0, editingMeta.caretIndex ?? display.length), display.length);
        const caretBytes = encoder.encode(display.slice(0, caretChars)).length;
        const [strong] = layout.get_cursor_pos(caretBytes);
        const cx = x + TEXT_PADDING_X + (strong ? strong.x / Pango.SCALE : 0);
        const cy = y + TEXT_PADDING_Y + (strong ? strong.y / Pango.SCALE : 0);
        const ch = strong ? Math.max(14, strong.height / Pango.SCALE) : Math.round(fontSize * 1.2);
        cr.newPath();
        cr.setSourceRGBA(1, 1, 1, 0.95);
        cr.setLineWidth(1.8);
        cr.moveTo(cx, cy + 1);
        cr.lineTo(cx, cy + ch - 1);
        cr.stroke();
    }

    cr.newPath();
    cr.restore();
}

function drawStepItem(cr, item) {
    const {x, y, number = 1, color, size = 26, filled = true} = item;
    const radius = Math.max(10, size / 2);
    const isSolid = filled !== false;

    cr.save();
    // 每次绘制序号前显式清空路径，防止上一次 show_layout 遗留当前点导致相邻序号之间连线
    cr.newPath();
    if (isSolid) {
        setColor(cr, color, 1.0);
        cr.arc(x, y, radius, 0, Math.PI * 2);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.92);
        cr.setLineWidth(2);
        cr.stroke();
    } else {
        const ringWidth = Math.max(2.2, size * 0.095);
        cr.setSourceRGBA(0, 0, 0, 0.28);
        cr.setLineWidth(ringWidth);
        cr.arc(x + 0.8, y + 0.8, radius - ringWidth / 2, 0, Math.PI * 2);
        cr.stroke();

        cr.newPath();
        setColor(cr, color, 1.0);
        cr.setLineWidth(ringWidth);
        cr.arc(x, y, radius - ringWidth / 2, 0, Math.PI * 2);
        cr.stroke();
    }

    const layout = PangoCairo.create_layout(cr);
    const fontPx = Math.max(11, Math.round(size * 0.54));
    layout.set_font_description(Pango.FontDescription.from_string(`Sans Bold ${fontPx}px`));
    layout.set_text(String(number), -1);
    const [tw, th] = layout.get_pixel_size();
    const tx = x - tw / 2;
    const ty = y - th / 2;

    if (isSolid) {
        cr.moveTo(tx, ty);
        if (isLightColor(color)) {
            cr.setSourceRGBA(0.11, 0.11, 0.12, 1.0);
        } else {
            cr.setSourceRGBA(1, 1, 1, 1.0);
        }
        PangoCairo.show_layout(cr, layout);
    } else {
        cr.moveTo(tx + 0.8, ty + 0.8);
        cr.setSourceRGBA(0, 0, 0, 0.35);
        PangoCairo.show_layout(cr, layout);

        cr.moveTo(tx, ty);
        setColor(cr, color, 1.0);
        PangoCairo.show_layout(cr, layout);
    }
    cr.newPath();
    cr.restore();
}

function drawItem(cr, item, mosaicCache, interactive) {
    switch (item.type) {
    case 'rect':
        drawRectItem(cr, item);
        break;
    case 'ellipse':
        drawEllipseItem(cr, item);
        break;
    case 'arrow':
        drawArrowItem(cr, item);
        break;
    case 'brush':
        drawStrokePathItem(cr, item, false, mosaicCache, interactive);
        break;
    case 'highlighter':
        drawStrokePathItem(cr, item, true, mosaicCache, interactive);
        break;
    case 'mosaic':
        drawMosaicItem(cr, item, mosaicCache);
        break;
    case 'text':
        drawTextItem(cr, item, null);
        break;
    case 'step':
        drawStepItem(cr, item);
        break;
    default:
        break;
    }
}

function drawSelectionChrome(cr, scene) {
    if (!scene.selectedId) {
        return;
    }
    const item = scene.items.find(it => it.id === scene.selectedId);
    if (!item) {
        return;
    }
    cr.save();
    cr.newPath();
    if (item.type === 'rect' || item.type === 'ellipse' || item.type === 'text' ||
        (item.type === 'mosaic' && item.shape === 'rect')) {
        cr.setSourceRGBA(0.47, 0.68, 0.93, 0.9);
        cr.setLineWidth(1.2);
        cr.setDash([4, 3], 0);
        cr.rectangle(item.x - 2, item.y - 2, item.width + 4, item.height + 4);
        cr.stroke();
    } else if (item.type === 'step') {
        cr.setSourceRGBA(0.47, 0.68, 0.93, 0.9);
        cr.setLineWidth(1.5);
        cr.setDash([4, 3], 0);
        cr.arc(item.x, item.y, (item.size ?? 26) / 2 + 4, 0, Math.PI * 2);
        cr.stroke();
    }
    cr.setDash([], 0);
    for (const handle of scene.selectionHandles ?? []) {
        cr.newPath();
        cr.setSourceRGBA(1, 1, 1, 1);
        cr.arc(handle.x, handle.y, 5, 0, Math.PI * 2);
        cr.fillPreserve();
        cr.setSourceRGBA(0.21, 0.52, 0.89, 1);
        cr.setLineWidth(1.8);
        cr.stroke();
    }
    cr.newPath();
    cr.restore();
}

/**
 * 统一绘制场景入口（供屏幕 St.DrawingArea 预览与物理分辨率高清导出共同调用）
 */
export function paintScene(cr, scene, mosaicCache = null, {interactive = true} = {}) {
    if (!scene) {
        return;
    }
    const editingId = scene.textEditing?.itemId ?? null;
    for (const item of scene.items ?? []) {
        if (interactive && editingId !== null && item.id === editingId) {
            continue;
        }
        drawItem(cr, item, mosaicCache, interactive);
    }
    if (interactive && scene.draft) {
        drawItem(cr, scene.draft, mosaicCache, interactive);
    }
    if (interactive && scene.textEditing && !scene.textEditing.nativeEntry) {
        drawTextItem(cr, scene.textEditing, scene.textEditing);
    }
    if (interactive) {
        drawSelectionChrome(cr, scene);
    }
}

/** 使用 GLib.file_open_tmp 原子创建 0600 唯一临时文件，执行回调后必定清理 */
function withTempPngPath(template, fn) {
    const [fd, tmpPath] = GLib.file_open_tmp(template);
    GLib.close(fd);
    try {
        return fn(tmpPath);
    } finally {
        try {
            GLib.unlink(tmpPath);
        } catch (err) {
            console.warn(`[pinshot] 清理临时 PNG 文件失败 (${tmpPath}): ${err}`);
        }
    }
}

/** 将 Cairo.ImageSurface 编码为 PNG GLib.Bytes */
function surfaceToPngBytes(surface) {
    return withTempPngPath('pinshot-export-XXXXXX.png', tmpPath => {
        surface.writeToPNG(tmpPath);
        const [ok, contents] = GLib.file_get_contents(tmpPath);
        if (!ok) {
            throw new Error('读取合成 PNG 字节失败');
        }
        return new GLib.Bytes(contents);
    });
}

/** 从 PNG GLib.Bytes 解码为 Cairo.ImageSurface */
export function pngBytesToSurface(bytes) {
    return withTempPngPath('pinshot-decode-XXXXXX.png', tmpPath => {
        const data = bytes.toArray();
        GLib.file_set_contents_full(tmpPath, data, GLib.FileSetContentsFlags.NONE, 0o600);
        const surface = Cairo.ImageSurface.createFromPNG(tmpPath);
        if (surface.getWidth() <= 0 || surface.getHeight() <= 0) {
            finishSurface(surface);
            throw new Error('解码 PNG 图像失败');
        }
        return surface;
    });
}

/**
 * 区域截图物理分辨率高清合成：
 * 使用与 computeCropPixelRect 严格一致的单一变换矩阵 translate(-crop.left, -crop.top) + scale(scale, scale)，
 * 保证分数缩放（1.25x / 1.5x / 2x）下无 1 像素偏移。
 */
export function composeRegionAnnotationsToPngBytes(baseCropSurface, rect, scale, textureWidth, textureHeight, scene) {
    const crop = computeCropPixelRect(rect, scale, textureWidth, textureHeight);
    if (!crop) {
        throw new Error('截图选区超出冻结画面');
    }
    const output = new Cairo.ImageSurface(Cairo.Format.ARGB32, crop.width, crop.height);
    const mosaicCache = new MosaicAssetCache(baseCropSurface, scale, crop.left, crop.top);
    const cr = new Cairo.Context(output);
    try {
        cr.setSourceSurface(baseCropSurface, 0, 0);
        cr.paint();

        cr.save();
        cr.translate(-crop.left, -crop.top);
        cr.scale(scale, scale);
        paintScene(cr, scene, mosaicCache, {interactive: false});
        cr.restore();

        return surfaceToPngBytes(output);
    } finally {
        disposeContext(cr);
        mosaicCache.dispose();
        finishSurface(output);
    }
}

/**
 * 已有贴图或滚动长截图物理分辨率高清合成：
 * 以源图完整物理分辨率为画布，将逻辑坐标图元按 sourceScale 精准放大渲染并导出 PNG 字节。
 */
export function composeImageAnnotationsToPngBytes(sourcePath, sourceScale, scene) {
    const safeScale = Number(sourceScale) > 0 ? Number(sourceScale) : 1.0;
    const baseSurface = Cairo.ImageSurface.createFromPNG(sourcePath);
    const pxW = baseSurface.getWidth();
    const pxH = baseSurface.getHeight();
    if (pxW <= 0 || pxH <= 0) {
        finishSurface(baseSurface);
        throw new Error('无法读取源图片像素尺寸');
    }
    const output = new Cairo.ImageSurface(Cairo.Format.ARGB32, pxW, pxH);
    const mosaicCache = new MosaicAssetCache(baseSurface, safeScale, 0, 0);
    const cr = new Cairo.Context(output);
    try {
        cr.setSourceSurface(baseSurface, 0, 0);
        cr.paint();

        cr.save();
        cr.scale(safeScale, safeScale);
        paintScene(cr, scene, mosaicCache, {interactive: false});
        cr.restore();

        return surfaceToPngBytes(output);
    } finally {
        disposeContext(cr);
        mosaicCache.dispose();
        finishSurface(output);
        finishSurface(baseSurface);
    }
}
