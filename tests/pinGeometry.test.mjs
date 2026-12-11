import assert from 'node:assert/strict';
import test from 'node:test';

import {
    computeBaseLogicalSize,
    computeCropPixelRect,
    computeInPlaceOuterPosition,
    computeMaxTextureEdge,
    computeOuterSize,
    computeScaledContentSize,
    contentBoxFromActor,
} from '../extensions/pinshot@dgxz99/pinGeometry.js';

test('computeCropPixelRect aligns fractional 1.25x selections without +1px outward bias and clamps bounds', () => {
    // 1.25x 下非 4 倍数起点：宽度 400 逻辑像素必须严格产出 500 物理像素，不因 floor/ceil 变 501
    assert.deepEqual(
        computeCropPixelRect([101, 201, 400, 300], 1.25, 2560, 1440),
        {left: 126, top: 251, width: 500, height: 375}
    );

    // 任意平移选区时输出像素宽度保持平移不变
    assert.deepEqual(
        computeCropPixelRect([101, 50, 881, 82], 1.25, 2560, 1440),
        {left: 126, top: 63, width: 1101, height: 103}
    );
    assert.equal(
        computeCropPixelRect([103, 50, 881, 82], 1.25, 2560, 1440).width,
        1101
    );

    // 紧贴右下边缘的 1×1 选区仍安全产出有效 1×1，越界返回 null
    assert.deepEqual(
        computeCropPixelRect([1535, 863, 1, 1], 1.25, 1920, 1080),
        {left: 1919, top: 1079, width: 1, height: 1}
    );
    assert.equal(computeCropPixelRect([1600, 0, 100, 100], 1.25, 1920, 1080), null);
});

test('computeBaseLogicalSize preserves exact fractional 1:1 size and tiny image aspect ratio', () => {
    // 1101x103 @ 1.25x 保留精确浮点逻辑尺寸，避免 Math.round 造成 0.5px 误差
    const [w, h] = computeBaseLogicalSize(1101, 103, 1.25);
    assert.ok(Math.abs(w - 880.8) < 1e-6);
    assert.ok(Math.abs(h - 82.4) < 1e-6);

    // 窄条截图（高度 < 24 但宽 >= 24）不拉伸高度
    assert.deepEqual(computeBaseLogicalSize(400, 16, 1.0), [400, 16]);

    // 极小图片（16x8）等比放大至最长边 24，保持 2:1 宽高比
    assert.deepEqual(computeBaseLogicalSize(16, 8, 1.0), [24, 12]);

    // 缩放时保持比例且最长边不小于 16
    assert.deepEqual(computeScaledContentSize(80, 40, 0.1), [16, 8]);
    const [sw, sh] = computeScaledContentSize(880.8, 82.4, 1.0);
    assert.ok(Math.abs(sw - 880.8) < 1e-6);
    assert.ok(Math.abs(sh - 82.4) < 1e-6);
});

test('outer border expansion keeps image content 1:1, in-place aligned, and OCR box offset-free', () => {
    const insets = {left: 1, right: 1, top: 1, bottom: 1};
    const [outerW, outerH] = computeOuterSize(880.8, 82.4, insets);
    assert.ok(Math.abs(outerW - 882.8) < 1e-6);
    assert.ok(Math.abs(outerH - 84.4) < 1e-6);

    const [outerX, outerY] = computeInPlaceOuterPosition(100, 200, insets);
    assert.deepEqual([outerX, outerY], [99, 199]);

    const content = contentBoxFromActor(outerX, outerY, outerW, outerH, insets);
    assert.ok(Math.abs(content.x - 100) < 1e-6);
    assert.ok(Math.abs(content.y - 200) < 1e-6);
    assert.ok(Math.abs(content.width - 880.8) < 1e-6);
    assert.ok(Math.abs(content.height - 82.4) < 1e-6);
});

test('computeMaxTextureEdge scales monitor logical dimensions by real scale and respects config cap', () => {
    // 4K 200% (逻辑 1920x1080, scale 2.0 -> 物理 3840)：默认 4096 上限不应被误卡在 3840
    assert.equal(
        computeMaxTextureEdge([{width: 1920, height: 1080, scale: 2.0}], 4096),
        4096
    );

    // 4K 200% 且用户调高配置上限至 6144：物理 2 倍为 7680，应允许 6144
    assert.equal(
        computeMaxTextureEdge([{width: 1920, height: 1080, scale: 2.0}], 6144),
        6144
    );

    // 2K 125% (逻辑 2048x1152, scale 1.25 -> 物理 2560，2 倍 5120)：受默认 4096 约束
    assert.equal(
        computeMaxTextureEdge([{width: 2048, height: 1152, scale: 1.25}], 4096),
        4096
    );

    // 1080p 125% (逻辑 1536x864, scale 1.25 -> 物理 1920，2 倍 3840)
    assert.equal(
        computeMaxTextureEdge([{width: 1536, height: 864, scale: 1.25}], 4096),
        3840
    );
});
