//! HERDR: RASTER-CACHE: a view whose scroll areas moved, and nothing else in
//! it changed, draws its frame before again instead of rendering.
//!
//! A scroll area of a cached view records where its children sit in the
//! frame's lists. When the area scrolls, the view is not notified: only the
//! views around it draw, and the view's cache replays the frame before with
//! the area's subtrees moved by the scroll. Everything else in the view
//! replays as it was, and a part painted after [`Window::raster_follow_start`] (a scrollbar thumb)
//! moves by its own position. The view renders live instead when an area
//! holds anything but such subtrees, when they do not cover the area at its
//! new offset, when the offset is out of range, or while assistive technology
//! reads the window. A view that reads its scroll offset in render sees the
//! new offset when it draws live again, once the scroll settles.

use std::{
    cell::RefCell,
    collections::HashSet,
    ops::Range,
    rc::{Rc, Weak},
};

use crate::{App, Bounds, ContentMask, EntityId, Pixels, Point, Primitive, ScaledPixels, Window, px, scene::PaintOperation};

use super::{CACHES, Cache, Captured, Drawn, insert, paint_index, shift_by, with_cache, within};
use crate::window::{PaintIndex, PrepaintStateIndex};

struct Area {
    key: usize,
    offset: Weak<RefCell<Point<Pixels>>>,
    view: EntityId,
    frame: u64,
    mask: Bounds<Pixels>,
    at: Point<Pixels>,
    max: Point<Pixels>,
    reused: bool,
    prepaint: Range<PrepaintStateIndex>,
    paint: Option<Range<PaintIndex>>,
    holes: Vec<Bounds<Pixels>>,
}

impl State {
    /// Forgets where areas drawn in `frame` inside a capture's `inside` painted.
    pub(super) fn forget_inside(&mut self, frame: u64, inside: &Range<usize>) {
        for area in self.areas.iter_mut().filter(|area| area.frame == frame) {
            if area.paint.as_ref().is_some_and(|paint| inside.contains(&paint.start.scene_index)) {
                area.paint = None;
            }
        }
    }
}

struct Follower {
    view: EntityId,
    frame: u64,
    at: Point<Pixels>,
    position: Rc<dyn Fn() -> Point<Pixels>>,
    scene: Range<usize>,
}

struct Row {
    key: u64,
    origin: Point<Pixels>,
    by: Point<Pixels>,
    by_scaled: Point<ScaledPixels>,
    mask: Bounds<Pixels>,
    captured: Rc<Captured>,
    prepaint: Range<PrepaintStateIndex>,
    paint: Range<PaintIndex>,
    hitboxes: Range<usize>,
    scene: Range<usize>,
}

struct Plan {
    view: EntityId,
    areas: Vec<(usize, Point<Pixels>)>,
    rows: Vec<Row>,
    followers: Vec<(usize, Point<Pixels>)>,
    painting: bool,
}

#[derive(Default)]
pub(super) struct State {
    on: Option<fn() -> bool>,
    areas: Vec<Area>,
    stack: Vec<usize>,
    max: Option<Point<Pixels>>,
    followers: Vec<Follower>,
    following: Vec<(Point<Pixels>, Rc<dyn Fn() -> Point<Pixels>>, usize)>,
    scrolled: HashSet<EntityId>,
    plans: Vec<Plan>,
    pub(super) views: u64,
}

impl State {
    pub(super) fn frame_started(&mut self, frame: u64) {
        self.areas.retain(|area| area.frame + 1 == frame && area.paint.is_some());
        self.followers.retain(|follower| follower.frame + 1 == frame);
        self.following.clear();
        self.stack.clear();
        self.max = None;
        self.plans.clear();
    }

    fn on(&self) -> bool {
        self.on.is_some_and(|on| on())
    }

    fn take_plan(&mut self, view: EntityId, painting: bool) -> Option<Plan> {
        let index = self.plans.iter().position(|plan| plan.view == view && plan.painting == painting)?;
        Some(self.plans.swap_remove(index))
    }

    /// The scroll area a subtree prepainted now sits in.
    pub(super) fn current_area(&self) -> Option<usize> {
        self.stack.last().map(|&index| self.areas[index].key)
    }
}

/// Copies segments of a list, noting where each landed.
#[derive(Default)]
struct Segments(Vec<(usize, usize, usize)>);

impl Segments {
    fn start(&self, old: usize) -> usize {
        self.0.iter().find(|(start, end, _)| *start <= old && old <= *end).map_or(old, |(start, _, new)| new + old - start)
    }

