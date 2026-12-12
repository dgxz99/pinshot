/** 纯 JS 内置标注画布视口缩放、平移与二级属性条布局几何（零 GNOME 依赖） */

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

const TOOLBAR_RESERVE_H = 128;
const MARGIN_X = 40;
const MIN_ZOOM_FLOOR = 0.08;
const MAX_ZOOM = 8.0;

/**
 * 计算已有贴图或滚动长截图打开内置标注画布时的初始视口矩形（逻辑坐标）：
 * - 普通贴图：优先保持原位与当前缩放比例；若超出工作区或处于迷你态则自动展开/适屏居中。
 * - 长截图：适屏居中并留出工具条与二级属性条空间。
 */
export function computeInitialViewport({mode, logicalWidth, logicalHeight, workArea, anchor = null}) {
    const safeW = Math.max(1, Number(logicalWidth) || 1);
    const safeH = Math.max(1, Number(logicalHeight) || 1);
    const availW = Math.max(120, workArea.width - MARGIN_X * 2);
    const availH = Math.max(120, workArea.height - TOOLBAR_RESERVE_H);
    const fitZoom = Math.min(1.0, availW / safeW, availH / safeH);
    // 极小图按真实逻辑坐标保持与导出一致，仅适当放大初始可视倍率便于标注
    const tinyBoost = Math.max(safeW, safeH) < 24 ? Math.min(MAX_ZOOM, 48 / Math.max(safeW, safeH)) : 1.0;
    const minZoom = Math.min(MIN_ZOOM_FLOOR, fitZoom * 0.5);

    if (mode === 'pin' && anchor && !anchor.mini) {
        const curZoom = Number(anchor.scale) > 0 ? Number(anchor.scale) : 1.0;
        const w = safeW * curZoom;
        const h = safeH * curZoom;
        const fitsInWorkArea = w <= workArea.width - 16 && h <= workArea.height - 96;
        if (fitsInWorkArea) {
            const x = clamp(anchor.x, workArea.x + 8, Math.max(workArea.x + 8, workArea.x + workArea.width - w - 8));
            const y = clamp(anchor.y, workArea.y + 8, Math.max(workArea.y + 8, workArea.y + workArea.height - h - 8));
            return {
                x,
                y,
                width: w,
                height: h,
                zoom: curZoom,
                minZoom,
                maxZoom: MAX_ZOOM,
                logicalWidth: safeW,
                logicalHeight: safeH,
            };
        }
    }

    const zoom = fitZoom * tinyBoost;
    const width = safeW * zoom;
    const height = safeH * zoom;
    let x;
    let y;
    if (mode === 'longshot' && anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y)) {
        const anchorW = Number.isFinite(anchor.width) && anchor.width > 0 ? anchor.width : width;
        const anchorH = Number.isFinite(anchor.height) && anchor.height > 0 ? anchor.height : height;
        const minX = workArea.x + 16;
        const maxX = Math.max(minX, workArea.x + workArea.width - width - 16);
        const minY = workArea.y + 16;
        const maxY = Math.max(minY, workArea.y + workArea.height - TOOLBAR_RESERVE_H - height);
        const preferredX = Math.round(anchor.x + (anchorW - width) / 2);
        const preferredY = height < anchorH
            ? Math.round(anchor.y + (anchorH - height) / 2)
            : Math.round(anchor.y);
        x = clamp(preferredX, minX, maxX);
        y = clamp(preferredY, minY, maxY);
    } else {
        x = Math.round(workArea.x + (workArea.width - width) / 2);
        y = Math.round(workArea.y + Math.max(16, (workArea.height - TOOLBAR_RESERVE_H - height) / 2));
    }

    return {
        x,
        y,
        width,
        height,
        zoom,
        minZoom,
        maxZoom: MAX_ZOOM,
        logicalWidth: safeW,
        logicalHeight: safeH,
    };
}

function clampAxis(pos, size, areaStart, areaSize) {
    if (size <= areaSize) {
        const visiblePad = Math.min(64, Math.max(8, size / 2));
        const low = areaStart - size + visiblePad;
        const high = areaStart + areaSize - visiblePad;
        return low <= high ? clamp(pos, low, high) : areaStart + (areaSize - size) / 2;
    }
    const edgeGap = 24;
    const low = areaStart + areaSize - size - edgeGap;
    const high = areaStart + edgeGap;
    return low <= high ? clamp(pos, low, high) : areaStart + (areaSize - size) / 2;
}

function clampPanPosition(x, y, width, height, workArea) {
    return [
        clampAxis(x, width, workArea.x, workArea.width),
        clampAxis(y, height, workArea.y, workArea.height),
    ];
}

