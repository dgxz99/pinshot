import assert from 'node:assert/strict';
import test from 'node:test';

import {
    colorPopoverPosition,
    computeInitialViewport,
    eyedropperLoupePosition,
    imageToScreen,
    panViewport,
    screenToImage,
    secondaryBarPosition,
    zoomViewportAround,
} from '../extensions/pinshot@dgxz99/annotationViewport.js';

test('普通贴图原位保持坐标与缩放，迷你态与超屏长图自动适屏居中', () => {
    const workArea = {x: 0, y: 32, width: 1920, height: 1048};

    // 正常尺寸贴图：保持原位和原缩放
    const inPlace = computeInitialViewport({
        mode: 'pin',
        logicalWidth: 400,
        logicalHeight: 300,
        workArea,
        anchor: {x: 200, y: 180, width: 400, height: 300, scale: 1.0, mini: false},
    });
    assert.deepEqual(
        [inPlace.x, inPlace.y, inPlace.width, inPlace.height, inPlace.zoom],
        [200, 180, 400, 300, 1.0]
    );

    // 迷你态贴图：展开到 100% 原始尺寸并留在工作区内
    const fromMini = computeInitialViewport({
        mode: 'pin',
        logicalWidth: 500,
        logicalHeight: 320,
        workArea,
        anchor: {x: 100, y: 100, width: 64, height: 64, scale: 1.0, mini: true},
    });
    assert.equal(fromMini.width, 500);
    assert.equal(fromMini.height, 320);
    assert.ok(fromMini.x >= workArea.x && fromMini.y >= workArea.y);

    // 超长滚动截图：适屏居中（留出工具条边距）
    const longshot = computeInitialViewport({
        mode: 'longshot',
        logicalWidth: 600,
        logicalHeight: 4000,
        workArea,
    });
    assert.ok(longshot.height <= workArea.height - 120);
    assert.ok(longshot.zoom < 1.0);
    assert.ok(Math.abs((longshot.x + longshot.width / 2) - (workArea.x + workArea.width / 2)) <= 2);
});

test('围绕指针缩放、拖拽平移与屏幕/图像坐标双向映射保持精确一致', () => {
    const workArea = {x: 0, y: 0, width: 1200, height: 800};
    const vp = computeInitialViewport({
        mode: 'longshot',
        logicalWidth: 800,
        logicalHeight: 2400,
        workArea,
    });

    const pointer = [600, 300];
    const imgBefore = screenToImage(pointer, vp);
    const zoomed = zoomViewportAround(vp, vp.zoom * 1.5, pointer, workArea);
    const imgAfter = screenToImage(pointer, zoomed);
    assert.ok(Math.abs(imgBefore[0] - imgAfter[0]) < 1e-3);
    assert.ok(Math.abs(imgBefore[1] - imgAfter[1]) < 1e-3);

    const screenBack = imageToScreen(imgAfter, zoomed);
    assert.ok(Math.abs(screenBack[0] - pointer[0]) < 1e-3);
    assert.ok(Math.abs(screenBack[1] - pointer[1]) < 1e-3);

    const panned = panViewport(zoomed, [50, -120], workArea);
    assert.notEqual(panned.y, zoomed.y);
});

test('二级属性条紧贴主工具条外侧且不越出当前显示器边界', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    // 选区在屏幕中部，主工具条在选区下方 → 二级属性条优先在主工具条下方
    const below = secondaryBarPosition([500, 300, 400, 200], [500, 508, 520, 36], [360, 34], monitor);
    assert.equal(below[1], 508 + 36 + 6);

    // 主工具条紧贴屏幕底边 → 二级属性条自动翻到主工具条上方且不越界
    const flipped = secondaryBarPosition([500, 800, 400, 220], [500, 1036, 520, 36], [360, 34], monitor);
    assert.ok(flipped[1] + 34 <= monitor.y + monitor.height);
    assert.ok(flipped[1] < 1036);
});