    fn end(&self, old: usize) -> usize {
        self.0.iter().rev().find(|(start, end, _)| *start <= old && old <= *end).map_or(old, |(start, _, new)| new + old - start)
    }
}

fn moved_by(primitive: &Primitive, by: Point<ScaledPixels>) -> Primitive {
    let mut primitive = primitive.clone();
    let shift = |bounds: &mut Bounds<ScaledPixels>| bounds.origin = bounds.origin + by;
    match &mut primitive {
        Primitive::Shadow(shadow) => {
            shift(&mut shadow.bounds);
            shift(&mut shadow.shape_bounds);
        }
        Primitive::Quad(quad) => shift(&mut quad.bounds),
        Primitive::Underline(underline) => shift(&mut underline.bounds),
        Primitive::MonochromeSprite(sprite) => shift(&mut sprite.bounds),
        Primitive::SubpixelSprite(sprite) => shift(&mut sprite.bounds),
        Primitive::PolychromeSprite(sprite) => shift(&mut sprite.bounds),
        Primitive::Path(_) | Primitive::Surface(_) | Primitive::NativeView(_) => {}
    }
    primitive
}

fn scaled(by: Point<Pixels>, scale_factor: f32) -> Point<ScaledPixels> {
    Point { x: ScaledPixels(by.x.0 * scale_factor), y: ScaledPixels(by.y.0 * scale_factor) }
}

/// Notes the largest offset of the scroll area being prepainted.
pub(crate) fn clamped(window: &Window, max: Point<Pixels>) {
    with_cache(window.handle.window_id(), |cache| cache.scroll.max = Some(max));
}

/// Runs the prepaint of a scroll area's children, noting where they sit.
pub(crate) fn area<R>(window: &mut Window, offset: Option<&Rc<RefCell<Point<Pixels>>>>, f: impl FnOnce(&mut Window) -> R) -> R {
    let Some(offset) = offset else {
        return f(window);
    };
    let id = window.handle.window_id();
    let start = window.prepaint_index();
    let mask = window.content_mask().bounds;
    let view = window.current_view();
    let at = *offset.borrow();
    let index = with_cache(id, |cache| {
        let max = cache.scroll.max.take()?;
        if !cache.scroll.on() {
            return None;
        }
        let frame = cache.frame;
        cache.scroll.areas.push(Area {
            key: offset.as_ptr() as usize,
            offset: Rc::downgrade(offset),
            view,
            frame,
            mask,
            at,
            max,
            reused: false,
            prepaint: start.clone()..start,
            paint: None,
            holes: Vec::new(),
        });
        let index = cache.scroll.areas.len() - 1;
        cache.scroll.stack.push(index);
        Some(index)
    });
    let result = f(window);
    if let Some(index) = index {
        let end = window.prepaint_index();
        with_cache(id, |cache| {
            cache.scroll.stack.pop();
            cache.scroll.areas[index].prepaint.end = end;
        });
    }
    result
}

/// Runs the paint of a scroll area's children, noting where they sit.
pub(crate) fn area_paint<R>(window: &mut Window, offset: Option<&Rc<RefCell<Point<Pixels>>>>, f: impl FnOnce(&mut Window) -> R) -> R {
    let Some(offset) = offset else {
        return f(window);
    };
    let id = window.handle.window_id();
    let key = offset.as_ptr() as usize;
    let index = with_cache(id, |cache| {
        let frame = cache.frame;
        cache.scroll.areas.iter().position(|area| area.key == key && area.frame == frame && !area.reused && area.paint.is_none())
    });
    let start = paint_index(window);
    let result = f(window);
    if let Some(index) = index {
        let end = paint_index(window);
        with_cache(id, |cache| cache.scroll.areas[index].paint = Some(start..end));
    }
    result
}

/// Takes a scroll of an area of `view` to `offset` without rendering the
/// view, when the view drew the area in the frame on screen.
pub(crate) fn scrolled(window: &mut Window, view: EntityId, offset: &Point<Pixels>) -> bool {
    let key = offset as *const Point<Pixels> as usize;
    let taken = with_cache(window.handle.window_id(), |cache| {
        let frame = cache.frame;
        let drawn = cache.scroll.on()
            && cache.scroll.areas.iter().any(|area| {
                area.key == key && area.view == view && area.frame == frame && area.paint.is_some() && area.offset.strong_count() > 0
            });
        if drawn {
            cache.scroll.scrolled.insert(view);
        }
        drawn
    });
    if !taken {
        return false;
    }
    let around: Vec<EntityId> = window.rendered_frame.dispatch_tree.view_path_reversed(view).skip(1).collect();
    window.dirty_views.extend(around);
    window.invalidator.set_dirty(true);
    window.platform_window.schedule_frame();
    window.invalidator.wake_platform();
    true
}

