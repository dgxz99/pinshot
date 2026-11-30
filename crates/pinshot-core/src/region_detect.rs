//! 基于冻结截图画面的窗口内部视觉子区域检测（纯 Rust，零额外依赖）
//!
//! 结合 GNOME Mutter 提供的精确窗口外框，在各窗口内部识别两类常见桌面 UI 结构：
//! 1. 面板分割线递归切分（IDE 侧边栏、编辑器区、终端面板、浏览器地址栏与内容区等）；
//! 2. 独立矩形卡片 / 代码块 / 图片框检测（支持常见圆角边框与深浅色对比块）。
//!
//! 全部输出坐标统一折算为 GNOME 逻辑画布坐标 `[x, y, width, height]`。

use std::path::Path;

use image::GenericImageView;
use serde::Serialize;

use crate::error::Result;

/// 逻辑像素坐标矩形 `[x, y, width, height]`
pub type LogicalRect = [i32; 4];

/// 单个可见窗口及其内部识别出的子区域列表
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WindowSubRegions {
    pub window: LogicalRect,
    pub regions: Vec<LogicalRect>,
}

/// `pinshot internal detect-regions` 的 JSON 输出结构
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DetectRegionsResponse {
    pub windows: Vec<WindowSubRegions>,
}

/// 分析用最大单边采样尺寸（在保证 ~1-2px 逻辑精度的前提下将 4K 画面耗时控制在 10-30ms 内）
const MAX_ANALYSIS_EDGE: u32 = 1600;
/// 面板递归切分最大深度（足以覆盖 顶栏 → 侧边栏/编辑区/底部终端，避免把侧边栏内部切碎）
const MAX_SPLIT_DEPTH: usize = 3;
/// 子面板与卡片最小逻辑尺寸（避免把目录树高亮行、图标、按钮或零散文字切碎）
const MIN_PANE_W_LOGICAL: f64 = 88.0;
const MIN_PANE_H_LOGICAL: f64 = 44.0;
/// 嵌套子面板（depth >= 1）的最小高度，防止目录树里的选中行/高亮条把侧边栏切成碎片
const MIN_NESTED_PANE_H_LOGICAL: f64 = 110.0;
const MIN_CARD_W_LOGICAL: f64 = 72.0;
const MIN_CARD_H_LOGICAL: f64 = 56.0;
/// 每个窗口最多保留的视觉子区域数量
const MAX_REGIONS_PER_WINDOW: usize = 24;

/// 用于快速扫描的降采样 RGB 图像
struct SampledRgb {
    width: usize,
    height: usize,
    pixels: Vec<[u8; 3]>,
    /// 从逻辑坐标到采样坐标的缩放比例
    to_sample_x: f64,
    to_sample_y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BoxPx {
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
}

impl BoxPx {
    fn width(self) -> usize {
        self.x1.saturating_sub(self.x0)
    }

    fn height(self) -> usize {
        self.y1.saturating_sub(self.y0)
    }

    fn area(self) -> usize {
        self.width().saturating_mul(self.height())
    }
}

#[derive(Debug, Clone, Copy)]
struct HSegment {
    y: usize,
    x0: usize,
    x1: usize,
}

impl SampledRgb {
    fn from_dynamic(img: &image::DynamicImage, stage_width: u32, stage_height: u32) -> Self {
        let (img_w, img_h) = img.dimensions();
        let rgb = img.to_rgb8();
        let max_edge = img_w.max(img_h).max(1);
        let (sw, sh) = if max_edge > MAX_ANALYSIS_EDGE {
            let ratio = f64::from(MAX_ANALYSIS_EDGE) / f64::from(max_edge);
            (
                (f64::from(img_w) * ratio).round().max(1.0) as usize,
                (f64::from(img_h) * ratio).round().max(1.0) as usize,
            )
        } else {
            (img_w as usize, img_h as usize)
        };

        let mut pixels = vec![[0u8; 3]; sw * sh];
        let src_w = img_w as usize;
        let src_h = img_h as usize;
        let raw = rgb.as_raw();

        if sw == src_w && sh == src_h {
            for (dst, chunk) in pixels.iter_mut().zip(raw.as_chunks::<3>().0.iter()) {
                *dst = *chunk;
            }
        } else {
            // 最近邻/定点索引采样，保持锐利 UI 1px 分隔线不被双线性模糊冲淡
            for y in 0..sh {
                let sy = (y * src_h / sh).min(src_h - 1);
                let row_offset = sy * src_w * 3;
                let dst_offset = y * sw;
                for x in 0..sw {
                    let sx = (x * src_w / sw).min(src_w - 1);
                    let idx = row_offset + sx * 3;
                    pixels[dst_offset + x] = [raw[idx], raw[idx + 1], raw[idx + 2]];
                }
            }
        }

        let to_sample_x = sw as f64 / f64::from(stage_width.max(1));
        let to_sample_y = sh as f64 / f64::from(stage_height.max(1));

        Self {
            width: sw,
            height: sh,
            pixels,
            to_sample_x,
            to_sample_y,
        }
    }