/** 围绕鼠标指针点缩放画布，保持指针所指图像点屏幕位置不变 */
export function zoomViewportAround(viewport, targetZoom, [px, py], workArea) {
    const nextZoom = clamp(targetZoom, viewport.minZoom, viewport.maxZoom);
    const [ix, iy] = screenToImage([px, py], viewport);
    const nextWidth = viewport.logicalWidth * nextZoom;
    const nextHeight = viewport.logicalHeight * nextZoom;
    const rawX = px - ix * nextZoom;
    const rawY = py - iy * nextZoom;
    const [x, y] = workArea ? clampPanPosition(rawX, rawY, nextWidth, nextHeight, workArea) : [rawX, rawY];
    return {
        ...viewport,
        x,
        y,
        width: nextWidth,
        height: nextHeight,
        zoom: nextZoom,
    };
}

/** 拖拽平移画布并保持图像至少有一块可见区域留在工作区内 */
export function panViewport(viewport, [dx, dy], workArea) {
    const [x, y] = clampPanPosition(viewport.x + dx, viewport.y + dy, viewport.width, viewport.height, workArea);
    return {
        ...viewport,
        x,
        y,
    };
}

export function screenToImage([sx, sy], viewport) {
    return [
        (sx - viewport.x) / viewport.zoom,
        (sy - viewport.y) / viewport.zoom,
    ];
}

export function imageToScreen([ix, iy], viewport) {
    return [
        viewport.x + ix * viewport.zoom,
        viewport.y + iy * viewport.zoom,
    ];
}

/**
 * 二级属性条紧贴主工具条外侧放置：
 * - 若主工具条在选区下方，优先放主工具条下方，底边越界时翻至主工具条上方；
 * - 若主工具条在选区上方，优先放主工具条上方，顶边越界时翻至主工具条下方；
 * - 水平方向左对齐主工具条并钳制在当前显示器边界内。
 */
export function secondaryBarPosition([rx, ry, rw, rh], [tx, ty, tw, th], [sw, sh], monitor) {
    const gap = 6;
    const left = monitor.x + gap;
    const top = monitor.y + gap;
    const right = Math.max(left, monitor.x + monitor.width - sw - gap);
    const bottom = Math.max(top, monitor.y + monitor.height - sh - gap);

    const x = clamp(Math.round(tx), left, right);
    const belowY = Math.round(ty + th + gap);
    const aboveY = Math.round(ty - sh - gap);
    const toolbarIsAboveRect = ty + th <= ry + 2;

    if (toolbarIsAboveRect) {
        if (aboveY >= top) {
            return [x, aboveY];
        }
        return [x, clamp(belowY, top, bottom)];
    }
    if (belowY <= bottom) {
        return [x, belowY];
    }
    if (aboveY >= top) {
        return [x, aboveY];
    }
    const fallbackX = clamp(Math.round(rx + rw - sw), left, right);
    return [fallbackX, clamp(Math.round(ry + rh - sh - gap), top, bottom)];
}

/**
 * 无窗口自定义颜色弹层定位：
 * 优先右对齐紧贴二级属性条下方展开，底边越界时自动翻至二级属性条上方，并钳制在当前显示器边界内。
 */
export function colorPopoverPosition([sx, sy, sw, sh], [pw, ph], monitor) {
    const gap = 6;
    const left = monitor.x + gap;
    const top = monitor.y + gap;
    const right = Math.max(left, monitor.x + monitor.width - pw - gap);
    const bottom = Math.max(top, monitor.y + monitor.height - ph - gap);

    const x = clamp(Math.round(sx + sw - pw), left, right);
    const belowY = Math.round(sy + sh + gap);
    const aboveY = Math.round(sy - ph - gap);
    if (belowY <= bottom) {
        return [x, belowY];
    }
    if (aboveY >= top) {
        return [x, aboveY];
    }
    return [x, clamp(belowY, top, bottom)];
}

/**
 * 吸管像素放大镜跟随光标定位：默认在光标右下方偏移展示，靠显示器右边或底边时自动翻转。
 */
export function eyedropperLoupePosition([px, py], [lw, lh], monitor) {
    const offset = 18;
    const margin = 8;
    const left = monitor.x + margin;
    const top = monitor.y + margin;
    const right = Math.max(left, monitor.x + monitor.width - lw - margin);
    const bottom = Math.max(top, monitor.y + monitor.height - lh - margin);

    const rightX = Math.round(px + offset);
    const leftX = Math.round(px - lw - offset);
    const belowY = Math.round(py + offset);
    const aboveY = Math.round(py - lh - offset);

    const x = rightX <= right ? Math.max(left, rightX) : clamp(leftX, left, right);
    const y = belowY <= bottom ? Math.max(top, belowY) : clamp(aboveY, top, bottom);
    return [x, y];
}