/// Whether a cached view can draw its frame before, moving its scrolled areas.
pub(crate) fn view_reusable(window: &mut Window, view: EntityId, prepaint: &Range<PrepaintStateIndex>, paint: &Range<PaintIndex>) -> bool {
    let id = window.handle.window_id();
    if !with_cache(id, |cache| cache.scroll.scrolled.remove(&view)) {
        return true;
    }
    if window.a11y.is_active() || with_cache(id, |cache| super::live(cache)) {
        return false;
    }
    let scale_factor = window.scale_factor();
    let plan = with_cache(id, |cache| plan(cache, window, view, prepaint, paint, scale_factor));
    match plan {
        Err(()) => false,
        Ok(plan) => {
            with_cache(id, |cache| {
                cache.scroll.take_plan(view, false);
                cache.scroll.plans.extend(plan);
            });
            true
        }
    }
}

fn plan(
    cache: &Cache,
    window: &Window,
    view: EntityId,
    prepaint: &Range<PrepaintStateIndex>,
    paint: &Range<PaintIndex>,
    scale_factor: f32,
) -> Result<Option<Plan>, ()> {
    let frame = cache.frame;
    let mut areas = Vec::new();
    for (index, area) in cache.scroll.areas.iter().enumerate() {
        if area.view != view || area.frame + 1 != frame || area.paint.is_none() {
            continue;
        }
        let Some(offset) = area.offset.upgrade() else {
            continue;
        };
        let now = *offset.borrow();
        if now == area.at {
            continue;
        }
        if now.x != area.at.x || now.y > px(0.) || now.y < -area.max.y {
            return Err(());
        }
        areas.push((index, now - area.at));
    }
    if areas.is_empty() {
        return Ok(None);
    }
    if prepaint.start.deferred_draws_index != prepaint.end.deferred_draws_index {
        return Err(());
    }
    let mut rows = Vec::new();
    for (&key, entry) in &cache.entries {
        let Some(drawn) = entry.drawn.as_ref().filter(|drawn| drawn.frame + 1 == frame) else {
            continue;
        };
        let Some(&(index, delta)) = areas.iter().find(|(index, _)| drawn.area == Some(cache.scroll.areas[*index].key)) else {
            continue;
        };
        let area = &cache.scroll.areas[index];
        let (Some(captured), Some(painted)) = (entry.captured.clone(), drawn.paint.clone()) else {
            return Err(());
        };
        let usable = captured.replayable
            && captured.scale_factor == scale_factor
            && !captured.entities.iter().any(|entity| cache.notified_before.contains(entity))
            && within(drawn.prepaint.start.hitboxes_index, drawn.prepaint.end.hitboxes_index, &(area.prepaint.start.hitboxes_index..area.prepaint.end.hitboxes_index))
            && within(
                drawn.prepaint.start.dispatch_tree_index,
                drawn.prepaint.end.dispatch_tree_index,
                &(area.prepaint.start.dispatch_tree_index..area.prepaint.end.dispatch_tree_index),
            )
            && within(painted.start.scene_index, painted.end.scene_index, &(paint.start.scene_index..paint.end.scene_index));
        if !usable {
            return Err(());
        }
        let origin = drawn.origin + delta;
        let (by, by_scaled) = shift_by(scale_factor, origin - captured.origin);
        rows.push(Row {
            key,
            origin,
            by,
            by_scaled,
            mask: area.mask,
            captured,
            prepaint: drawn.prepaint.clone(),
            paint: painted,
            hitboxes: 0..0,
            scene: 0..0,
        });
    }
    let mut rows = outermost(rows)?;
    for &(index, delta) in &areas {
        let area = &cache.scroll.areas[index];
        if !covered(area, &rows, delta) || !clean(area, &rows, window) {
            return Err(());
        }
    }
    rows.sort_by_key(|row| (row.prepaint.start.hitboxes_index, row.prepaint.start.dispatch_tree_index));
    let followers = cache
        .scroll
        .followers
        .iter()
        .enumerate()
        .filter(|(_, follower)| {
            follower.view == view && follower.frame + 1 == frame && within(follower.scene.start, follower.scene.end, &(paint.start.scene_index..paint.end.scene_index))
        })
        .map(|(index, follower)| (index, (follower.position)() - follower.at))
        .collect();
    Ok(Some(Plan { view, areas, rows, followers, painting: false }))
}

