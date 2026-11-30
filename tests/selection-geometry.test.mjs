import assert from 'node:assert/strict';
import test from 'node:test';

import {actionMenuPosition, clipRectToBounds, dedupeSnapTargets, handleAt, handlesFor,
    initialRegionOnMonitor, isClickGesture, moveRegion, panelRectsFromWorkArea, regionBetween, resizeRegion,
    sizeBadgePosition, snapStackAt, snapTargetAt, toolbarMonitor, toolbarPosition} from '../extensions/pinshot@dgxz99/selectionGeometry.js';

const bounds = {left: 10, top: 20, right: 300, bottom: 200};
const region = [50, 60, 100, 80];

test('creates the same selection for reverse drag', () => {
    assert.deepEqual(regionBetween([150, 60], [50, 140]), region);
});

test('hit tests eight handles in logical pixels and leaves interior free', () => {
    const handles = handlesFor(region);
    assert.equal(handles.length, 8);
    for (const handle of handles) {
        assert.deepEqual(handleAt(region, handle.slice(2), 7), handle);
    }
    assert.equal(handleAt(region, [100, 100], 7), null);
    assert.deepEqual(handleAt([10, 10, 8, 8], [17, 17], 7), [1, 1, 18, 18]);
});

test('moves without changing size, even when dragging past the boundary', () => {
    assert.deepEqual(moveRegion(region, [-200, 400], bounds), [10, 120, 100, 80]);
});

test('resize retains the opposite edge, clamps the minimum, and never crosses the bounds', () => {
    assert.deepEqual(resizeRegion(region, [1, 1], [500, 500], bounds, 32), [50, 60, 250, 140]);
    assert.deepEqual(resizeRegion(region, [-1, -1], [150, 150], bounds, 32), [118, 108, 32, 32]);
    assert.deepEqual(resizeRegion(region, [-1, 0], [500, -500], bounds, 32), [118, 60, 32, 80]);
});

const first = {x: 0, y: 0, width: 1024, height: 768};
const second = {x: 1024, y: 200, width: 1280, height: 800};

test('reuses absolute selection only if the entire region fits the shared recording bounds', () => {
    const area = {x: -1024, y: 200, width: 1024, height: 768};
    const workArea = {left: 4, top: 42, right: 1020, bottom: 700};
    assert.deepEqual(initialRegionOnMonitor([-924, 311, 400, 252], area, workArea, 32), [100, 111, 400, 252]);
    assert.equal(initialRegionOnMonitor([300, 311, 400, 252], area, workArea, 32), null);
    assert.equal(initialRegionOnMonitor([-40, 311, 400, 252], area, workArea, 32), null);
    assert.equal(initialRegionOnMonitor([-924, 800, 400, 252], area, workArea, 32), null);
    assert.equal(initialRegionOnMonitor([-924, 311, 16, 252], area, workArea, 32), null);
    assert.equal(initialRegionOnMonitor(null, area, workArea, 32), null);
});

test('toolbar stays on the monitor with more of the selection', () => {
    assert.equal(toolbarMonitor([980, 250, 130, 150], [first, second]), second);
    assert.equal(toolbarMonitor([910, 350, 130, 150], [first, second]), first);
});

test('direction menu stays next to its button and flips above near a monitor boundary', () => {
    const screen = {x: 1024, y: 200, width: 1280, height: 800};
    assert.deepEqual(actionMenuPosition([1120, 320, 26, 26], [136, 72], screen), [1120, 350]);
    assert.deepEqual(actionMenuPosition([2250, 955, 26, 26], [136, 72], screen), [2164, 879]);
});

test('recording toolbar stays entirely outside the captured region or reports no room', () => {
    const options = {allowOverlap: false};
    assert.deepEqual(toolbarPosition([100, 80, 500, 300], [270, 34], first, options), [330, 388]);
    assert.deepEqual(toolbarPosition([200, 700, 600, 68], [270, 34], first, options), [530, 658]);
    assert.deepEqual(toolbarPosition([0, 0, 500, 768], [270, 34], first, options), [508, 726]);
    assert.equal(toolbarPosition([0, 0, 1024, 768], [270, 34], first, options), null);
    assert.equal(toolbarPosition([300, 300, 500, 100], [1020, 34], first, options), null);
});

test('toolbar switches sides for edge selections and falls within a full display', () => {
    assert.deepEqual(toolbarPosition([50, 60, 300, 80], [170, 40], first), [180, 148]);
    assert.deepEqual(toolbarPosition([900, 720, 124, 48], [170, 40], first), [846, 672]);
    assert.deepEqual(toolbarPosition([1024, 200, 250, 800], [170, 40], second), [1282, 952]);
    assert.deepEqual(toolbarPosition([0, 0, 1024, 768], [170, 40], first), [846, 720]);
});

