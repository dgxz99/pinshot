/**
 * 贴图裁剪、1:1 逻辑尺寸、外扩边框与纹理上限纯几何计算模块（零 GNOME Shell 依赖，可直接由 Node 单测）
 */

/**
 * 将逻辑选区矩形换算为冻结画布上的物理像素裁剪边界（就近取整并保证平移宽度一致、不越界）
 */
export function computeCropPixelRect([x, y, width, height], scale, textureWidth, textureHeight) {
    const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
    if (width <= 0 || height <= 0 || textureWidth <= 0 || textureHeight <= 0) {
        return null;
    }
    const maxLogicalX = textureWidth / s;
    const maxLogicalY = textureHeight / s;
    const x1 = Math.max(0, x);
    const y1 = Math.max(0, y);
    const x2 = Math.min(maxLogicalX, x + width);
    const y2 = Math.min(maxLogicalY, y + height);
    if (x2 <= x1 || y2 <= y1) {
        return null;
    }
    const targetW = Math.max(1, Math.round((x2 - x1) * s));
    const targetH = Math.max(1, Math.round((y2 - y1) * s));
    const left = Math.min(Math.max(0, Math.round(x1 * s)), textureWidth - 1);
    const top = Math.min(Math.max(0, Math.round(y1 * s)), textureHeight - 1);
    const right = Math.min(textureWidth, left + targetW);
    const bottom = Math.min(textureHeight, top + targetH);
    if (right <= left || bottom <= top) {
        return null;
    }
    return {left, top, width: right - left, height: bottom - top};
}

/**
 * 计算贴图 100% 原始逻辑内容尺寸（保留分数缩放浮点精度，极小图等比放大保形）
 */
export function computeBaseLogicalSize(pixelWidth, pixelHeight, sourceScale, minLongestEdge = 24) {
    const pxW = Math.max(1, Number(pixelWidth) || 1);
    const pxH = Math.max(1, Number(pixelHeight) || 1);
    const scale = Number.isFinite(sourceScale) && sourceScale > 0 ? sourceScale : 1.0;
    const rawW = pxW / scale;
    const rawH = pxH / scale;
    const longest = Math.max(rawW, rawH);
    if (longest < minLongestEdge) {
        const boost = minLongestEdge / longest;
        return [Math.max(1, rawW * boost), Math.max(1, rawH * boost)];
    }
    return [Math.max(1, rawW), Math.max(1, rawH)];
}

/**
 * 按当前显示缩放倍率计算贴图内部图像内容区尺寸（保持宽高比且限制最小最长边）
 */
export function computeScaledContentSize(baseWidth, baseHeight, scale, minLongestEdge = 16) {
    const bw = Math.max(1, Number(baseWidth) || 1);
    const bh = Math.max(1, Number(baseHeight) || 1);
    const s = Number.isFinite(scale) && scale > 0 ? scale : 1.0;
    let w = bw * s;
    let h = bh * s;
    const longest = Math.max(w, h);
    if (longest < minLongestEdge) {
        const boost = minLongestEdge / longest;
        w *= boost;
        h *= boost;
    }
    return [Math.max(1, w), Math.max(1, h)];
}

function normalizeInsets(insets) {
    return {
        left: Math.max(0, Number(insets?.left) || 0),
        right: Math.max(0, Number(insets?.right) || 0),
        top: Math.max(0, Number(insets?.top) || 0),
        bottom: Math.max(0, Number(insets?.bottom) || 0),
    };
}

/**
 * 由图像内容尺寸外扩边框/内边距，得出外层容器尺寸（保证内部图像不被压缩）
 */
export function computeOuterSize(contentWidth, contentHeight, insets) {
    const pad = normalizeInsets(insets);
    return [
        Math.max(1, contentWidth) + pad.left + pad.right,
        Math.max(1, contentHeight) + pad.top + pad.bottom,
    ];
}

/**
 * 由图像内容左上角目标坐标抵消左上边框，得出外层容器原位坐标
 */
export function computeInPlaceOuterPosition(contentX, contentY, insets) {
    const pad = normalizeInsets(insets);
    return [contentX - pad.left, contentY - pad.top];
}

/**
 * 从外层容器几何反推内部图像与 OCR 画布的实际舞台区域
 */
export function contentBoxFromActor(actorX, actorY, actorWidth, actorHeight, insets) {
    const pad = normalizeInsets(insets);
    return {
        x: actorX + pad.left,
        y: actorY + pad.top,
        width: Math.max(1, actorWidth - pad.left - pad.right),
        height: Math.max(1, actorHeight - pad.top - pad.bottom),
    };
}

/**
 * 结合显示器真实缩放倍率与配置上限计算贴图纹理边长上限（避免高分屏过早降采样）
 */
export function computeMaxTextureEdge(monitors, cfgMaxTextureEdgePx = 4096) {
    const cfgLimit = Math.max(512, Number(cfgMaxTextureEdgePx) || 4096);
    let maxMonitorEdge = 1920;
    if (Array.isArray(monitors)) {
        for (const monitor of monitors) {
            if (!monitor) {
                continue;
            }
            const scale = Number.isFinite(monitor.scale) && monitor.scale > 0 ? monitor.scale : 1;
            const physEdge = Math.max(Number(monitor.width) || 0, Number(monitor.height) || 0) * scale;
            if (physEdge > maxMonitorEdge) {
                maxMonitorEdge = physEdge;
            }
        }
    }
    return Math.round(Math.min(cfgLimit, maxMonitorEdge * 2));
}