/// The subtrees not drawn inside another one, which move it along.
fn outermost(mut rows: Vec<Row>) -> Result<Vec<Row>, ()> {
    rows.sort_by_key(|row| (row.prepaint.start.dispatch_tree_index, std::cmp::Reverse(row.prepaint.end.dispatch_tree_index)));
    let mut kept: Vec<Row> = Vec::with_capacity(rows.len());
    for row in rows {
        if let Some(outer) = kept.last() {
            let dispatch = outer.prepaint.start.dispatch_tree_index..outer.prepaint.end.dispatch_tree_index;
            if within(row.prepaint.start.dispatch_tree_index, row.prepaint.end.dispatch_tree_index, &dispatch) {
                continue;
            }
            if row.prepaint.start.dispatch_tree_index < dispatch.end
                || row.prepaint.start.hitboxes_index < outer.prepaint.end.hitboxes_index
                || row.paint.start.scene_index < outer.paint.end.scene_index
            {
                return Err(());
            }
        }
        kept.push(row);
    }
    Ok(kept)
}

/// Whether the area's subtrees, moved by `delta`, hold all that shows in it:
/// what they drew leaves no gap, and no row left undrawn in the frame before
/// moves into view.
fn covered(area: &Area, rows: &[Row], delta: Point<Pixels>) -> bool {
    if area.holes.iter().any(|hole| Bounds { origin: hole.origin + delta, size: hole.size }.intersects(&area.mask)) {
        return false;
    }
    let mut spans: Vec<(Pixels, Pixels)> = rows
        .iter()
        .filter(|row| row.mask == area.mask && within_area(area, row))
        .map(|row| {
            let covered = row.captured.covered;
            if covered.left() > area.mask.left() || covered.right() < area.mask.right() {
                return (px(f32::MAX), px(f32::MAX));
            }
            (covered.top() + row.by.y, covered.bottom() + row.by.y)
        })
        .collect();
    spans.sort_by(|a, b| a.0.0.total_cmp(&b.0.0));
    let mut reached = area.mask.top();
    for (top, bottom) in spans {
        if bottom <= reached || top >= area.mask.bottom() {
            continue;
        }
        if top > reached + px(0.5) {
            return false;
        }
        reached = reached.max(bottom);
    }
    reached + px(0.5) >= area.mask.bottom()
}

/// Notes that a row of the scroll area being drawn was left undrawn at
/// `bounds`, so a replay that would bring it into view draws live instead.
/// Replays move an area by less than its height, so a row two heights away
/// is not noted.
pub(crate) fn hole(window: &Window, bounds: Bounds<Pixels>) {
    let mask = window.content_mask().bounds;
    if !bounds.intersects(&mask.dilate(mask.size.height + mask.size.height)) {
        return;
    }
    with_cache(window.handle.window_id(), |cache| {
        if let Some(&index) = cache.scroll.stack.last() {
            cache.scroll.areas[index].holes.push(bounds);
        }
    });
}

fn within_area(area: &Area, row: &Row) -> bool {
    within(row.prepaint.start.hitboxes_index, row.prepaint.end.hitboxes_index, &(area.prepaint.start.hitboxes_index..area.prepaint.end.hitboxes_index))
}

/// Whether the area holds nothing but its subtrees: no paint of its own that
/// would have to move, and hitboxes clipped by the area alone.
fn clean(area: &Area, rows: &[Row], window: &Window) -> bool {
    let Some(paint) = area.paint.as_ref() else {
        return false;
    };
    if paint.start.input_handlers_index != paint.end.input_handlers_index
        || area.prepaint.start.deferred_draws_index != area.prepaint.end.deferred_draws_index
    {
        return false;
    }
    let mut own: Vec<&Row> = rows.iter().filter(|row| within_area(area, row)).collect();
    own.sort_by_key(|row| row.paint.start.scene_index);
    let operations = &window.rendered_frame.scene.paint_operations;
    let mut at = paint.start.scene_index;
    for row in own.iter().map(|row| row.paint.start.scene_index..row.paint.end.scene_index).chain([paint.end.scene_index..paint.end.scene_index]) {
        if operations[at..row.start.max(at)].iter().any(|operation| matches!(operation, PaintOperation::Primitive(_))) {
            return false;
        }
        at = at.max(row.end);
    }
    own.sort_by_key(|row| row.prepaint.start.hitboxes_index);
    let hitboxes = &window.rendered_frame.hitboxes;
    let mut at = area.prepaint.start.hitboxes_index;
    for row in own
        .iter()
        .map(|row| row.prepaint.start.hitboxes_index..row.prepaint.end.hitboxes_index)
        .chain([area.prepaint.end.hitboxes_index..area.prepaint.end.hitboxes_index])
    {
        if hitboxes[at..row.start.max(at)].iter().any(|hitbox| hitbox.content_mask.bounds != area.mask) {
            return false;
        }
        at = at.max(row.end);
    }
    true
}

