import assert from 'node:assert/strict';
import test from 'node:test';

import {
    hexToHsv,
    hexToRgb,
    hsvToHex,
    hsvToRgb,
    isLightColor,
    normalizeHexColor,
    recordRecentColor,
    rgbToHex,
    rgbToHsv,
    samplePixbufColor,
    samplePixbufGrid,
} from '../extensions/pinshot@dgxz99/annotationColor.js';

test('normalizeHexColor 兼容 3 位与 6 位十六进制并拒绝非法色值', () => {
    assert.equal(normalizeHexColor('#F0a'), '#ff00aa');
    assert.equal(normalizeHexColor('12ABef'), '#12abef');
    assert.equal(normalizeHexColor('  #00ff88  '), '#00ff88');
    assert.equal(normalizeHexColor('#12345'), null);
    assert.equal(normalizeHexColor('#zzzzzz'), null);
    assert.equal(normalizeHexColor(''), null);
    assert.equal(normalizeHexColor(null), null);
});

test('RGB 与 HSV 互转在原色、灰阶与任意色相下保持一致', () => {
    const samples = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff', '#ffffff', '#000000', '#3584e4', '#ff7a45'];
    for (const hex of samples) {
        const rgb = hexToRgb(hex);
        const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
        const back = hsvToRgb(hsv.h, hsv.s, hsv.v);
        assert.ok(Math.abs(back.r - rgb.r) <= 1, `${hex} R 误差过大`);
        assert.ok(Math.abs(back.g - rgb.g) <= 1, `${hex} G 误差过大`);
        assert.ok(Math.abs(back.b - rgb.b) <= 1, `${hex} B 误差过大`);
        assert.equal(rgbToHex(back.r, back.g, back.b).length, 7);
    }
    const pureRed = hexToHsv('#ff0000');
    assert.equal(Math.round(pureRed.h), 0);
    assert.equal(pureRed.s, 1);
    assert.equal(pureRed.v, 1);
    assert.equal(hsvToHex(120, 1, 1), '#00ff00');
    assert.equal(hsvToHex(240, 1, 1), '#0000ff');
});

test('isLightColor 准确区分浅色与深色背景，recordRecentColor 去重且跳过预设色', () => {
    assert.equal(isLightColor('#ffffff'), true);
    assert.equal(isLightColor('#ffcc00'), true);
    assert.equal(isLightColor('#1c1c1e'), false);
    assert.equal(isLightColor('#3584e4'), false);
    assert.equal(isLightColor('#ff3b30'), false);

    const presets = ['#ff3b30', '#3584e4'];
    let recent = [];
    recent = recordRecentColor(recent, '#ff3b30', presets, 3);
    assert.deepEqual(recent, []);
    recent = recordRecentColor(recent, '#12ab34', presets, 3);
    recent = recordRecentColor(recent, '#abcdef', presets, 3);
    recent = recordRecentColor(recent, '#12ab34', presets, 3);
    assert.deepEqual(recent, ['#12ab34', '#abcdef']);
    recent = recordRecentColor(recent, '#224466', presets, 3);
    recent = recordRecentColor(recent, '#884422', presets, 3);
    assert.deepEqual(recent, ['#884422', '#224466', '#12ab34']);
});

test('samplePixbufColor 与 samplePixbufGrid 精准采样像素并安全处理越界', () => {
    // 2x2 RGBA 缓冲：(0,0)=红, (1,0)=绿, (0,1)=蓝, (1,1)=白
    const pixels = new Uint8Array([
        255, 0, 0, 255, 0, 255, 0, 255,
        0, 0, 255, 255, 255, 255, 255, 255,
    ]);
    assert.deepEqual(samplePixbufColor(pixels, 2, 2, 8, 4, 0, 0), {r: 255, g: 0, b: 0, hex: '#ff0000'});
    assert.deepEqual(samplePixbufColor(pixels, 2, 2, 8, 4, 1, 0), {r: 0, g: 255, b: 0, hex: '#00ff00'});
    assert.deepEqual(samplePixbufColor(pixels, 2, 2, 8, 4, 0, 1), {r: 0, g: 0, b: 255, hex: '#0000ff'});
    assert.equal(samplePixbufColor(pixels, 2, 2, 8, 4, -1, 0), null);
    assert.equal(samplePixbufColor(pixels, 2, 2, 8, 4, 2, 0), null);

    const grid = samplePixbufGrid(pixels, 2, 2, 8, 4, 0, 0, 1);
    assert.equal(grid.size, 3);
    assert.equal(grid.rows[0][0], null);
    assert.deepEqual(grid.rows[1][1], [255, 0, 0]);
    assert.deepEqual(grid.rows[1][2], [0, 255, 0]);
    assert.deepEqual(grid.rows[2][1], [0, 0, 255]);
    assert.deepEqual(grid.rows[2][2], [255, 255, 255]);
});