test('clips window snap targets to stage bounds and discards tiny or off-screen rects', () => {
    const stage = {left: 0, top: 0, right: 1920, bottom: 1080};
    assert.deepEqual(clipRectToBounds([-40, 20, 600, 400], stage), [0, 20, 560, 400]);
    assert.deepEqual(clipRectToBounds([1500, 800, 600, 400], stage), [1500, 800, 420, 280]);
    assert.equal(clipRectToBounds([-500, 0, 400, 300], stage), null);
    assert.equal(clipRectToBounds([100, 100, 6, 300], stage), null);
});

test('snap targets follow front-to-back stacking order, deduplicate, and fall back to monitor', () => {
    const topWindow = [200, 150, 600, 400];
    const bottomWindow = [100, 100, 900, 600];
    const monitor = [0, 0, 1920, 1080];
    const targets = dedupeSnapTargets([topWindow, topWindow, bottomWindow, monitor, monitor]);
    assert.equal(targets.length, 3);

    assert.deepEqual(snapTargetAt([300, 250], targets), topWindow);
    assert.deepEqual(snapTargetAt([120, 120], targets), bottomWindow);
    assert.deepEqual(snapTargetAt([1800, 900], targets), monitor);
    assert.equal(snapTargetAt([2000, 2000], targets), null);
});

test('click gesture tolerates small jitter and separates from drags', () => {
    assert.equal(isClickGesture([100, 100], [103, 97]), true);
    assert.equal(isClickGesture([100, 100], [105, 100]), false);
    assert.equal(isClickGesture([100, 100], [100, 106]), false);
});

test('size badge sits above top-left when room permits and flips inside near top edge', () => {
    const monitorBounds = {left: 1024, top: 200, right: 2304, bottom: 1000};
    assert.deepEqual(sizeBadgePosition([1200, 350, 400, 300], [84, 22], monitorBounds), [1200, 322]);
    assert.deepEqual(sizeBadgePosition([1024, 200, 1280, 800], [84, 22], monitorBounds), [1030, 206]);
});

test('snapStackAt orders finest subregion to monitor and blocks lower-window subregions', () => {
    const topWindow = [200, 100, 1000, 700];
    const bottomWindow = [0, 0, 1600, 900];
    const monitor = [0, 0, 1920, 1080];
    const subRegionsByWindow = [
        [
            [200, 160, 1000, 640], // parent content pane
            [440, 260, 520, 180],  // inner code card
            [201, 101, 999, 699],  // near-duplicate of topWindow -> should drop in favor of exact topWindow
        ],
        [
            [300, 200, 400, 300],  // belongs to occluded bottomWindow -> must NOT appear when hovering topWindow
        ],
    ];

    // 悬停在顶层窗口内的代码块上：卡片 → 父面板 → 顶层窗口 → 显示器
    assert.deepEqual(
        snapStackAt([500, 320], [topWindow, bottomWindow], [monitor], subRegionsByWindow),
        [
            [440, 260, 520, 180],
            [200, 160, 1000, 640],
            topWindow,
            monitor,
        ]
    );

    // 悬停在顶层窗口标题栏（无卡片但有窗口）：顶层窗口 → 显示器
    assert.deepEqual(
        snapStackAt([250, 120], [topWindow, bottomWindow], [monitor], subRegionsByWindow),
        [topWindow, monitor]
    );

    // 悬停在底层窗口未被遮挡区域：底层窗口 → 显示器
    assert.deepEqual(
        snapStackAt([50, 50], [topWindow, bottomWindow], [monitor], subRegionsByWindow),
        [bottomWindow, monitor]
    );

    // 悬停在空白桌面：仅显示器
    assert.deepEqual(
        snapStackAt([1800, 950], [topWindow, bottomWindow], [monitor], subRegionsByWindow),
        [monitor]
    );
});

test('panelRectsFromWorkArea extracts top bar and dock strips for standalone hover capture', () => {
    const monitor = {x: 0, y: 0, width: 2048, height: 1152};
    const workArea = {x: 0, y: 40, width: 2048, height: 1112};
    const panels = panelRectsFromWorkArea(monitor, workArea);
    assert.deepEqual(panels, [[0, 0, 2048, 40]]);

    // 悬停顶部导航栏时先命中 2048×40 导航栏，滚轮/Tab 可切到 2048×1152 全屏
    const appWindow = [0, 40, 2048, 1112];
    assert.deepEqual(
        snapStackAt([800, 18], [appWindow, ...panels], [[0, 0, 2048, 1152]], [[]]),
        [[0, 0, 2048, 40], [0, 0, 2048, 1152]]
    );

    // 同时存在顶栏 + 左侧 Dock 时均能分别提取
    assert.deepEqual(
        panelRectsFromWorkArea(
            {x: 0, y: 0, width: 1920, height: 1080},
            {x: 56, y: 32, width: 1864, height: 1048}
        ),
        [[0, 0, 1920, 32], [0, 32, 56, 1048]]
    );
});