/// Prepaints a cached view from the frame before, moving its scrolled areas
/// when [`view_reusable`] planned that.
pub(crate) fn reuse_view_prepaint(window: &mut Window, view: EntityId, range: Range<PrepaintStateIndex>, cx: &mut App) {
    let id = window.handle.window_id();
    let plan = with_cache(id, |cache| cache.scroll.take_plan(view, false));
    let Some(mut plan) = plan else {
        window.reuse_prepaint(range);
        return;
    };
    let start = window.prepaint_index();
    let moved: Vec<(Range<usize>, Point<Pixels>)> = with_cache(id, |cache| {
        plan.areas
            .iter()
            .map(|&(index, delta)| {
                let area = &cache.scroll.areas[index];
                (area.prepaint.start.hitboxes_index..area.prepaint.end.hitboxes_index, delta)
            })
            .collect()
    });
    let window_ref = &mut *window;
    window_ref.next_frame.tooltip_requests.extend(
        window_ref.rendered_frame.tooltip_requests[range.start.tooltips_index..range.end.tooltips_index]
            .iter_mut()
            .map(|request| request.take()),
    );
    window_ref.next_frame.accessed_element_states.extend(
        window_ref.rendered_frame.accessed_element_states
            [range.start.accessed_element_states_index..range.end.accessed_element_states_index]
            .iter()
            .map(|(id, type_id)| (id.clone(), *type_id)),
    );
    window_ref.text_system.reuse_layouts(range.start.line_layout_index.clone()..range.end.line_layout_index.clone());
    let reused = window_ref.next_frame.dispatch_tree.reuse_subtree(
        range.start.dispatch_tree_index..range.end.dispatch_tree_index,
        &mut window_ref.rendered_frame.dispatch_tree,
        window_ref.focus,
    );
    if reused.contains_focus() {
        window_ref.next_frame.focus = window_ref.focus;
    }
    let mut segments = Segments::default();
    let copy = |window: &mut Window, from: Range<usize>, segments: &mut Segments| {
        segments.0.push((from.start, from.end, window.next_frame.hitboxes.len()));
        for index in from {
            let mut hitbox = window.rendered_frame.hitboxes[index].clone();
            if let Some((_, delta)) = moved.iter().find(|(area, _)| area.contains(&index)) {
                hitbox.bounds.origin = hitbox.bounds.origin + *delta;
            }
            window.next_frame.hitboxes.push(hitbox);
        }
    };
    let mut at = range.start.hitboxes_index;
    for row in &mut plan.rows {
        copy(window, at..row.prepaint.start.hitboxes_index, &mut segments);
        let first = window.next_frame.hitboxes.len();
        let mask = row.mask;
        let by = row.by;
        window.next_frame.hitboxes.extend(row.captured.hitboxes.iter().filter_map(|hitbox| {
            let mut hitbox = hitbox.clone();
            hitbox.bounds.origin = hitbox.bounds.origin + by;
            hitbox.content_mask.bounds = Bounds { origin: hitbox.content_mask.bounds.origin + by, ..hitbox.content_mask.bounds }.intersect(&mask);
            (!hitbox.bounds.intersect(&hitbox.content_mask.bounds).is_empty()).then_some(hitbox)
        }));
        row.hitboxes = first..window.next_frame.hitboxes.len();
        at = row.prepaint.end.hitboxes_index;
    }
    copy(window, at..range.end.hitboxes_index, &mut segments);
    let map = |index: &PrepaintStateIndex, hitboxes: usize| PrepaintStateIndex {
        hitboxes_index: hitboxes,
        tooltips_index: index.tooltips_index - range.start.tooltips_index + start.tooltips_index,
        deferred_draws_index: index.deferred_draws_index - range.start.deferred_draws_index + start.deferred_draws_index,
        dispatch_tree_index: index.dispatch_tree_index - range.start.dispatch_tree_index + start.dispatch_tree_index,
        accessed_element_states_index: index.accessed_element_states_index - range.start.accessed_element_states_index
            + start.accessed_element_states_index,
        line_layout_index: Default::default(),
    };
    let rows = plan.rows.len() as u64;
    with_cache(id, |cache| {
        let frame = cache.frame;
        for row in &plan.rows {
            cache.seen.insert(row.key);
            if let Some(entry) = cache.entries.get_mut(&row.key) {
                let area = entry.drawn.as_ref().and_then(|drawn| drawn.area);
                entry.replaying = Some(row.paint.clone());
                entry.drawn = Some(Drawn {
                    frame,
                    moved: None,
                    replayed: true,
                    origin: row.origin,
                    prepaint: map(&row.prepaint.start, row.hitboxes.start)..map(&row.prepaint.end, row.hitboxes.end),
                    paint: None,
                    area,
                });
            }
        }
        for &(index, delta) in &plan.areas {
            let area = &mut cache.scroll.areas[index];
            area.prepaint = map(&area.prepaint.start, segments.start(area.prepaint.start.hitboxes_index))
                ..map(&area.prepaint.end, segments.end(area.prepaint.end.hitboxes_index));
            area.at = area.at + delta;
            area.frame = frame;
            area.reused = true;
            for hole in &mut area.holes {
                hole.origin = hole.origin + delta;
            }
        }
        cache.stats.replayed += rows;
        cache.scroll.views += 1;
        cache.replayed_in = Some(frame);
        plan.painting = true;
        cache.scroll.plans.push(plan);
    });
    window.raster_settle_later(true, cx);
}

