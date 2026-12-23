use serde::{Deserialize, Serialize};

use crate::error::{CoreError, Result};
use crate::evidence::{BoundFrame, CodeMap, CodeSurface, Rect, Take, TargetValue, is_valid_name};
use crate::geometry::{ProjectionView, project};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CodePosition {
    pub line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    Region {
        id: String,
    },
    Code {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pane: Option<String>,
        start: CodePosition,
        end: CodePosition,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LineRangeTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    pub start_line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_col: Option<u32>,
    pub end_line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_col: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CodePaneEntry {
    pub id: Option<String>,
    pub surface: CodeSurface,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvedTarget {
    pub regions: Vec<Rect>,
    pub bounds: Rect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCursor {
    pub line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub col: Option<u32>,
    pub in_text: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CodePaneHit {
    pub pane: Option<String>,
    pub surface: CodeSurface,
    pub cursor: CodeCursor,
}

pub fn target_list(value: &TargetValue) -> Vec<&str> {
    match value {
        TargetValue::Single(s) => vec![s.as_str()],
        TargetValue::Multiple(items) => items.iter().map(String::as_str).collect(),
    }
}

pub fn compact_targets(targets: &[String]) -> Result<TargetValue> {
    let mut unique = Vec::new();
    for item in targets {
        if !unique.contains(item) {
            unique.push(item.clone());
        }
    }
    if unique.is_empty() {
        return Err(CoreError::Validation(
            "Expected at least one target".to_string(),
        ));
    }
    if unique.len() == 1 {
        Ok(TargetValue::Single(unique.remove(0)))
    } else {
        Ok(TargetValue::Multiple(unique))
    }
}

pub fn add_target(current: &TargetValue, next: &str) -> TargetValue {
    let mut list: Vec<String> = target_list(current)
        .into_iter()
        .map(str::to_string)
        .collect();
    list.push(next.to_string());
    compact_targets(&list).expect("non-empty target list")
}

pub fn remove_target(current: &TargetValue, index: usize) -> Option<TargetValue> {
    let mut list: Vec<String> = target_list(current)
        .into_iter()
        .map(str::to_string)
        .collect();
    if index >= list.len() {
        return Some(current.clone());
    }
    list.remove(index);
    if list.is_empty() {
        return None;
    }
    compact_targets(&list).ok()
}

pub fn code_panes(code: &CodeMap) -> Vec<CodePaneEntry> {
    match code {
        CodeMap::Multi(multi) => multi
            .panes
            .iter()
            .map(|(id, surface)| CodePaneEntry {
                id: Some(id.clone()),
                surface: surface.clone(),
            })
            .collect(),
        CodeMap::Single(single) => vec![CodePaneEntry {
            id: None,
            surface: single.as_surface(),
        }],
    }
}

pub fn code_surface_for(code: Option<&CodeMap>, pane: Option<&str>) -> Option<CodeSurface> {
    let code = code?;
    match code {
        CodeMap::Multi(multi) => {
            if let Some(pane_id) = pane {
                multi.panes.get(pane_id).cloned()
            } else if multi.panes.len() == 1 {
                multi.panes.values().next().cloned()
            } else {
                None
            }
        }
        CodeMap::Single(single) => {
            if pane.is_none() {
                Some(single.as_surface())
            } else {
                None
            }
        }
    }
}

fn parse_pos_u32(s: &str, max_len: usize) -> Option<u32> {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > max_len {
        return None;
    }
    if !(b'1'..=b'9').contains(&bytes[0]) || !bytes[1..].iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u32>().ok()
}

fn parse_line_col(part: &str) -> Option<(u32, Option<u32>)> {
    if let Some((line_s, col_s)) = part.split_once(':') {
        if col_s.contains(':') {
            return None;
        }
        Some((parse_pos_u32(line_s, 6)?, Some(parse_pos_u32(col_s, 5)?)))
    } else {
        Some((parse_pos_u32(part, 6)?, None))
    }
}

pub fn parse_line_target(target: &str) -> Option<LineRangeTarget> {
    let (pane, rest) = if let Some(after) = target.strip_prefix("lines:") {
        (None, after)
    } else if let Some((p, after)) = target.split_once(":lines:") {
        if !is_valid_name(p) {
            return None;
        }
        (Some(p.to_string()), after)
    } else {
        return None;
    };

    let (start_line, start_col, end_line, end_col) =
        if let Some((left, right)) = rest.split_once('-') {
            if right.contains('-') {
                return None;
            }
            let (sl, sc) = parse_line_col(left)?;
            let (el, ec) = parse_line_col(right)?;
            (sl, sc, el, ec)
        } else {
            let (sl, sc) = parse_line_col(rest)?;
            (sl, sc, sl, sc)
        };

    if end_line < start_line {
        return None;
    }
    if end_line == start_line
        && let (Some(sc), Some(ec)) = (start_col, end_col)
        && ec < sc
    {
        return None;
    }

    Some(LineRangeTarget {
        pane,
        start_line,
        start_col,
        end_line,
        end_col,
    })
}

pub fn parse_target(raw: &str) -> Option<Target> {
    if let Some(range) = parse_line_target(raw) {
        return Some(Target::Code {
            pane: range.pane,
            start: CodePosition {
                line: range.start_line,
                column: range.start_col,
            },
            end: CodePosition {
                line: range.end_line,
                column: range.end_col,
            },
        });
    }
    if is_valid_name(raw) {
        return Some(Target::Region {
            id: raw.to_string(),
        });
    }
    None
}

pub fn format_line_target(
    start_line: u32,
    end_line: u32,
    start_col: Option<u32>,
    end_col: Option<u32>,
    pane: Option<&str>,
) -> String {
    let prefix = match pane {
        Some(p) if !p.is_empty() => format!("{p}:"),
        _ => String::new(),
    };

    if let (Some(sc), Some(ec)) = (start_col, end_col) {
        let forward = start_line < end_line || (start_line == end_line && sc <= ec);
        let (a_line, a_col, b_line, b_col) = if forward {
            (start_line, sc, end_line, ec)
        } else {
            (end_line, ec, start_line, sc)
        };
        return format!("{prefix}lines:{a_line}:{a_col}-{b_line}:{b_col}");
    }

    let from = start_line.min(end_line);
    let to = start_line.max(end_line);
    if from == to {
        format!("{prefix}lines:{from}")
    } else {
        format!("{prefix}lines:{from}-{to}")
    }
}

pub fn format_target(target: &Target) -> String {
    match target {
        Target::Region { id } => id.clone(),
        Target::Code { pane, start, end } => format_line_target(
            start.line,
            end.line,
            start.column,
            end.column,
            pane.as_deref(),
        ),
    }
}

pub fn describe_single_target(raw: &str, code: Option<&CodeMap>) -> String {
    let Some(parsed) = parse_target(raw) else {
        return raw.to_string();
    };
    describe_parsed_target(&parsed, code)
}

pub fn describe_parsed_target(parsed: &Target, code: Option<&CodeMap>) -> String {
    match parsed {
        Target::Region { id } => id.clone(),
        Target::Code { pane, start, end } => {
            let surface = code_surface_for(code, pane.as_deref());
            let has_cols = start.column.is_some() || end.column.is_some();
            let symbol = if !has_cols {
                surface.as_ref().and_then(|s| {
                    s.symbols
                        .iter()
                        .find(|sym| sym.start_line == start.line && sym.end_line == end.line)
                })
            } else {
                None
            };

            let start_text = match start.column {
                Some(c) => format!("L{}:{c}", start.line),
                None => format!("L{}", start.line),
            };
            let end_text = match end.column {
                Some(c) => format!("{}:{c}", end.line),
                None => format!("{}", end.line),
            };

            let lines = if start.line == end.line && !has_cols {
                start_text
            } else if start.line == end.line {
                if let (Some(sc), Some(ec)) = (start.column, end.column) {
                    format!("L{}:{sc}–{ec}", start.line)
                } else {
                    format!("{start_text}–{end_text}")
                }
            } else {
                format!("{start_text}–{end_text}")
            };

            let body = match symbol {
                Some(sym) => format!("{} ({lines})", sym.name),
                None => lines,
            };

            match pane {
                Some(p) => format!("{p} · {body}"),
                None => body,
            }
        }
    }
}

pub fn describe_target(value: &TargetValue, code: Option<&CodeMap>) -> String {
    match value {
        TargetValue::Single(s) => describe_single_target(s, code),
        TargetValue::Multiple(items) => items
            .iter()
            .map(|item| describe_single_target(item, code))
            .collect::<Vec<_>>()
            .join(" + "),
    }
}

fn preceding(frames: &[BoundFrame], t: f64) -> Option<usize> {
    let mut lo = 0usize;
    let mut hi = frames.len();
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if (frames[mid].t_ms as f64) <= t {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo.checked_sub(1)
}

pub fn box_at(frames: &[BoundFrame], target: &str, t: f64) -> Option<Rect> {
    let index = preceding(frames, t)?;
    let before = frames.get(index)?;
    let a = *before.boxes.get(target)?;
    let Some(after) = frames.get(index + 1) else {
        return Some(a);
    };
    let Some(&b) = after.boxes.get(target) else {
        return Some(a);
    };

    let ratio = (t - before.t_ms as f64) / ((after.t_ms - before.t_ms) as f64);
    Some(Rect {
        x: a.x + ratio * (b.x - a.x),
        y: a.y + ratio * (b.y - a.y),
        width: a.width + ratio * (b.width - a.width),
        height: a.height + ratio * (b.height - a.height),
    })
}

pub fn code_lines_box(surface: &CodeSurface, start_line: u32, end_line: u32) -> Option<Rect> {
    let mut top = f64::INFINITY;
    let mut bottom = f64::NEG_INFINITY;
    let mut found = false;

    for entry in &surface.lines {
        if entry.line >= start_line && entry.line <= end_line {
            found = true;
            top = top.min(entry.y);
            bottom = bottom.max(entry.y + entry.height);
        }
    }

    if !found || bottom <= top {
        return None;
    }

    Some(Rect {
        x: surface.x,
        y: top,
        width: surface.width,
        height: bottom - top,
    })
}

pub fn code_range_boxes(surface: &CodeSurface, range: &LineRangeTarget) -> Option<Vec<Rect>> {
    let matched: Vec<_> = surface
        .lines
        .iter()
        .filter(|entry| entry.line >= range.start_line && entry.line <= range.end_line)
        .collect();
    if matched.is_empty() {
        return None;
    }

    let has_cols =
        (range.start_col.is_some() || range.end_col.is_some()) && surface.char_width.is_some();
    if !has_cols {
        return code_lines_box(surface, range.start_line, range.end_line).map(|r| vec![r]);
    }

    let origin_x = surface.text_x.unwrap_or(surface.x);
    let cw = surface.char_width?;
    let max_x = surface.x + surface.width;
    let mut boxes = Vec::with_capacity(matched.len());

    for entry in matched {
        let text = entry.text.as_deref().unwrap_or("");
        let utf16_len = text.encode_utf16().count();
        let line_len = utf16_len.max(1) as u32;
        let leading_spaces = (utf16_len - text.trim_start().encode_utf16().count()) as u32;
        let is_start = entry.line == range.start_line;
        let is_end = entry.line == range.end_line;

        let from_col = if is_start {
            range
                .start_col
                .unwrap_or_else(|| line_len.min(leading_spaces + 1))
        } else {
            line_len.min(leading_spaces + 1)
        };
        let to_col = if is_end {
            range.end_col.unwrap_or(line_len)
        } else {
            line_len
        };

        let clamped_from = from_col.max(1);
        let clamped_to = to_col.max(clamped_from);
        let x = surface
            .x
            .max((max_x - cw).min(origin_x + ((clamped_from - 1) as f64) * cw));
        let right = max_x.min(origin_x + (clamped_to as f64) * cw);
        let width = cw.max(right - x);
        boxes.push(Rect {
            x,
            y: entry.y,
            width,
            height: entry.height,
        });
    }

    if boxes.is_empty() { None } else { Some(boxes) }
}

pub fn union_rects(rects: &[Rect]) -> Option<Rect> {
    if rects.is_empty() {
        return None;
    }
    let mut left = f64::INFINITY;
    let mut top = f64::INFINITY;
    let mut right = f64::NEG_INFINITY;
    let mut bottom = f64::NEG_INFINITY;
    for r in rects {
        left = left.min(r.x);
        top = top.min(r.y);
        right = right.max(r.x + r.width);
        bottom = bottom.max(r.y + r.height);
    }
    Some(Rect {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    })
}

fn resolve_single_target(take: &Take, raw: &str, t: f64) -> Option<ResolvedTarget> {
    let parsed = parse_target(raw)?;
    match parsed {
        Target::Code { pane, start, end } => {
            let surface = code_surface_for(take.code.as_ref(), pane.as_deref())?;
            let range = LineRangeTarget {
                pane,
                start_line: start.line,
                start_col: start.column,
                end_line: end.line,
                end_col: end.column,
            };
            let regions = code_range_boxes(&surface, &range)?;
            let bounds = union_rects(&regions)?;
            Some(ResolvedTarget { regions, bounds })
        }
        Target::Region { id } => {
            let single = box_at(&take.bounds, &id, t)?;
            Some(ResolvedTarget {
                regions: vec![single],
                bounds: single,
            })
        }
    }
}

pub fn resolve_target(take: &Take, target: &TargetValue, t: f64) -> Option<ResolvedTarget> {
    match target {
        TargetValue::Single(s) => resolve_single_target(take, s, t),
        TargetValue::Multiple(items) => {
            if items.is_empty() {
                return None;
            }
            let mut regions = Vec::new();
            for item in items {
                let resolved = resolve_single_target(take, item, t)?;
                regions.extend(resolved.regions);
            }
            let bounds = union_rects(&regions)?;
            Some(ResolvedTarget { regions, bounds })
        }
    }
}

pub fn target_boxes_at(take: &Take, target: &TargetValue, t: f64) -> Option<Vec<Rect>> {
    resolve_target(take, target, t).map(|r| r.regions)
}

pub fn target_box_at(take: &Take, target: &TargetValue, t: f64) -> Option<Rect> {
    resolve_target(take, target, t).map(|r| r.bounds)
}

pub fn hit_test_code_cursor(
    surface: &CodeSurface,
    take: &Take,
    view: ProjectionView,
    canvas_x: f64,
    canvas_y: f64,
) -> Option<CodeCursor> {
    let mut best = None;
    let mut best_dist = f64::INFINITY;
    for entry in &surface.lines {
        let projected = project(
            Rect {
                x: surface.x,
                y: entry.y,
                width: surface.width,
                height: entry.height,
            },
            take,
            view,
        );
        let center = projected.y + projected.height / 2.0;
        let dist = (canvas_y - center).abs();
        if dist < best_dist {
            best_dist = dist;
            best = Some(entry);
        }
    }

    let best = best?;
    let Some(char_width) = surface.char_width else {
        return Some(CodeCursor {
            line: best.line,
            col: None,
            in_text: false,
        });
    };

    let origin_x = surface.text_x.unwrap_or(surface.x);
    let origin_projected = project(
        Rect {
            x: origin_x,
            y: best.y,
            width: char_width,
            height: best.height,
        },
        take,
        view,
    );
    let cell_width = origin_projected.width;
    let max_col = best
        .text
        .as_deref()
        .unwrap_or("")
        .encode_utf16()
        .count()
        .max(1) as i64;

    let offset = (canvas_x - origin_projected.x) / cell_width.max(0.5);
    if offset < -0.5 {
        return Some(CodeCursor {
            line: best.line,
            col: None,
            in_text: false,
        });
    }

    let col = (offset.floor() as i64 + 1).clamp(1, max_col) as u32;
    Some(CodeCursor {
        line: best.line,
        col: Some(col),
        in_text: true,
    })
}

pub fn hit_test_code_panes(
    code: &CodeMap,
    take: &Take,
    view: ProjectionView,
    canvas_x: f64,
    canvas_y: f64,
) -> Option<CodePaneHit> {
    for CodePaneEntry { id, surface } in code_panes(code) {
        let first = surface.lines.first()?;
        let last = surface.lines.last()?;
        let full_box = code_lines_box(&surface, first.line, last.line)?;
        let projected = project(full_box, take, view);
        if canvas_x >= projected.x
            && canvas_x <= projected.x + projected.width
            && canvas_y >= projected.y
            && canvas_y <= projected.y + projected.height
            && let Some(cursor) = hit_test_code_cursor(&surface, take, view, canvas_x, canvas_y)
        {
            return Some(CodePaneHit {
                pane: id,
                surface,
                cursor,
            });
        }
    }
    None
}
