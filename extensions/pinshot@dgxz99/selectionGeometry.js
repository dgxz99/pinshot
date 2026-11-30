const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

/** 将任意方向拖出的两点转换为同一坐标系下的矩形 */
export function regionBetween([x, y], [dx, dy]) {
    return [Math.min(x, dx), Math.min(y, dy), Math.abs(dx - x), Math.abs(dy - y)];
}

/** 八个控制点及其拖动方向，坐标为选区所在的逻辑坐标 */
export function handlesFor([x, y, width, height]) {
    const right = x + width;
    const bottom = y + height;
    return [
        [-1, -1, x, y], [1, -1, right, y], [-1, 1, x, bottom], [1, 1, right, bottom],
        [0, -1, x + width / 2, y], [0, 1, x + width / 2, bottom],
        [-1, 0, x, y + height / 2], [1, 0, right, y + height / 2],
    ];
}

/** 手柄命中优先于移动；细小选区按距离消解手柄重叠 */
export function handleAt(rect, [x, y], radius) {
    let nearest = null;
    let distance = Infinity;
    for (const handle of handlesFor(rect)) {
        const ox = x - handle[2];
        const oy = y - handle[3];
        const squared = ox * ox + oy * oy;
        if (Math.abs(ox) <= radius && Math.abs(oy) <= radius && squared < distance) {
            nearest = handle;
            distance = squared;
        }
    }
    return nearest;
}

export function containsPoint([x, y, width, height], [px, py]) {
    return px >= x && px <= x + width && py >= y && py <= y + height;
}

/** 将候选窗口或显示器矩形裁剪到可选边界内，过小则丢弃 */
export function clipRectToBounds([x, y, width, height], {left, top, right, bottom}, minEdge = 8) {
    const x1 = Math.max(left, Math.round(x));
    const y1 = Math.max(top, Math.round(y));
    const x2 = Math.min(right, Math.round(x + width));
    const y2 = Math.min(bottom, Math.round(y + height));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < minEdge || h < minEdge) {
        return null;
    }
    return [x1, y1, w, h];
}

/**
 * 根据显示器整屏与 GNOME 工作区（workArea）的差集推导系统顶栏 / 底部面板 / 侧边 Dock 矩形，
 * 兼容默认 GNOME Top Bar、Dash-to-Panel、Dash-to-Dock 等各类扩展面板。
 */
export function panelRectsFromWorkArea(monitor, workArea, minEdge = 8) {
    if (!monitor || !workArea) {
        return [];
    }
    const panels = [];
    const topH = workArea.y - monitor.y;
    if (topH >= minEdge) {
        panels.push([monitor.x, monitor.y, monitor.width, topH]);
    }
    const bottomY = workArea.y + workArea.height;
    const bottomH = (monitor.y + monitor.height) - bottomY;
    if (bottomH >= minEdge) {
        panels.push([monitor.x, bottomY, monitor.width, bottomH]);
    }
    const leftW = workArea.x - monitor.x;
    if (leftW >= minEdge) {
        panels.push([monitor.x, workArea.y, leftW, workArea.height]);
    }
    const rightX = workArea.x + workArea.width;
    const rightW = (monitor.x + monitor.width) - rightX;
    if (rightW >= minEdge) {
        panels.push([rightX, workArea.y, rightW, workArea.height]);
    }
    return panels;
}

/** 保持从顶到底的叠放顺序，剔除完全重合的候选矩形（例如全屏窗口与显示器矩形重合） */
export function dedupeSnapTargets(targets) {
    const seen = new Set();
    const result = [];
    for (const rect of targets) {
        if (!rect) {
            continue;
        }
        const key = `${rect[0]},${rect[1]},${rect[2]},${rect[3]}`;
        if (!seen.has(key)) {
            seen.add(key);
            result.push(rect);
        }
    }
    return result;
}

/** 按从顶到底的候选顺序命中指针下方最上层窗口或显示器 */
export function snapTargetAt(point, targets) {
    if (!targets || targets.length === 0) {
        return null;
    }
    for (const rect of targets) {
        if (containsPoint(rect, point)) {
            return rect;
        }
    }
    return null;
}