/// The paint half of [`reuse_view_prepaint`].
pub(crate) fn reuse_view_paint(window: &mut Window, view: EntityId, range: Range<PaintIndex>) {
    let id = window.handle.window_id();
    let plan = with_cache(id, |cache| cache.scroll.take_plan(view, true));
    let Some(mut plan) = plan else {
        window.reuse_paint(range);
        return;
    };
    let start = window.paint_index();
    let base = with_cache(id, |cache| cache.scene_base);
    let scale_factor = window.scale_factor();
    let window_ref = &mut *window;
    #[cfg(any(test, feature = "test-support"))]
    for (selector, bounds) in &window_ref.rendered_frame.debug_bounds_records[range.start.debug_bounds_index..range.end.debug_bounds_index] {
        window_ref.next_frame.record_debug_bounds(selector.clone(), *bounds);
    }
    window_ref.next_frame.cursor_styles.extend(
        window_ref.rendered_frame.cursor_styles[range.start.cursor_styles_index..range.end.cursor_styles_index].iter().cloned(),
    );
    window_ref.next_frame.input_handlers.extend(
        window_ref.rendered_frame.input_handlers[range.start.input_handlers_index..range.end.input_handlers_index]
            .iter_mut()
            .map(|handler| handler.take()),
    );
    window_ref.next_frame.mouse_listeners.extend(
        window_ref.rendered_frame.mouse_listeners[range.start.mouse_listeners_index..range.end.mouse_listeners_index]
            .iter_mut()
            .map(|listener| listener.take()),
    );
    window_ref.next_frame.mouse_observers.extend(
        window_ref.rendered_frame.mouse_observers[range.start.mouse_observers_index..range.end.mouse_observers_index]
            .iter_mut()
            .map(|observer| observer.take()),
    );
    for row in &plan.rows {
        let listener = |index: &PaintIndex| index.mouse_listeners_index - range.start.mouse_listeners_index + start.mouse_listeners_index;
        let observer = |index: &PaintIndex| index.mouse_observers_index - range.start.mouse_observers_index + start.mouse_observers_index;
        let (listeners, observers) = (listener(&row.paint.start)..listener(&row.paint.end), observer(&row.paint.start)..observer(&row.paint.end));
        super::follow(window_ref, row.key, listeners, observers, row.by);
    }
    window_ref.next_frame.accessed_element_states.extend(
        window_ref.rendered_frame.accessed_element_states
            [range.start.accessed_element_states_index..range.end.accessed_element_states_index]
            .iter()
            .map(|(id, type_id)| (id.clone(), *type_id)),
    );
    window_ref
        .next_frame
        .tab_stops
        .replay(&window_ref.rendered_frame.tab_stops.insertion_history[range.start.tab_handle_index..range.end.tab_handle_index]);
    window_ref.text_system.reuse_layouts(range.start.line_layout_index.clone()..range.end.line_layout_index.clone());
    let followers: Vec<(Range<usize>, Point<ScaledPixels>)> = with_cache(id, |cache| {
        let mut followers: Vec<_> = plan
            .followers
            .iter()
            .map(|&(index, delta)| (cache.scroll.followers[index].scene.clone(), scaled(delta, scale_factor)))
            .collect();
        followers.sort_by_key(|(scene, _)| scene.start);
        followers
    });
    let mut segments = Segments::default();
    let copy = |window: &mut Window, from: Range<usize>, segments: &mut Segments| {
        segments.0.push((from.start, from.end, base + window.next_frame.scene.len()));
        let mut at = from.start;
        for (scene, by) in followers.iter().filter(|(scene, _)| from.start <= scene.start && scene.end <= from.end) {
            window.next_frame.scene.replay(at..scene.start, &window.rendered_frame.scene);
            for operation in &window.rendered_frame.scene.paint_operations[scene.clone()] {
                match operation {
                    PaintOperation::Primitive(primitive) => window.next_frame.scene.insert_primitive(moved_by(primitive, *by)),
                    PaintOperation::StartLayer => window.next_frame.scene.push_layer(),
                    PaintOperation::EndLayer => window.next_frame.scene.pop_layer(),
                }
            }
            at = scene.end;
        }
        window.next_frame.scene.replay(at..from.end, &window.rendered_frame.scene);
    };
    plan.rows.sort_by_key(|row| row.paint.start.scene_index);
    let mut at = range.start.scene_index;
    for row in &mut plan.rows {
        copy(window, at..row.paint.start.scene_index, &mut segments);
        let first = base + window.next_frame.scene.len();
        let to = ContentMask { bounds: row.mask }.scale(scale_factor).bounds;
        insert(&mut window.next_frame.scene, &row.captured.operations, row.by_scaled, &to);
        row.scene = first..base + window.next_frame.scene.len();
        at = row.paint.end.scene_index;
    }
    copy(window, at..range.end.scene_index, &mut segments);
    let map = |index: &PaintIndex, scene: usize| PaintIndex {
        scene_index: scene,
        #[cfg(any(test, feature = "test-support"))]
        debug_bounds_index: index.debug_bounds_index - range.start.debug_bounds_index + start.debug_bounds_index,
        mouse_listeners_index: index.mouse_listeners_index - range.start.mouse_listeners_index + start.mouse_listeners_index,
        mouse_observers_index: index.mouse_observers_index - range.start.mouse_observers_index + start.mouse_observers_index,
        input_handlers_index: index.input_handlers_index - range.start.input_handlers_index + start.input_handlers_index,
        cursor_styles_index: index.cursor_styles_index - range.start.cursor_styles_index + start.cursor_styles_index,
        accessed_element_states_index: index.accessed_element_states_index - range.start.accessed_element_states_index
            + start.accessed_element_states_index,
        tab_handle_index: index.tab_handle_index - range.start.tab_handle_index + start.tab_handle_index,
        line_layout_index: Default::default(),
    };
    with_cache(id, |cache| {
        let frame = cache.frame;
        for row in &plan.rows {
            if let Some(entry) = cache.entries.get_mut(&row.key) {
                entry.replaying = None;
                if let Some(drawn) = entry.drawn.as_mut() {
                    drawn.paint = Some(map(&row.paint.start, row.scene.start)..map(&row.paint.end, row.scene.end));
                }
            }
        }
        for &(index, _) in &plan.areas {
            let area = &mut cache.scroll.areas[index];
            area.reused = false;
            area.paint = area
                .paint
                .take()
                .map(|paint| map(&paint.start, segments.start(paint.start.scene_index))..map(&paint.end, segments.end(paint.end.scene_index)));
        }
        for &(index, delta) in &plan.followers {
            let follower = &mut cache.scroll.followers[index];
            follower.scene = segments.start(follower.scene.start)..segments.end(follower.scene.end);
            follower.at = follower.at + delta;
            follower.frame = frame;
        }
    });
}

