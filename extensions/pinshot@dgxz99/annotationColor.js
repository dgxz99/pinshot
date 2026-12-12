/** 纯 JS 颜色转换、十六进制校验与亮度对比度工具（零 GNOME 依赖，支持 Node 单测与 GJS 复用） */

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

/** 归一化 #RGB / #RRGGBB 为标准小写 #rrggbb；无效输入返回 null */
export function normalizeHexColor(input) {
    if (typeof input !== 'string') {
        return null;
    }
    const clean = input.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(clean)) {
        const [r, g, b] = clean.toLowerCase();
        return `#${r}${r}${g}${g}${b}${b}`;
    }
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
        return `#${clean.toLowerCase()}`;
    }
    return null;
}

export function hexToRgb(hex) {
    const normalized = normalizeHexColor(hex) ?? '#ff3b30';
    return {
        r: parseInt(normalized.slice(1, 3), 16),
        g: parseInt(normalized.slice(3, 5), 16),
        b: parseInt(normalized.slice(5, 7), 16),
    };
}

export function rgbToHex(r, g, b) {
    const toByte = value => clamp(Math.round(Number(value) || 0), 0, 255).toString(16).padStart(2, '0');
    return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

/** HSV（h: 0..360, s: 0..1, v: 0..1）转 RGB（0..255） */
export function hsvToRgb(h, s, v) {
    const hue = ((Number(h) || 0) % 360 + 360) % 360;
    const sat = clamp(Number(s) || 0, 0, 1);
    const val = clamp(Number(v) || 0, 0, 1);
    const c = val * sat;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = val - c;
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (hue < 60) {
        [r1, g1, b1] = [c, x, 0];
    } else if (hue < 120) {
        [r1, g1, b1] = [x, c, 0];
    } else if (hue < 180) {
        [r1, g1, b1] = [0, c, x];
    } else if (hue < 240) {
        [r1, g1, b1] = [0, x, c];
    } else if (hue < 300) {
        [r1, g1, b1] = [x, 0, c];
    } else {
        [r1, g1, b1] = [c, 0, x];
    }
    return {
        r: Math.round((r1 + m) * 255),
        g: Math.round((g1 + m) * 255),
        b: Math.round((b1 + m) * 255),
    };
}

/** RGB（0..255）转 HSV（h: 0..360, s: 0..1, v: 0..1） */
export function rgbToHsv(r, g, b) {
    const rf = clamp(Number(r) || 0, 0, 255) / 255;
    const gf = clamp(Number(g) || 0, 0, 255) / 255;
    const bf = clamp(Number(b) || 0, 0, 255) / 255;
    const max = Math.max(rf, gf, bf);
    const min = Math.min(rf, gf, bf);
    const delta = max - min;

    let h = 0;
    if (delta > 1e-6) {
        if (max === rf) {
            h = 60 * (((gf - bf) / delta) % 6);
        } else if (max === gf) {
            h = 60 * ((bf - rf) / delta + 2);
        } else {
            h = 60 * ((rf - gf) / delta + 4);
        }
        if (h < 0) {
            h += 360;
        }
    }
    const s = max <= 1e-6 ? 0 : delta / max;
    return {h, s, v: max};
}

export function hexToHsv(hex) {
    const {r, g, b} = hexToRgb(hex);
    return rgbToHsv(r, g, b);
}

export function hsvToHex(h, s, v) {
    const {r, g, b} = hsvToRgb(h, s, v);
    return rgbToHex(r, g, b);
}

/** 感知亮度判断，用于实心序号圆底自动选择黑字或白字保证可读性 */
export function isLightColor(hex) {
    const {r, g, b} = hexToRgb(hex);
    return (0.299 * r + 0.587 * g + 0.114 * b) >= 178;
}

/** 记录最近使用过的非预设自定义色，去重并限制上限 */
export function recordRecentColor(list, hex, presets = [], maxCount = 5) {
    const normalized = normalizeHexColor(hex);
    const existing = Array.isArray(list)
        ? list.map(normalizeHexColor).filter(Boolean)
        : [];
    const presetSet = new Set(presets.map(normalizeHexColor).filter(Boolean));
    if (!normalized || presetSet.has(normalized)) {
        return existing.slice(0, maxCount);
    }
    const next = [normalized];
    for (const item of existing) {
        if (item !== normalized && !presetSet.has(item)) {
            next.push(item);
        }
        if (next.length >= maxCount) {
            break;
        }
    }
    return next;
}

/** 从 GdkPixbuf 原始字节缓冲区按整数像素坐标读取单点 RGB 与 #rrggbb */
export function samplePixbufColor(pixels, width, height, rowstride, channels, px, py) {
    if (!pixels || width <= 0 || height <= 0 || channels < 3) {
        return null;
    }
    const ix = Math.floor(px);
    const iy = Math.floor(py);
    if (ix < 0 || iy < 0 || ix >= width || iy >= height) {
        return null;
    }
    const offset = iy * rowstride + ix * channels;
    if (offset < 0 || offset + 2 >= pixels.length) {
        return null;
    }
    const r = pixels[offset];
    const g = pixels[offset + 1];
    const b = pixels[offset + 2];
    return {r, g, b, hex: rgbToHex(r, g, b)};
}

/** 以 (cx, cy) 为中心采样 (2*radius+1)×(2*radius+1) 像素网格，供吸管放大镜渲染 */
export function samplePixbufGrid(pixels, width, height, rowstride, channels, cx, cy, radius = 5) {
    const size = radius * 2 + 1;
    const rows = [];
    const baseX = Math.floor(cx);
    const baseY = Math.floor(cy);
    for (let dy = -radius; dy <= radius; dy += 1) {
        const row = [];
        for (let dx = -radius; dx <= radius; dx += 1) {
            const sample = samplePixbufColor(pixels, width, height, rowstride, channels, baseX + dx, baseY + dy);
            row.push(sample ? [sample.r, sample.g, sample.b] : null);
        }
        rows.push(row);
    }
    return {size, rows};
}