export function sameRect(a, b) {
    if (a === b) {
        return true;
    }
    if (!a || !b) {
        return false;
    }
    return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function rectsNearlyEqual(a, b, tol = 4) {
    return Math.abs(a[0] - b[0]) <= tol &&
        Math.abs(a[1] - b[1]) <= tol &&
        Math.abs((a[0] + a[2]) - (b[0] + b[2])) <= tol &&
        Math.abs((a[1] + a[3]) - (b[1] + b[3])) <= tol;
}

/**
 * 返回指针位置按「由细到粗」排列的嵌套吸附候选栈：
 * [最内层子区域, ..., 所属父面板, 最顶层可见窗口, 当前显示器]
 *
 * 仅纳入最顶层命中窗口自身的子区域，防止被遮挡下层窗口的子区域穿透。
 */
export function snapStackAt(point, windowTargets, monitorTargets, subRegionsByWindow = null) {
    const stack = [];
    let topWindowIndex = -1;
    for (let i = 0; i < (windowTargets?.length ?? 0); i += 1) {
        if (containsPoint(windowTargets[i], point)) {
            topWindowIndex = i;
            break;
        }
    }

    const exactAnchors = [];
    if (topWindowIndex >= 0) {
        exactAnchors.push(windowTargets[topWindowIndex]);
    }
    const monitor = snapTargetAt(point, monitorTargets);
    if (monitor && !exactAnchors.some(anchor => rectsNearlyEqual(anchor, monitor, 2))) {
        exactAnchors.push(monitor);
    }

    if (topWindowIndex >= 0 && Array.isArray(subRegionsByWindow?.[topWindowIndex])) {
        const matchedSubs = subRegionsByWindow[topWindowIndex]
            .filter(sub => sub && containsPoint(sub, point))
            .sort((a, b) => (a[2] * a[3]) - (b[2] * b[3]));
        for (const sub of matchedSubs) {
            // 与精确窗口/屏幕外框几乎重合的视觉子区域跳过，改用 Mutter 原生精确外框
            if (exactAnchors.some(anchor => rectsNearlyEqual(sub, anchor, 4))) {
                continue;
            }
            if (!stack.some(existing => rectsNearlyEqual(existing, sub, 4))) {
                stack.push(sub);
            }
        }
    }

    for (const anchor of exactAnchors) {
        if (!stack.some(existing => sameRect(existing, anchor))) {
            stack.push(anchor);
        }
    }

    return stack;
}

/** 区分点击选窗口与拖动自由框选：微小抖动仍视为单击 */
export function isClickGesture([x0, y0], [x1, y1], maxDistance = 4) {
    return Math.abs(x1 - x0) <= maxDistance && Math.abs(y1 - y0) <= maxDistance;
}

/** 尺寸角标优先贴在选区左上角外侧，顶部空间不足时折入内侧 */
export function sizeBadgePosition([x, y, width, height], [bw, bh], {left, top, right, bottom}) {
    const gap = 6;
    const maxX = Math.max(left + gap, right - bw - gap);
    const maxY = Math.max(top + gap, bottom - bh - gap);
    const aboveY = y - bh - gap;
    const inside = aboveY < top + gap;
    const bx = clamp(inside ? x + gap : x, left + gap, maxX);
    const by = clamp(inside ? y + gap : aboveY, top + gap, maxY);
    if (width <= 0 || height <= 0) {
        return [bx, by];
    }
    return [Math.round(bx), Math.round(by)];
}

/** 移动到边界时保留原选区尺寸 */
export function moveRegion([x, y, width, height], [dx, dy], {left, top, right, bottom}) {
    return [clamp(x + dx, left, right - width), clamp(y + dy, top, bottom - height), width, height];
}

/** 只拖动命中的边，固定对侧；既不翻转也不低于此模式的最小选区尺寸 */
export function resizeRegion([x, y, width, height], [hx, hy], [dx, dy], bounds, minEdge) {
    let right = x + width;
    let bottom = y + height;
    if (hx < 0) {
        x = clamp(x + dx, bounds.left, right - minEdge);
    } else if (hx > 0) {
        right = clamp(right + dx, x + minEdge, bounds.right);
    }
    if (hy < 0) {
        y = clamp(y + dy, bounds.top, bottom - minEdge);
    } else if (hy > 0) {
        bottom = clamp(bottom + dy, y + minEdge, bounds.bottom);
    }
    return [x, y, right - x, bottom - y];
}

/** 只复用完全落在共享屏幕可录制范围内的原选区，不静默裁掉一部分 */
export function initialRegionOnMonitor(region, monitor, bounds, minEdge) {
    if (!region) {
        return null;
    }
    const [stageX, stageY, width, height] = region;
    const x = stageX - monitor.x;
    const y = stageY - monitor.y;
    if (width < minEdge || height < minEdge || x < bounds.left || y < bounds.top ||
        x + width > bounds.right || y + height > bounds.bottom) {
        return null;
    }
    return [x, y, width, height];
}

function overlapArea([x, y, width, height], {x: ax, y: ay, width: aw, height: ah}) {
    const horizontal = Math.max(0, Math.min(x + width, ax + aw) - Math.max(x, ax));
    const vertical = Math.max(0, Math.min(y + height, ay + ah) - Math.max(y, ay));
    return horizontal * vertical;
}

/** 跨屏时让工具条留在选区面积最大的屏幕，不落到虚拟桌面的空隙 */
export function toolbarMonitor(rect, monitors) {
    let best = null;
    let area = -1;
    for (const monitor of monitors) {
        const overlap = overlapArea(rect, monitor);
        if (overlap > area) {
            best = monitor;
            area = overlap;
        }
    }
    return best;
}

/** 下拉菜单锚定按钮，在屏幕底部空间不足时向上展开 */
export function actionMenuPosition([x, y, , height], [menuWidth, menuHeight], monitor) {
    const gap = 4;
    const left = monitor.x + gap;
    const top = monitor.y + gap;
    const right = Math.max(left, monitor.x + monitor.width - menuWidth - gap);
    const bottom = Math.max(top, monitor.y + monitor.height - menuHeight - gap);
    const below = Math.ceil(y + height) + gap;
    const menuY = below <= bottom ? below : Math.floor(y) - menuHeight - gap;
    return [clamp(Math.floor(x), left, right), clamp(menuY, top, bottom)];
}

/** 优先贴下缘、上缘和两侧；录制时不允许工具条盖住采集区域 */
export function toolbarPosition([x, y, width, height], [tw, th], screen, {allowOverlap = true} = {}) {
    const gap = 8;
    if (!allowOverlap && (tw + 2 * gap > screen.width || th + 2 * gap > screen.height)) {
        return null;
    }
    const left = screen.x + gap;
    const top = screen.y + gap;
    const right = Math.max(left, screen.x + screen.width - tw - gap);
    const bottom = Math.max(top, screen.y + screen.height - th - gap);
    const alignX = clamp(x + width - tw, left, right);
    const alignY = clamp(y + height - th, top, bottom);
    const candidates = [[alignX, y + height + gap], [alignX, y - th - gap],
        [x + width + gap, alignY], [x - tw - gap, alignY]];
    return candidates.find(([tx, ty]) => tx >= left && tx <= right && ty >= top && ty <= bottom) ??
        (allowOverlap ? [alignX, bottom] : null);
}