/// Follows a cached view's replay of the frame before, the way
/// [`super::reused_prepaint`] does for subtrees.
pub(super) fn reused_prepaint(cache: &mut Cache, old: &Range<PrepaintStateIndex>, new: &PrepaintStateIndex) {
    let frame = cache.frame;
    for area in &mut cache.scroll.areas {
        let r = &area.prepaint;
        if area.frame + 1 != frame
            || !within(r.start.hitboxes_index, r.end.hitboxes_index, &(old.start.hitboxes_index..old.end.hitboxes_index))
            || !within(
                r.start.dispatch_tree_index,
                r.end.dispatch_tree_index,
                &(old.start.dispatch_tree_index..old.end.dispatch_tree_index),
            )
        {
            continue;
        }
        let shift = |index: &PrepaintStateIndex| PrepaintStateIndex {
            hitboxes_index: index.hitboxes_index - old.start.hitboxes_index + new.hitboxes_index,
            tooltips_index: index.tooltips_index - old.start.tooltips_index + new.tooltips_index,
            deferred_draws_index: index.deferred_draws_index - old.start.deferred_draws_index + new.deferred_draws_index,
            dispatch_tree_index: index.dispatch_tree_index - old.start.dispatch_tree_index + new.dispatch_tree_index,
            accessed_element_states_index: index.accessed_element_states_index - old.start.accessed_element_states_index
                + new.accessed_element_states_index,
            line_layout_index: Default::default(),
        };
        area.prepaint = shift(&r.start)..shift(&r.end);
        area.frame = frame;
        area.reused = true;
    }
}