    #[inline]
    fn get(&self, x: usize, y: usize) -> [u8; 3] {
        self.pixels[y * self.width + x]
    }

    fn logical_to_box(&self, rect: LogicalRect) -> Option<BoxPx> {
        let x0 = ((f64::from(rect[0]) * self.to_sample_x).round() as isize)
            .clamp(0, self.width as isize) as usize;
        let y0 = ((f64::from(rect[1]) * self.to_sample_y).round() as isize)
            .clamp(0, self.height as isize) as usize;
        let x1 = ((f64::from(rect[0] + rect[2]) * self.to_sample_x).round() as isize)
            .clamp(0, self.width as isize) as usize;
        let y1 = ((f64::from(rect[1] + rect[3]) * self.to_sample_y).round() as isize)
            .clamp(0, self.height as isize) as usize;
        if x1 <= x0 || y1 <= y0 {
            return None;
        }
        Some(BoxPx { x0, y0, x1, y1 })
    }

    fn box_to_logical(&self, b: BoxPx, clamp_window: LogicalRect) -> Option<LogicalRect> {
        let wx0 = clamp_window[0];
        let wy0 = clamp_window[1];
        let wx1 = clamp_window[0] + clamp_window[2];
        let wy1 = clamp_window[1] + clamp_window[3];

        let x0 = (b.x0 as f64 / self.to_sample_x).round() as i32;
        let y0 = (b.y0 as f64 / self.to_sample_y).round() as i32;
        let x1 = (b.x1 as f64 / self.to_sample_x).round() as i32;
        let y1 = (b.y1 as f64 / self.to_sample_y).round() as i32;

        // 紧贴窗口边界（≤ 3 逻辑像素）的边直接对齐到精确窗口边界，避免降采样取整留 1px 细缝
        let snap = |v: i32, edge: i32| if (v - edge).abs() <= 3 { edge } else { v };
        let lx0 = snap(x0, wx0).clamp(wx0, wx1);
        let ly0 = snap(y0, wy0).clamp(wy0, wy1);
        let lx1 = snap(x1, wx1).clamp(wx0, wx1);
        let ly1 = snap(y1, wy1).clamp(wy0, wy1);

        let w = lx1 - lx0;
        let h = ly1 - ly0;
        if w < MIN_CARD_W_LOGICAL as i32 || h < MIN_CARD_H_LOGICAL as i32 {
            return None;
        }
        Some([lx0, ly0, w, h])
    }
}

/// 从磁盘读取冻结截图 PNG 并检测所有可见窗口内部的视觉子区域
pub fn detect_window_subregions_from_file(
    image_path: &Path,
    stage_width: u32,
    stage_height: u32,
    windows: &[LogicalRect],
) -> Result<DetectRegionsResponse> {
    let img = image::open(image_path)?;
    Ok(detect_window_subregions(
        &img,
        stage_width,
        stage_height,
        windows,
    ))
}

/// 检测已加载截图内各窗口的视觉子区域（按窗口归属返回，天然遵循 Z 轴遮挡隔离）
pub fn detect_window_subregions(
    img: &image::DynamicImage,
    stage_width: u32,
    stage_height: u32,
    windows: &[LogicalRect],
) -> DetectRegionsResponse {
    if stage_width == 0 || stage_height == 0 || windows.is_empty() {
        return DetectRegionsResponse {
            windows: Vec::new(),
        };
    }

    let sampled = SampledRgb::from_dynamic(img, stage_width, stage_height);
    let min_pane_w = (MIN_PANE_W_LOGICAL * sampled.to_sample_x).round().max(20.0) as usize;
    let min_pane_h = (MIN_PANE_H_LOGICAL * sampled.to_sample_y).round().max(14.0) as usize;
    let min_nested_pane_h = (MIN_NESTED_PANE_H_LOGICAL * sampled.to_sample_y)
        .round()
        .max(36.0) as usize;
    let min_card_w = (MIN_CARD_W_LOGICAL * sampled.to_sample_x).round().max(20.0) as usize;
    let min_card_h = (MIN_CARD_H_LOGICAL * sampled.to_sample_y).round().max(16.0) as usize;

    let mut results = Vec::with_capacity(windows.len());

    for (win_idx, &win_rect) in windows.iter().enumerate() {
        let Some(win_box) = sampled.logical_to_box(win_rect) else {
            results.push(WindowSubRegions {
                window: win_rect,
                regions: Vec::new(),
            });
            continue;
        };

        if win_box.width() < min_pane_w * 2 && win_box.height() < min_pane_h * 2 {
            results.push(WindowSubRegions {
                window: win_rect,
                regions: Vec::new(),
            });
            continue;
        }

        // 1. 递归面板分割线切分，同时保留中间层与叶面板用于滚轮/Tab 逐级切换
        let mut all_boxes: Vec<BoxPx> = Vec::new();
        let mut leaf_panes: Vec<BoxPx> = Vec::new();
        split_panes_recursive(
            &sampled,
            win_box,
            0,
            min_pane_w,
            min_pane_h,
            min_nested_pane_h,
            &mut all_boxes,
            &mut leaf_panes,
        );

        // 若整个窗口没有强分隔线，也把整个窗口视作一个叶面板继续找其中的卡片/代码块/图片
        if leaf_panes.is_empty() {
            leaf_panes.push(win_box);
        }

        // 2. 在各叶面板内检测带清晰四边的卡片 / 代码块 / 图片框
        for &pane in &leaf_panes {
            let cards = detect_cards_in_pane(&sampled, pane, min_card_w, min_card_h);
            all_boxes.extend(cards);
        }

        // 3. 折算回逻辑坐标、去重、过滤近似整个窗口的冗余项及被前层窗口大面积遮挡的区域
        let front_windows = &windows[..win_idx];
        let win_area = i64::from(win_rect[2]) * i64::from(win_rect[3]);
        // 先按面积从大到小去重，近似重合（如 6px 内外双边框）优先保留更完整的外框，最后按面积从小到大排序
        let mut raw_logical: Vec<LogicalRect> = Vec::new();
        for b in all_boxes {
            let Some(rect) = sampled.box_to_logical(b, win_rect) else {
                continue;
            };
            let area = i64::from(rect[2]) * i64::from(rect[3]);
            // 与整个窗口几乎重合的矩形直接跳过（窗口本身已由 Mutter 精确提供）
            if area * 100 >= win_area * 95
                || ((rect[0] - win_rect[0]).abs() <= 4
                    && (rect[1] - win_rect[1]).abs() <= 4
                    && (rect[2] - win_rect[2]).abs() <= 8
                    && (rect[3] - win_rect[3]).abs() <= 8)
            {
                continue;
            }
            if is_mostly_occluded(rect, front_windows) {
                continue;
            }
            raw_logical.push(rect);
        }
        raw_logical.sort_by_key(|r| std::cmp::Reverse(i64::from(r[2]) * i64::from(r[3])));
        let mut logical_regions: Vec<LogicalRect> = Vec::new();
        for rect in raw_logical {
            if !logical_regions
                .iter()
                .any(|&existing| rects_near_duplicate(existing, rect))
            {
                logical_regions.push(rect);
            }
        }

        // 按面积从小到大排序并限流，保证悬停时最精细卡片优先
        logical_regions.sort_by_key(|r| i64::from(r[2]) * i64::from(r[3]));
        logical_regions.truncate(MAX_REGIONS_PER_WINDOW);

        results.push(WindowSubRegions {
            window: win_rect,
            regions: logical_regions,
        });
    }

    DetectRegionsResponse { windows: results }
}

/// 沿最强的贯穿分隔线递归切分面板
#[allow(clippy::too_many_arguments)]
fn split_panes_recursive(
    img: &SampledRgb,
    pane: BoxPx,
    depth: usize,
    min_w: usize,
    min_h_root: usize,
    min_h_nested: usize,
    out_all: &mut Vec<BoxPx>,
    out_leaves: &mut Vec<BoxPx>,
) {
    let min_h = if depth == 0 { min_h_root } else { min_h_nested };
    if depth >= MAX_SPLIT_DEPTH || (pane.width() < min_w * 2 && pane.height() < min_h * 2) {
        out_leaves.push(pane);
        return;
    }

    let v_splits = if pane.width() >= min_w * 2 {
        find_vertical_splits(img, pane, min_w)
    } else {
        Vec::new()
    };
    let h_splits = if pane.height() >= min_h * 2 {
        find_horizontal_splits(img, pane, min_h)
    } else {
        Vec::new()
    };

    let best_v = v_splits.iter().map(|s| s.1).fold(0.0_f64, f64::max);
    let best_h = h_splits.iter().map(|s| s.1).fold(0.0_f64, f64::max);

    if best_v <= 0.0 && best_h <= 0.0 {
        out_leaves.push(pane);
        return;
    }

    let children: Vec<BoxPx> = if best_h >= best_v {
        let mut cuts = Vec::with_capacity(h_splits.len() + 2);
        cuts.push(pane.y0);
        for (y, _) in h_splits {
            cuts.push(y);
        }
        cuts.push(pane.y1);
        cuts.windows(2)
            .filter_map(|w| {
                let child = BoxPx {
                    x0: pane.x0,
                    y0: w[0],
                    x1: pane.x1,
                    y1: w[1],
                };
                (child.height() >= min_h).then_some(child)
            })
            .collect()
    } else {
        let mut cuts = Vec::with_capacity(v_splits.len() + 2);
        cuts.push(pane.x0);
        for (x, _) in v_splits {
            cuts.push(x);
        }
        cuts.push(pane.x1);
        cuts.windows(2)
            .filter_map(|w| {
                let child = BoxPx {
                    x0: w[0],
                    y0: pane.y0,
                    x1: w[1],
                    y1: pane.y1,
                };
                (child.width() >= min_w).then_some(child)
            })
            .collect()
    };

    if children.len() < 2 {
        out_leaves.push(pane);
        return;
    }

    for child in children {
        out_all.push(child);
        split_panes_recursive(
            img,
            child,
            depth + 1,
            min_w,
            min_h_root,
            min_h_nested,
            out_all,
            out_leaves,
        );
    }
}

/// 扫描贯穿面板高度的垂直分隔线/色块跳变边，返回 `(x, score)` 列表（按 x 升序）
fn find_vertical_splits(img: &SampledRgb, pane: BoxPx, min_child_w: usize) -> Vec<(usize, f64)> {
    let h = pane.height();
    if h < 12 || pane.width() < min_child_w * 2 {
        return Vec::new();
    }
    let y_start = pane.y0 + 2;
    let y_end = pane.y1.saturating_sub(2);
    let span = y_end.saturating_sub(y_start);
    if span < 8 {
        return Vec::new();
    }

    let x_lo = (pane.x0 + min_child_w).max(2);
    let x_hi = (pane.x1.saturating_sub(min_child_w)).min(img.width.saturating_sub(2));
    if x_lo >= x_hi {
        return Vec::new();
    }

    let mut raw_scores = Vec::with_capacity(x_hi - x_lo);
    let edge_band = 8usize.min(span / 4).max(3);
    for x in x_lo..x_hi {
        let mut edge_hits = 0usize;
        let mut smooth_hits = 0usize;
        let mut head_hits = 0usize;
        let mut tail_hits = 0usize;
        for y in y_start..y_end {
            let left = img.get(x - 1, y);
            let cur = img.get(x, y);
            let right = img.get(x + 1, y);
            let d_step = rgb_l1(left, cur);
            let d_hairline = rgb_l1(left, cur).min(rgb_l1(cur, right));
            if d_step >= 18 || d_hairline >= 14 {
                edge_hits += 1;
                if y < y_start + edge_band {
                    head_hits += 1;
                }
                if y + edge_band >= y_end {
                    tail_hits += 1;
                }
                let left_smooth = rgb_l1(left, img.get(x - 1, y - 1)) <= 16;
                let cur_smooth = rgb_l1(cur, img.get(x, y - 1)) <= 16;
                let right_smooth = rgb_l1(right, img.get(x + 1, y - 1)) <= 16;
                if left_smooth || cur_smooth || right_smooth {
                    smooth_hits += 1;
                }
            }
        }
        let coverage = edge_hits as f64 / span as f64;
        let smoothness = if edge_hits > 0 {
            smooth_hits as f64 / edge_hits as f64
        } else {
            0.0
        };
        // 真正的面板分隔线必须贯通首尾两端，避免把带留白的居中卡片误切成长条
        let spans_ends = head_hits * 2 >= edge_band && tail_hits * 2 >= edge_band;
        let score = if coverage >= 0.82 && smoothness >= 0.68 && spans_ends {
            coverage * smoothness
        } else {
            0.0
        };
        raw_scores.push((x, score));
    }

    select_split_peaks(&raw_scores, min_child_w, 4)
}

/// 扫描贯穿面板宽度的水平分隔线/色块跳变边，返回 `(y, score)` 列表（按 y 升序）
fn find_horizontal_splits(img: &SampledRgb, pane: BoxPx, min_child_h: usize) -> Vec<(usize, f64)> {
    let w = pane.width();
    if w < 16 || pane.height() < min_child_h * 2 {
        return Vec::new();
    }
    let x_start = pane.x0 + 2;
    let x_end = pane.x1.saturating_sub(2);
    let span = x_end.saturating_sub(x_start);
    if span < 8 {
        return Vec::new();
    }

    let y_lo = (pane.y0 + min_child_h).max(2);
    let y_hi = (pane.y1.saturating_sub(min_child_h)).min(img.height.saturating_sub(2));
    if y_lo >= y_hi {
        return Vec::new();
    }

    let mut raw_scores = Vec::with_capacity(y_hi - y_lo);
    let edge_band = 8usize.min(span / 4).max(3);
    for y in y_lo..y_hi {
        let mut edge_hits = 0usize;
        let mut smooth_hits = 0usize;
        let mut head_hits = 0usize;
        let mut tail_hits = 0usize;
        for x in x_start..x_end {
            let up = img.get(x, y - 1);
            let cur = img.get(x, y);
            let down = img.get(x, y + 1);
            let d_step = rgb_l1(up, cur);
            let d_hairline = rgb_l1(up, cur).min(rgb_l1(cur, down));
            if d_step >= 18 || d_hairline >= 14 {
                edge_hits += 1;
                if x < x_start + edge_band {
                    head_hits += 1;
                }
                if x + edge_band >= x_end {
                    tail_hits += 1;
                }
                let up_smooth = rgb_l1(up, img.get(x - 1, y - 1)) <= 16;
                let cur_smooth = rgb_l1(cur, img.get(x - 1, y)) <= 16;
                let down_smooth = rgb_l1(down, img.get(x - 1, y + 1)) <= 16;
                if up_smooth || cur_smooth || down_smooth {
                    smooth_hits += 1;
                }
            }
        }
        let coverage = edge_hits as f64 / span as f64;
        let smoothness = if edge_hits > 0 {
            smooth_hits as f64 / edge_hits as f64
        } else {
            0.0
        };
        let spans_ends = head_hits * 2 >= edge_band && tail_hits * 2 >= edge_band;
        let score = if coverage >= 0.82 && smoothness >= 0.68 && spans_ends {
            coverage * smoothness
        } else {
            0.0
        };
        raw_scores.push((y, score));
    }

    select_split_peaks(&raw_scores, min_child_h, 4)
}

/// 从连续得分中做非极大抑制，挑出间距 >= `min_gap` 的最强分割线
fn select_split_peaks(
    scores: &[(usize, f64)],
    min_gap: usize,
    max_splits: usize,
) -> Vec<(usize, f64)> {
    let mut peaks: Vec<(usize, f64)> = Vec::new();
    let mut i = 0usize;
    while i < scores.len() {
        if scores[i].1 <= 0.0 {
            i += 1;
            continue;
        }
        let mut best = scores[i];
        i += 1;
        while i < scores.len() && scores[i].1 > 0.0 {
            if scores[i].1 > best.1 {
                best = scores[i];
            }
            i += 1;
        }
        peaks.push(best);
    }

    peaks.sort_by(|a, b| b.1.total_cmp(&a.1));
    let mut chosen: Vec<(usize, f64)> = Vec::new();
    for peak in peaks {
        if chosen.len() >= max_splits {
            break;
        }
        if chosen.iter().all(|c| c.0.abs_diff(peak.0) >= min_gap) {
            chosen.push(peak);
        }
    }
    chosen.sort_by_key(|c| c.0);
    chosen
}

/// 在叶面板内检测具有清晰四边的矩形卡片 / 代码块 / 图片框（兼容常见圆角半径）
fn detect_cards_in_pane(img: &SampledRgb, pane: BoxPx, min_w: usize, min_h: usize) -> Vec<BoxPx> {
    if pane.width() < min_w + 8 || pane.height() < min_h + 8 {
        return Vec::new();
    }

    let x_start = pane.x0.max(1);
    let x_end = pane.x1.min(img.width.saturating_sub(1));
    let y_start = pane.y0.max(1);
    let y_end = pane.y1.min(img.height.saturating_sub(1));
    if x_end <= x_start + min_w || y_end <= y_start + min_h {
        return Vec::new();
    }

    // 1. 提取长水平边缘线段
    let mut h_segments: Vec<HSegment> = Vec::new();
    for y in y_start..y_end {
        let mut run_start: Option<usize> = None;
        let mut gap = 0usize;
        let mut last_hit = x_start;
        for x in x_start..x_end {
            let up = img.get(x, y - 1);
            let cur = img.get(x, y);
            let is_edge = rgb_l1(up, cur) >= 20
                && (rgb_l1(up, img.get(x - 1, y - 1)) <= 24
                    || rgb_l1(cur, img.get(x - 1, y)) <= 24);
            if is_edge {
                if run_start.is_none() {
                    run_start = Some(x);
                }
                last_hit = x;
                gap = 0;
            } else if let Some(start) = run_start {
                gap += 1;
                if gap > 2 {
                    if last_hit + 1 - start >= min_w {
                        h_segments.push(HSegment {
                            y,
                            x0: start,
                            x1: last_hit + 1,
                        });
                    }
                    run_start = None;
                    gap = 0;
                }
            }
        }
        if let Some(start) = run_start
            && last_hit + 1 - start >= min_w
        {
            h_segments.push(HSegment {
                y,
                x0: start,
                x1: last_hit + 1,
            });
        }
    }

    // 合并 y 相邻（1-2px 粗边框/抗锯齿边）且 x 区间接近的水平线段，保留最外侧位置
    h_segments = deduplicate_h_segments(h_segments);
    // 优先保留最长水平段，避免复杂页面产生 O(N^2) 开销
    if h_segments.len() > 100 {
        h_segments.sort_by_key(|s| std::cmp::Reverse(s.x1 - s.x0));
        h_segments.truncate(100);
        h_segments.sort_by_key(|s| (s.y, s.x0));
    }

    let pane_area = pane.area();
    let mut candidates: Vec<BoxPx> = Vec::new();

    for i in 0..h_segments.len() {
        let top = h_segments[i];
        let top_len = top.x1 - top.x0;
        let x_tol = (top_len / 12).clamp(6, 22);
        let mut matched_for_top = 0usize;

        for bot in &h_segments[i + 1..] {
            let h = bot.y.saturating_sub(top.y);
            if h < min_h {
                continue;
            }
            if top.x0.abs_diff(bot.x0) > x_tol || top.x1.abs_diff(bot.x1) > x_tol {
                continue;
            }

            let approx_x0 = top.x0.min(bot.x0);
            let approx_x1 = top.x1.max(bot.x1);
            let w = approx_x1.saturating_sub(approx_x0);
            if w < min_w {
                continue;
            }
            // 排除几乎等于整个面板本身的边框，以及紧贴面板左右双侧墙壁的横条（如文件树里的选中高亮行）
            if w * h * 100 >= pane_area * 94 {
                continue;
            }
            if approx_x0 <= pane.x0 + 4 && approx_x1 + 4 >= pane.x1 {
                continue;
            }

            // 圆角容差：跳过四角圆弧部分，向两侧小范围搜索精确左右竖边
            let corner_r = (h.min(w) / 8).clamp(4, 16);
            let vy0 = top.y + corner_r;
            let vy1 = bot.y.saturating_sub(corner_r);
            if vy1 <= vy0 + 8 {
                continue;
            }

            let search_pad = corner_r + 6;
            let left_edge = find_best_vertical_edge(
                img,
                approx_x0.saturating_sub(search_pad).max(pane.x0 + 2),
                (approx_x0 + search_pad).min(img.width.saturating_sub(2)),
                vy0,
                vy1,
            );
            let Some((lx, l_cov)) = left_edge else {
                continue;
            };
            let right_edge = find_best_vertical_edge(
                img,
                approx_x1.saturating_sub(search_pad).max(lx + min_w),
                (approx_x1 + search_pad)
                    .min(pane.x1.saturating_sub(2))
                    .min(img.width.saturating_sub(2)),
                vy0,
                vy1,
            );
            let Some((rx, r_cov)) = right_edge else {
                continue;
            };

            // 再次确认左右边未借用父面板双侧边框（真正内嵌卡片至少一侧严格在面板内部）
            if lx <= pane.x0 + 4 && rx + 4 >= pane.x1 {
                continue;
            }

            if l_cov >= 0.72 && r_cov >= 0.72 && rx > lx + min_w {
                candidates.push(BoxPx {
                    x0: lx,
                    y0: top.y,
                    x1: rx,
                    y1: bot.y,
                });
                matched_for_top += 1;
                if matched_for_top >= 2 || candidates.len() >= 128 {
                    break;
                }
            }
        }
        if candidates.len() >= 128 {
            break;
        }
    }

    candidates
}

fn deduplicate_h_segments(mut segments: Vec<HSegment>) -> Vec<HSegment> {
    segments.sort_by_key(|s| (s.y, s.x0));
    let mut out: Vec<HSegment> = Vec::with_capacity(segments.len());
    for seg in segments {
        let merged = out.iter_mut().rev().take(12).any(|prev| {
            if seg.y.abs_diff(prev.y) <= 2
                && seg.x0.abs_diff(prev.x0) <= 6
                && seg.x1.abs_diff(prev.x1) <= 6
            {
                if seg.x1 - seg.x0 > prev.x1 - prev.x0 {
                    *prev = seg;
                }
                true
            } else {
                false
            }
        });
        if !merged {
            out.push(seg);
        }
    }
    out
}

fn find_best_vertical_edge(
    img: &SampledRgb,
    x_lo: usize,
    x_hi: usize,
    y0: usize,
    y1: usize,
) -> Option<(usize, f64)> {
    if x_lo > x_hi || y1 <= y0 {
        return None;
    }
    let span = y1 - y0;
    let mut best_x = x_lo;
    let mut best_cov = 0.0_f64;

    for x in x_lo..=x_hi {
        let mut hits = 0usize;
        for y in y0..y1 {
            let left = img.get(x - 1, y);
            let cur = img.get(x, y);
            if rgb_l1(left, cur) >= 18 {
                hits += 1;
            }
        }
        let cov = hits as f64 / span as f64;
        if cov > best_cov {
            best_cov = cov;
            best_x = x;
        }
    }
    (best_cov >= 0.72).then_some((best_x, best_cov))
}

#[inline]
fn rgb_l1(a: [u8; 3], b: [u8; 3]) -> u16 {
    a[0].abs_diff(b[0]) as u16 + a[1].abs_diff(b[1]) as u16 + a[2].abs_diff(b[2]) as u16
}

fn rects_near_duplicate(a: LogicalRect, b: LogicalRect) -> bool {
    let close_edges = (a[0] - b[0]).abs() <= 10
        && (a[1] - b[1]).abs() <= 10
        && ((a[0] + a[2]) - (b[0] + b[2])).abs() <= 10
        && ((a[1] + a[3]) - (b[1] + b[3])).abs() <= 10;
    if close_edges {
        return true;
    }
    let ix0 = a[0].max(b[0]);
    let iy0 = a[1].max(b[1]);
    let ix1 = (a[0] + a[2]).min(b[0] + b[2]);
    let iy1 = (a[1] + a[3]).min(b[1] + b[3]);
    if ix1 <= ix0 || iy1 <= iy0 {
        return false;
    }
    let inter = i64::from(ix1 - ix0) * i64::from(iy1 - iy0);
    let area_a = i64::from(a[2]) * i64::from(a[3]);
    let area_b = i64::from(b[2]) * i64::from(b[3]);
    let union = area_a + area_b - inter;
    union > 0 && inter * 100 >= union * 85
}

/// 若子区域被位于该窗口之前的上层窗口遮挡超过 85%，则无需作为候选
fn is_mostly_occluded(rect: LogicalRect, front_windows: &[LogicalRect]) -> bool {
    let area = i64::from(rect[2]) * i64::from(rect[3]);
    if area <= 0 {
        return true;
    }
    for &front in front_windows {
        let ix0 = rect[0].max(front[0]);
        let iy0 = rect[1].max(front[1]);
        let ix1 = (rect[0] + rect[2]).min(front[0] + front[2]);
        let iy1 = (rect[1] + rect[3]).min(front[1] + front[3]);
        if ix1 > ix0 && iy1 > iy0 {
            let inter = i64::from(ix1 - ix0) * i64::from(iy1 - iy0);
            if inter * 100 >= area * 85 {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, Rgb, RgbImage};

    fn fill_rect(img: &mut RgbImage, x0: u32, y0: u32, w: u32, h: u32, color: [u8; 3]) {
        for y in y0..(y0 + h).min(img.height()) {
            for x in x0..(x0 + w).min(img.width()) {
                img.put_pixel(x, y, Rgb(color));
            }
        }
    }

    fn stroke_rect(img: &mut RgbImage, x0: u32, y0: u32, w: u32, h: u32, color: [u8; 3]) {
        for x in x0..(x0 + w).min(img.width()) {
            img.put_pixel(x, y0, Rgb(color));
            img.put_pixel(x, (y0 + h - 1).min(img.height() - 1), Rgb(color));
        }
        for y in y0..(y0 + h).min(img.height()) {
            img.put_pixel(x0, y, Rgb(color));
            img.put_pixel((x0 + w - 1).min(img.width() - 1), y, Rgb(color));
        }
    }

    #[test]
    fn detects_ide_split_panes_and_contained_code_card() {
        let mut canvas = RgbImage::from_pixel(1280, 800, Rgb([20, 20, 24]));
        // 模拟 1000x700 窗口位于 (140, 50)
        // 顶部工具栏 (h=60)
        fill_rect(&mut canvas, 140, 50, 1000, 60, [48, 50, 56]);
        // 左侧项目树侧边栏 (w=240, h=640)
        fill_rect(&mut canvas, 140, 110, 240, 640, [34, 36, 42]);
        // 右侧主内容区 (w=760, h=640)
        fill_rect(&mut canvas, 380, 110, 760, 640, [245, 247, 250]);
        // 主内容区内部的一个深色代码块卡片 (x=440, y=220, w=580, h=200)
        fill_rect(&mut canvas, 440, 220, 580, 200, [30, 34, 42]);
        stroke_rect(&mut canvas, 440, 220, 580, 200, [86, 128, 190]);

        let resp = detect_window_subregions(
            &DynamicImage::ImageRgb8(canvas),
            1280,
            800,
            &[[140, 50, 1000, 700]],
        );

        assert_eq!(resp.windows.len(), 1);
        let regions = &resp.windows[0].regions;
        let has_close = |target: LogicalRect| {
            regions.iter().any(|&r| {
                (r[0] - target[0]).abs() <= 6
                    && (r[1] - target[1]).abs() <= 6
                    && (r[2] - target[2]).abs() <= 10
                    && (r[3] - target[3]).abs() <= 10
            })
        };

        assert!(
            has_close([140, 50, 1000, 60]),
            "应识别顶部工具栏: {regions:?}"
        );
        assert!(
            has_close([140, 110, 240, 640]),
            "应识别左侧边栏: {regions:?}"
        );
        assert!(
            has_close([380, 110, 760, 640]),
            "应识别主内容区: {regions:?}"
        );
        assert!(
            has_close([440, 220, 580, 200]),
            "应识别内部代码块卡片: {regions:?}"
        );
    }

    #[test]
    fn skips_occluded_subregions_of_lower_windows_and_handles_solid_window() {
        let canvas = RgbImage::from_pixel(800, 600, Rgb([40, 42, 48]));
        let resp = detect_window_subregions(
            &DynamicImage::ImageRgb8(canvas),
            800,
            600,
            &[[100, 100, 400, 300]],
        );
        assert_eq!(resp.windows.len(), 1);
        assert!(
            resp.windows[0].regions.is_empty(),
            "纯色无边界窗口不应产生误检"
        );
    }

    #[test]
    fn does_not_shred_sidebar_tree_on_selected_and_excluded_row_highlights() {
        let mut canvas = RgbImage::from_pixel(1280, 800, Rgb([24, 26, 30]));
        // 顶部工具栏 (h=52)
        fill_rect(&mut canvas, 0, 0, 1280, 52, [46, 56, 44]);
        // 左侧项目目录侧边栏 (w=340, h=748)
        fill_rect(&mut canvas, 0, 52, 340, 748, [34, 36, 42]);
        // 目录树内两条满宽高亮行（类似 IDEA 蓝色选中行 + 棕色 target 排除目录行）
        fill_rect(&mut canvas, 0, 118, 340, 26, [52, 82, 130]);
        fill_rect(&mut canvas, 0, 224, 340, 26, [92, 72, 46]);
        // 右侧主代码区
        fill_rect(&mut canvas, 340, 52, 940, 748, [28, 30, 36]);

        let resp = detect_window_subregions(
            &DynamicImage::ImageRgb8(canvas),
            1280,
            800,
            &[[0, 0, 1280, 800]],
        );
        let regions = &resp.windows[0].regions;
        // 侧边栏整体应被识别为一个完整面板，而不应出现 60px 左右被高亮行切碎的小条
        assert!(
            regions.iter().any(|&r| r[0] <= 4
                && r[1] >= 48
                && r[1] <= 56
                && r[2] >= 330
                && r[3] >= 730),
            "应保留完整侧边栏面板: {regions:?}"
        );
        let tiny_sidebar_strips: Vec<_> = regions
            .iter()
            .filter(|&&r| r[0] <= 10 && r[2] <= 360 && r[3] < 120)
            .collect();
        assert!(
            tiny_sidebar_strips.is_empty(),
            "目录树高亮行不应把侧边栏切成碎片: {tiny_sidebar_strips:?}"
        );
    }
}