test('单轴超屏长图非中心点缩放不跳回居中且横纵轴均可平移，超工作区非迷你贴图自动适屏居中', () => {
    const workArea = {x: 0, y: 32, width: 1920, height: 1048};

    // 单轴超屏长图 (600x4000) 放大至 1.0x（width < workArea.width, height > workArea.height）
    const init = computeInitialViewport({
        mode: 'longshot',
        logicalWidth: 600,
        logicalHeight: 4000,
        workArea,
    });
    const offCenter = [820, 400];
    const imgBefore = screenToImage(offCenter, init);
    const zoomed = zoomViewportAround(init, 1.0, offCenter, workArea);
    const imgAfter = screenToImage(offCenter, zoomed);
    assert.ok(Math.abs(imgBefore[0] - imgAfter[0]) < 1e-3);
    assert.ok(Math.abs(imgBefore[1] - imgAfter[1]) < 1e-3);

    // 放大后的单轴超屏长图沿短轴 X 仍可自由拖拽平移，不再被死锁居中
    const panned = panViewport(zoomed, [120, -200], workArea);
    assert.notEqual(panned.x, zoomed.x);
    assert.notEqual(panned.y, zoomed.y);

    // 超工作区的非迷你态贴图：自动适屏居中
    const oversizePin = computeInitialViewport({
        mode: 'pin',
        logicalWidth: 2600,
        logicalHeight: 1600,
        workArea,
        anchor: {x: 10, y: 40, width: 2600, height: 1600, scale: 1.0, mini: false},
    });
    assert.ok(oversizePin.zoom < 1.0);
    assert.ok(oversizePin.width <= workArea.width);
    assert.ok(oversizePin.height <= workArea.height);
});

test('自定义颜色弹层优先右对齐紧贴二级属性条下方展开并在底边越界时翻至上方', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    const below = colorPopoverPosition([600, 520, 320, 32], [210, 180], monitor);
    assert.deepEqual(below, [600 + 320 - 210, 520 + 32 + 6]);

    const above = colorPopoverPosition([600, 960, 320, 32], [210, 180], monitor);
    assert.equal(above[1], 960 - 180 - 6);
    assert.ok(above[1] >= 6);
});

test('长截图带原始录制区域锚点时优先原位贴合不强行居中，吸管放大镜靠边缘自动翻转', () => {
    const workArea = {x: 0, y: 32, width: 1920, height: 1048};
    // 左侧区域录制的长截图（x=120, w=500），高 2000px 需适屏缩小，水平仍锚定在原录制列而非跳到屏幕中心 (x~845)
    const anchored = computeInitialViewport({
        mode: 'longshot',
        logicalWidth: 500,
        logicalHeight: 2000,
        workArea,
        anchor: {x: 120, y: 140, width: 500, height: 600},
    });
    assert.ok(anchored.zoom < 1.0);
    assert.ok(anchored.x >= 120 && anchored.x < 420, `期望锚定左侧原录制列，实际 x=${anchored.x}`);
    assert.ok(anchored.y >= workArea.y + 16);

    // 较短长截图完全放得下：严格保持原位 (120, 140)
    const exact = computeInitialViewport({
        mode: 'longshot',
        logicalWidth: 500,
        logicalHeight: 650,
        workArea,
        anchor: {x: 120, y: 140, width: 500, height: 600},
    });
    assert.equal(exact.zoom, 1.0);
    assert.equal(exact.x, 120);
    assert.equal(exact.y, 140);

    // 吸管放大镜靠右下角时自动翻转至光标左上侧
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    assert.deepEqual(eyedropperLoupePosition([400, 300], [112, 138], monitor), [418, 318]);
    const flipped = eyedropperLoupePosition([1890, 1050], [112, 138], monitor);
    assert.ok(flipped[0] + 112 <= monitor.width - 8);
    assert.ok(flipped[1] + 138 <= monitor.height - 8);
    assert.ok(flipped[0] < 1890 && flipped[1] < 1050);
});