/// The paint half of [`reused_prepaint`].
pub(super) fn reused_paint(cache: &mut Cache, old: &Range<PaintIndex>, new: &PaintIndex) {
    let frame = cache.frame;
    let scene = old.start.scene_index..old.end.scene_index;
    let shift = |index: usize| index - old.start.scene_index + new.scene_index;
    for area in &mut cache.scroll.areas {
        if !area.reused || area.frame != frame {
            continue;
        }
        let Some(paint) = area.paint.as_ref().filter(|paint| within(paint.start.scene_index, paint.end.scene_index, &scene)) else {
            continue;
        };
        area.paint = Some(super::shifted_paint(&paint.start, old, new)..super::shifted_paint(&paint.end, old, new));
        area.reused = false;
    }
    for follower in &mut cache.scroll.followers {
        if follower.frame + 1 == frame && within(follower.scene.start, follower.scene.end, &scene) {
            follower.scene = shift(follower.scene.start)..shift(follower.scene.end);
            follower.frame = frame;
        }
    }
}

impl App {
    /// Whether a scroll of an area `view` drew redraws without notifying it.
    pub fn raster_scrolls(&self, view: EntityId) -> bool {
        CACHES.with_borrow(|caches| {
            caches.values().any(|cache| {
                cache.scroll.on() && cache.scroll.areas.iter().any(|area| area.view == view && area.frame == cache.frame && area.paint.is_some())
            })
        })
    }
}

impl Window {
    /// Notes that a row of the scroll area being drawn was left undrawn at
    /// `bounds`: its scroll replays only while the row stays out of view.
    pub fn raster_hole(&self, bounds: Bounds<Pixels>) {
        hole(self, bounds);
    }

    /// Sets what tells whether views whose scroll areas moved draw their frame
    /// before; asked on every scroll.
    pub fn raster_scroll_replay(&self, on: fn() -> bool) {
        with_cache(self.handle.window_id(), |cache| cache.scroll.on = Some(on));
    }

    /// Starts painting a part at `position()`, which a replay of the view
    /// moves along with that position, until [`Window::raster_follow_end`].
    pub fn raster_follow_start(&mut self, position: Rc<dyn Fn() -> Point<Pixels>>) {
        let start = paint_index(self).scene_index;
        with_cache(self.handle.window_id(), |cache| cache.scroll.following.push((position(), position, start)));
    }

    /// Ends the part [`Window::raster_follow_start`] started.
    pub fn raster_follow_end(&mut self) {
        let end = paint_index(self).scene_index;
        let view = self.current_view();
        with_cache(self.handle.window_id(), |cache| {
            let frame = cache.frame;
            if let Some((at, position, start)) = cache.scroll.following.pop()
                && cache.scroll.on()
            {
                cache.scroll.followers.push(Follower { view, frame, at, position, scene: start..end });
            }
        });
    }

    /// Views drawn from their frame before with moved scroll areas, since the last call.
    pub fn raster_scroll_views(&self) -> u64 {
        with_cache(self.handle.window_id(), |cache| std::mem::take(&mut cache.scroll.views))
    }
}
