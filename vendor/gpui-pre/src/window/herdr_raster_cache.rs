//! HERDR: RASTER-CACHE: lets a host draw a subtree it drew in the frame before
//! again at another origin, without running the subtree's prepaint and paint.
//!
//! A subtree drawn by [`Window::raster_capture_prepaint`] and
//! [`Window::raster_capture_paint`] keeps its hitboxes and paint operations at
//! the origin it was drawn at, unclipped by the masks around it. The next
//! frame, [`Window::raster_replay_prepaint`] and [`Window::raster_replay_paint`]
//! move them to the subtree's new origin and clip them by the masks there.
//! Listeners, cursors, tab stops, key dispatch nodes and text layouts move over
//! from the frame before the way a cached view's do. Listeners still hold the
//! geometry of the frame they were drawn in, so any pointer input but a wheel
//! on a frame with replayed subtrees first draws a live frame.
//!
//! Subtrees replay while they move: from a frame that drew one at another
//! origin until [`SETTLE`] passes without one. Then the views that replayed
//! draw again, live. A subtree that used an entity notified since, asked for a
//! frame, deferred a draw, took text input or painted a path, surface, native
//! view or animated sprite never replays, and nothing replays while assistive
//! technology reads the window.
//!
//! [`scroll`] goes one step further: a view whose scroll areas moved, and
//! nothing else, draws its frame before with those subtrees moved.

pub(crate) mod scroll;

mod listeners;

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    hash::{DefaultHasher, Hash as _, Hasher as _},
    ops::Range,
    rc::Rc,
    time::{Duration, Instant},
};

use crate::{
    App, Bounds, ContentMask, EntityId, Hitbox, MouseMoveEvent, Pixels, PlatformInput, Point, Primitive,
    ScaledPixels, Scene, Size, TransformationMatrix, Window, WindowId, px,
    scene::PaintOperation,
};

use super::{PaintIndex, PrepaintStateIndex};

/// How far past its own bounds a subtree's paint is kept, for shadows and
/// other overflow.
const OVERFLOW: Pixels = px(64.);

/// How long after the last move subtrees still replay before they draw live.
const SETTLE: Duration = Duration::from_millis(150);

struct Captured {
    origin: Point<Pixels>,
    size: Size<Pixels>,
    scale_factor: f32,
    inherited: u64,
    covered: Bounds<Pixels>,
    hitboxes: Vec<Hitbox>,
    operations: Vec<PaintOperation>,
    entities: Vec<EntityId>,
    replayable: bool,
}

struct Drawn {
    frame: u64,
    moved: Option<u64>,
    replayed: bool,
    origin: Point<Pixels>,
    prepaint: Range<PrepaintStateIndex>,
    paint: Option<Range<PaintIndex>>,
    area: Option<usize>,
}

#[derive(Default)]
struct Entry {
    captured: Option<Rc<Captured>>,
    drawn: Option<Drawn>,
    pending: Option<Captured>,
    replaying: Option<Range<PaintIndex>>,
    shift: Option<listeners::Shift>,
}

#[derive(Default)]
struct Cache {
    frame: u64,
    entries: HashMap<u64, Entry>,
    seen: HashSet<u64>,
    notified: HashSet<EntityId>,
    notified_before: HashSet<EntityId>,
    replayed_in: Option<u64>,
    hovering: bool,
    live: u64,
    moved_at: Option<Instant>,
    settling: HashSet<EntityId>,
    stats: Stats,
    scroll: scroll::State,
    scene_base: usize,
}

/// What the cache did, for a host's trace.
#[derive(Clone, Copy, Debug, Default)]
pub struct RasterStats {
    /// Subtrees replayed.
    pub replayed: u64,
    /// Subtrees drawn live and kept.
    pub captured: u64,
    /// Subtrees drawn live that can never replay.
    pub refused: u64,
    /// Subtrees kept now.
    pub entries: usize,
    /// Paint operations kept now.
    pub operations: usize,
    /// Views drawn from their frame before with moved scroll areas.
    pub views: u64,
}

type Stats = RasterStats;

thread_local! {
    static CACHES: RefCell<HashMap<WindowId, Cache>> = RefCell::new(HashMap::new());
}

fn with_cache<R>(window: WindowId, f: impl FnOnce(&mut Cache) -> R) -> R {
    CACHES.with_borrow_mut(|caches| f(caches.entry(window).or_default()))
}

/// Notes that `entity` changed, so subtrees that used it draw live again.
pub(crate) fn notified(entity: EntityId) {
    CACHES.with_borrow_mut(|caches| {
        for cache in caches.values_mut().filter(|cache| cache.notified.len() < 100_000) {
            cache.notified.insert(entity);
            if cache.hovering {
                cache.moved_at = None;
                cache.live = cache.frame + 1;
            }
        }
    });
}

/// Where this window's next paint operation lands in the frame's scene, also
/// while a capture paints into a scene of its own.
fn paint_index(window: &Window) -> PaintIndex {
    let mut index = window.paint_index();
    index.scene_index += with_cache(window.handle.window_id(), |cache| cache.scene_base);
    index
}

fn within(start: usize, end: usize, outer: &Range<usize>) -> bool {
    outer.start <= start && end <= outer.end
}

/// Follows a cached view's replay of the frame before: subtrees drawn inside
/// it now sit at other positions of this frame's lists.
pub(crate) fn reused_prepaint(window: &Window, old: &Range<PrepaintStateIndex>, new: &PrepaintStateIndex) {
    with_cache(window.handle.window_id(), |cache| {
        let frame = cache.frame;
        for entry in cache.entries.values_mut() {
            let Some(drawn) = entry.drawn.as_mut().filter(|drawn| drawn.frame + 1 == frame) else {
                continue;
            };
            let r = &drawn.prepaint;
            let inside = within(r.start.hitboxes_index, r.end.hitboxes_index, &(old.start.hitboxes_index..old.end.hitboxes_index))
                && within(r.start.tooltips_index, r.end.tooltips_index, &(old.start.tooltips_index..old.end.tooltips_index))
                && within(r.start.deferred_draws_index, r.end.deferred_draws_index, &(old.start.deferred_draws_index..old.end.deferred_draws_index))
                && within(r.start.dispatch_tree_index, r.end.dispatch_tree_index, &(old.start.dispatch_tree_index..old.end.dispatch_tree_index))
                && within(
                    r.start.accessed_element_states_index,
                    r.end.accessed_element_states_index,
                    &(old.start.accessed_element_states_index..old.end.accessed_element_states_index),
                );
            if !inside {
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
            drawn.prepaint = shift(&r.start)..shift(&r.end);
            drawn.moved = Some(frame);
        }
        scroll::reused_prepaint(cache, old, new);
    });
}

fn shifted_paint(index: &PaintIndex, old: &Range<PaintIndex>, new: &PaintIndex) -> PaintIndex {
    PaintIndex {
        scene_index: index.scene_index - old.start.scene_index + new.scene_index,
        #[cfg(any(test, feature = "test-support"))]
        debug_bounds_index: index.debug_bounds_index - old.start.debug_bounds_index + new.debug_bounds_index,
        mouse_listeners_index: index.mouse_listeners_index - old.start.mouse_listeners_index + new.mouse_listeners_index,
        mouse_observers_index: index.mouse_observers_index - old.start.mouse_observers_index + new.mouse_observers_index,
        input_handlers_index: index.input_handlers_index - old.start.input_handlers_index + new.input_handlers_index,
        cursor_styles_index: index.cursor_styles_index - old.start.cursor_styles_index + new.cursor_styles_index,
        accessed_element_states_index: index.accessed_element_states_index - old.start.accessed_element_states_index
            + new.accessed_element_states_index,
        tab_handle_index: index.tab_handle_index - old.start.tab_handle_index + new.tab_handle_index,
        line_layout_index: Default::default(),
    }
}

/// The paint half of [`reused_prepaint`].
pub(crate) fn reused_paint(window: &Window, old: &Range<PaintIndex>, new: &PaintIndex) {
    with_cache(window.handle.window_id(), |cache| {
        let new = &PaintIndex { scene_index: new.scene_index + cache.scene_base, ..new.clone() };
        let frame = cache.frame;
        let mut replayed = false;
        for entry in cache.entries.values_mut() {
            let Some(drawn) = entry.drawn.as_mut().filter(|drawn| drawn.moved == Some(frame)) else {
                continue;
            };
            let Some(r) = drawn.paint.as_ref() else {
                continue;
            };
            let inside = within(r.start.cursor_styles_index, r.end.cursor_styles_index, &(old.start.cursor_styles_index..old.end.cursor_styles_index))
                && within(r.start.input_handlers_index, r.end.input_handlers_index, &(old.start.input_handlers_index..old.end.input_handlers_index))
                && within(r.start.mouse_listeners_index, r.end.mouse_listeners_index, &(old.start.mouse_listeners_index..old.end.mouse_listeners_index))
                && within(r.start.mouse_observers_index, r.end.mouse_observers_index, &(old.start.mouse_observers_index..old.end.mouse_observers_index))
                && within(
                    r.start.accessed_element_states_index,
                    r.end.accessed_element_states_index,
                    &(old.start.accessed_element_states_index..old.end.accessed_element_states_index),
                )
                && within(r.start.tab_handle_index, r.end.tab_handle_index, &(old.start.tab_handle_index..old.end.tab_handle_index));
            if !inside {
                continue;
            }
            drawn.paint = Some(shifted_paint(&r.start, old, new)..shifted_paint(&r.end, old, new));
            drawn.frame = frame;
            if drawn.replayed {
                replayed = true;
            }
        }
        if replayed {
            cache.replayed_in = Some(frame);
        }
        scroll::reused_paint(cache, old, new);
    });
}

/// Draws a live frame before a press, touch, pinch or drop reaches a frame
/// with replayed subtrees, whose callbacks are those of the frame they were
/// drawn in. Their listeners see events where they were drawn, so a wheel, a
/// drag or a hover passes; a view a hover notifies (an element's hover state
/// changed) draws the next frame live, so a replayed row picks up its hover
/// style.
pub(crate) fn before_event(window: &mut Window, event: &PlatformInput, cx: &mut App) {
    let hover = matches!(
        event,
        PlatformInput::MouseMove(MouseMoveEvent { pressed_button: None, .. }) | PlatformInput::MouseExited(_)
    );
    let pointer = matches!(
        event,
        PlatformInput::MouseDown(_)
            | PlatformInput::MouseUp(_)
            | PlatformInput::MousePressure(_)
            | PlatformInput::Pinch(_)
            | PlatformInput::LongPress(_)
            | PlatformInput::Touch(_)
            | PlatformInput::FileDrop(_)
    );
    let replayed = with_cache(window.handle.window_id(), |cache| {
        let replayed = cache.replayed_in == Some(cache.frame);
        cache.hovering = hover && replayed;
        if replayed && pointer {
            cache.moved_at = None;
            cache.live = cache.frame + 1;
            cache.settling.clear();
        }
        replayed
    });
    if !replayed || !pointer {
        return;
    }
    window.refresh();
    window.draw(cx).clear(cx);
}

/// Forgets where subtrees and scroll areas drawn inside the capture of `key`
/// painted: the capture dropped what its clip hid, so those places moved.
fn forget_inside(cache: &mut Cache, key: u64, inside: &Range<usize>) {
    let frame = cache.frame;
    for (_, entry) in cache.entries.iter_mut().filter(|(other, _)| **other != key) {
        if let Some(drawn) = entry.drawn.as_mut().filter(|drawn| drawn.frame == frame)
            && drawn.paint.as_ref().is_some_and(|paint| inside.contains(&paint.start.scene_index))
        {
            drawn.paint = None;
            entry.captured = None;
        }
    }
    cache.scroll.forget_inside(frame, inside);
}

/// Whether this frame draws live: input reached the replayed frame before it.
fn live(cache: &Cache) -> bool {
    cache.live == cache.frame
}

/// Starts a frame: forgets what was not drawn in the frame before, and the
/// caches of windows that closed.
pub(crate) fn frame_started(window: &Window, cx: &App) {
    let id = window.handle.window_id();
    let windows = cx.windows();
    CACHES.with_borrow_mut(|caches| {
        if caches.len() > windows.len() {
            let open: HashSet<WindowId> = windows.iter().map(|handle| handle.window_id()).chain([id]).collect();
            caches.retain(|window, _| open.contains(window));
        }
    });
    with_cache(id, |cache| {
        cache.frame += 1;
        cache.hovering = false;
        let frame = cache.frame;
        cache.notified_before = std::mem::take(&mut cache.notified);
        cache.scene_base = 0;
        cache.seen.clear();
        cache.scroll.frame_started(frame);
        cache.entries.retain(|_, entry| {
            entry.pending = None;
            entry.replaying = None;
            entry.drawn.as_ref().is_some_and(|drawn| drawn.frame + 1 == frame && drawn.paint.is_some())
        });
    });
}

/// Has the listeners `key` carried into these ranges of the next frame see
/// events as where they were drawn, `by` away from where the subtree is now.
fn follow(window: &mut Window, key: u64, listeners: Range<usize>, observers: Range<usize>, by: Point<Pixels>) {
    let shift = with_cache(window.handle.window_id(), |cache| {
        let entry = cache.entries.get_mut(&key)?;
        let fresh = entry.shift.is_none();
        let shift = entry.shift.get_or_insert_with(Default::default);
        shift.set(by);
        fresh.then(|| shift.clone())
    });
    if let Some(shift) = shift {
        listeners::follow(window, listeners, observers, &shift);
    }
}

fn shift_by(scale_factor: f32, delta: Point<Pixels>) -> (Point<Pixels>, Point<ScaledPixels>) {
    let x = (delta.x.0 * scale_factor).round();
    let y = (delta.y.0 * scale_factor).round();
    (
        Point { x: px(x / scale_factor), y: px(y / scale_factor) },
        Point { x: ScaledPixels(x), y: ScaledPixels(y) },
    )
}

fn moved(bounds: Bounds<ScaledPixels>, by: Point<ScaledPixels>) -> Bounds<ScaledPixels> {
    Bounds { origin: bounds.origin + by, size: bounds.size }
}

fn clip(mask: &mut ContentMask<ScaledPixels>, by: Point<ScaledPixels>, to: &Bounds<ScaledPixels>) {
    mask.bounds = moved(mask.bounds, by).intersect(to);
}

fn shifted(primitive: &Primitive, by: Point<ScaledPixels>, to: &Bounds<ScaledPixels>) -> Primitive {
    let mut primitive = primitive.clone();
    match &mut primitive {
        Primitive::Shadow(shadow) => {
            shadow.bounds = moved(shadow.bounds, by);
            shadow.shape_bounds = moved(shadow.shape_bounds, by);
            clip(&mut shadow.content_mask, by, to);
        }
        Primitive::Quad(quad) => {
            quad.bounds = moved(quad.bounds, by);
            clip(&mut quad.content_mask, by, to);
        }
        Primitive::Underline(underline) => {
            underline.bounds = moved(underline.bounds, by);
            clip(&mut underline.content_mask, by, to);
        }
        Primitive::MonochromeSprite(sprite) => {
            sprite.bounds = moved(sprite.bounds, by);
            clip(&mut sprite.content_mask, by, to);
        }
        Primitive::SubpixelSprite(sprite) => {
            sprite.bounds = moved(sprite.bounds, by);
            clip(&mut sprite.content_mask, by, to);
        }
        Primitive::PolychromeSprite(sprite) => {
            sprite.bounds = moved(sprite.bounds, by);
            clip(&mut sprite.content_mask, by, to);
        }
        Primitive::Path(_) | Primitive::Surface(_) | Primitive::NativeView(_) => {}
    }
    primitive
}

fn copy(operation: &PaintOperation) -> PaintOperation {
    match operation {
        PaintOperation::Primitive(primitive) => PaintOperation::Primitive(primitive.clone()),
        PaintOperation::StartLayer => PaintOperation::StartLayer,
        PaintOperation::EndLayer => PaintOperation::EndLayer,
    }
}

fn without_empty_layers(operations: Vec<PaintOperation>) -> Vec<PaintOperation> {
    let mut kept: Vec<PaintOperation> = Vec::with_capacity(operations.len());
    for operation in operations {
        if matches!(operation, PaintOperation::EndLayer) && matches!(kept.last(), Some(PaintOperation::StartLayer)) {
            kept.pop();
        } else {
            kept.push(operation);
        }
    }
    kept
}

/// Whether the capture's reach, rather than the subtree's own clipping, cut
/// off a part of `operation` that lies past the subtree and its [`OVERFLOW`],
/// which a replay checks: such a part, a badge far out, could go missing.
fn cut_at_reach(operation: &PaintOperation, captured: &Captured, scale_factor: f32) -> bool {
    let PaintOperation::Primitive(primitive) = operation else {
        return false;
    };
    let (bounds, mask) = (primitive.bounds(), &primitive.content_mask().bounds);
    let edge = |y: Pixels| y.0 * scale_factor;
    let (top, bottom) = (edge(captured.origin.y - OVERFLOW), edge(captured.origin.y + captured.size.height + OVERFLOW));
    let (reach_top, reach_bottom) = (edge(captured.covered.top()), edge(captured.covered.bottom()));
    (bounds.top().0 < top && bounds.top().0 < mask.top().0 - 0.5 && (mask.top().0 - reach_top).abs() < 1.)
        || (bounds.bottom().0 > bottom && bounds.bottom().0 > mask.bottom().0 + 0.5 && (mask.bottom().0 - reach_bottom).abs() < 1.)
}

fn movable(operation: &PaintOperation) -> bool {
    let unit = TransformationMatrix::unit();
    match operation {
        PaintOperation::Primitive(Primitive::Path(_) | Primitive::Surface(_) | Primitive::NativeView(_)) => false,
        PaintOperation::Primitive(Primitive::MonochromeSprite(sprite)) => {
            sprite.animation == crate::scene::SpriteAnimationId::NONE && sprite.transformation == unit
        }
        PaintOperation::Primitive(Primitive::SubpixelSprite(sprite)) => sprite.transformation == unit,
        _ => true,
    }
}

fn insert(scene: &mut Scene, operations: &[PaintOperation], by: Point<ScaledPixels>, to: &Bounds<ScaledPixels>) {
    for operation in operations {
        match operation {
            PaintOperation::Primitive(primitive) => scene.insert_primitive(shifted(primitive, by, to)),
            PaintOperation::StartLayer => scene.push_layer(),
            PaintOperation::EndLayer => scene.pop_layer(),
        }
    }
}

impl Window {
    /// The text styles and opacity a subtree inherits here that only its
    /// paint holds: color, decorations, background and alignment.
    fn raster_inherited(&self) -> u64 {
        let style = self.text_style();
        let mut hasher = DefaultHasher::new();
        format!(
            "{:?}{:?}{:?}{:?}{:?}{}",
            style.color,
            style.underline,
            style.strikethrough,
            style.background_color,
            style.text_align,
            self.element_opacity().to_bits(),
        )
        .hash(&mut hasher);
        hasher.finish()
    }

    /// What a capture paints: all the subtree draws as far as one visible
    /// height past the visible area, so it can move that far and parts out
    /// past its bounds, such as badges, come along.
    fn raster_mask(&self) -> ContentMask<Pixels> {
        let mask = self.content_mask().bounds;
        let reach = mask.size.height;
        ContentMask {
            bounds: Bounds::from_corners(Point { x: mask.left(), y: mask.top() - reach }, Point { x: mask.right(), y: mask.bottom() + reach }),
        }
    }

    /// Whether what a capture painted, moved by `by`, holds all of the subtree
    /// that shows at `bounds` now.
    fn raster_covers(&self, captured: &Captured, bounds: Bounds<Pixels>, by: Point<Pixels>) -> bool {
        let mask = self.content_mask().bounds;
        let wanted_top = (bounds.top() - OVERFLOW).max(mask.top());
        let wanted_bottom = (bounds.bottom() + OVERFLOW).min(mask.bottom());
        let covered = Bounds { origin: captured.covered.origin + by, size: captured.covered.size };
        wanted_bottom <= wanted_top
            || (covered.top() <= wanted_top
                && covered.bottom() >= wanted_bottom
                && covered.left() <= mask.left()
                && covered.right() >= mask.right())
    }

    /// The size `key` was drawn at in the frame before, when it can replay:
    /// while subtrees move.
    pub fn raster_size(&self, key: u64) -> Option<Size<Pixels>> {
        if self.a11y.is_active() {
            return None;
        }
        with_cache(self.handle.window_id(), |cache| {
            if live(cache) || !cache.moved_at.is_some_and(|at| at.elapsed() < SETTLE) {
                return None;
            }
            let entry = cache.entries.get(&key)?;
            let captured = entry.captured.as_ref()?;
            let fresh = captured.replayable
                && captured.scale_factor == self.scale_factor()
                && !captured.entities.iter().any(|entity| cache.notified_before.contains(entity));
            fresh.then_some(captured.size)
        })
    }

    /// Replays the prepaint of `key` at `bounds`, when it was drawn in the
    /// frame before at another origin and the same size. Returns whether it did.
    pub fn raster_replay_prepaint(&mut self, key: u64, bounds: Bounds<Pixels>, cx: &mut App) -> bool {
        let window = self.handle.window_id();
        if self.a11y.is_active() {
            return false;
        }
        let found = with_cache(window, |cache| {
            if cache.seen.contains(&key) {
                cache.entries.remove(&key);
                return None;
            }
            if live(cache) {
                return None;
            }
            let frame = cache.frame;
            let entry = cache.entries.get(&key)?;
            let captured = entry.captured.clone()?;
            let drawn = entry.drawn.as_ref()?;
            let usable = drawn.frame + 1 == frame
                && drawn.paint.is_some()
                && captured.replayable
                && captured.size == bounds.size
                && captured.scale_factor == self.scale_factor()
                && captured.inherited == self.raster_inherited()
                && (drawn.origin != bounds.origin || cache.moved_at.is_some_and(|at| at.elapsed() < SETTLE))
                && !captured.entities.iter().any(|entity| cache.notified_before.contains(entity));
            usable.then(|| (captured, drawn.prepaint.clone()))
        });
        let Some((captured, previous)) = found else {
            return false;
        };
        let moving = with_cache(window, |cache| cache.entries.get(&key).and_then(|entry| entry.drawn.as_ref()).is_some_and(|drawn| drawn.origin != bounds.origin));
        let (by, _) = shift_by(self.scale_factor(), bounds.origin - captured.origin);
        if !self.raster_covers(&captured, bounds, by) {
            return false;
        }
        let mask = self.content_mask().bounds;
        let start = self.prepaint_index();
        self.next_frame.hitboxes.extend(captured.hitboxes.iter().filter_map(|hitbox| {
            let mut hitbox = hitbox.clone();
            hitbox.bounds.origin = hitbox.bounds.origin + by;
            hitbox.content_mask.bounds = Bounds { origin: hitbox.content_mask.bounds.origin + by, ..hitbox.content_mask.bounds }.intersect(&mask);
            (!hitbox.bounds.intersect(&hitbox.content_mask.bounds).is_empty()).then_some(hitbox)
        }));
        self.next_frame.tooltip_requests.extend(
            self.rendered_frame.tooltip_requests
                [previous.start.tooltips_index..previous.end.tooltips_index]
                .iter_mut()
                .map(|request| request.take()),
        );
        self.next_frame.accessed_element_states.extend(
            self.rendered_frame.accessed_element_states[previous.start.accessed_element_states_index
                ..previous.end.accessed_element_states_index]
                .iter()
                .map(|(id, type_id)| (id.clone(), *type_id)),
        );
        self.text_system
            .reuse_layouts(previous.start.line_layout_index.clone()..previous.end.line_layout_index.clone());
        let reused = self.next_frame.dispatch_tree.reuse_subtree(
            previous.start.dispatch_tree_index..previous.end.dispatch_tree_index,
            &mut self.rendered_frame.dispatch_tree,
            self.focus,
        );
        if reused.contains_focus() {
            self.next_frame.focus = self.focus;
        }
        cx.entities.extend_accessed(captured.entities.iter().copied());
        let end = self.prepaint_index();
        with_cache(window, |cache| {
            let frame = cache.frame;
            cache.seen.insert(key);
            cache.stats.replayed += 1;
            cache.replayed_in = Some(frame);
            if let Some(entry) = cache.entries.get_mut(&key)
                && let Some(drawn) = entry.drawn.take()
            {
                entry.replaying = drawn.paint;
                let area = cache.scroll.current_area();
                entry.drawn = Some(Drawn { frame, moved: None, replayed: true, origin: bounds.origin, prepaint: start..end, paint: None, area });
            }
        });
        self.raster_settle_later(moving, cx);
        true
    }

    /// Draws the current view live once subtrees stopped moving for [`SETTLE`].
    fn raster_settle_later(&mut self, moving: bool, cx: &mut App) {
        let window = self.handle.window_id();
        let view = self.current_view();
        let start = with_cache(window, |cache| {
            if moving {
                cache.moved_at = Some(Instant::now());
            }
            let idle = cache.settling.is_empty();
            cache.settling.insert(view);
            idle
        });
        if !start {
            return;
        }
        self.spawn(cx, async move |cx| {
            loop {
                let wait = with_cache(window, |cache| {
                    cache.moved_at.map_or(Duration::ZERO, |at| SETTLE.saturating_sub(at.elapsed()))
                });
                if wait.is_zero() {
                    break;
                }
                cx.background_executor().timer(wait).await;
            }
            let views = with_cache(window, |cache| {
                cache.moved_at = None;
                std::mem::take(&mut cache.settling)
            });
            cx.update(|_, cx| {
                for view in views {
                    cx.notify(view);
                }
            })
            .ok();
        })
        .detach();
    }

    /// Replays the paint of `key`, after [`Window::raster_replay_prepaint`]
    /// replayed its prepaint in this frame.
    pub fn raster_replay_paint(&mut self, key: u64) {
        let window = self.handle.window_id();
        let Some((previous, captured, origin)) = with_cache(window, |cache| {
            let entry = cache.entries.get_mut(&key)?;
            let previous = entry.replaying.take()?;
            Some((previous, entry.captured.clone()?, entry.drawn.as_ref()?.origin))
        }) else {
            return;
        };
        let (moved, by) = shift_by(self.scale_factor(), origin - captured.origin);
        let to = self.content_mask().scale(self.scale_factor()).bounds;
        let start = paint_index(self);
        self.next_frame.cursor_styles.extend(
            self.rendered_frame.cursor_styles
                [previous.start.cursor_styles_index..previous.end.cursor_styles_index]
                .iter()
                .cloned(),
        );
        self.next_frame.mouse_listeners.extend(
            self.rendered_frame.mouse_listeners
                [previous.start.mouse_listeners_index..previous.end.mouse_listeners_index]
                .iter_mut()
                .map(|listener| listener.take()),
        );
        self.next_frame.mouse_observers.extend(
            self.rendered_frame.mouse_observers
                [previous.start.mouse_observers_index..previous.end.mouse_observers_index]
                .iter_mut()
                .map(|observer| observer.take()),
        );
        let listeners = start.mouse_listeners_index..self.next_frame.mouse_listeners.len();
        let observers = start.mouse_observers_index..self.next_frame.mouse_observers.len();
        follow(self, key, listeners, observers, moved);
        self.next_frame.accessed_element_states.extend(
            self.rendered_frame.accessed_element_states[previous.start.accessed_element_states_index
                ..previous.end.accessed_element_states_index]
                .iter()
                .map(|(id, type_id)| (id.clone(), *type_id)),
        );
        self.next_frame.tab_stops.replay(
            &self.rendered_frame.tab_stops.insertion_history
                [previous.start.tab_handle_index..previous.end.tab_handle_index],
        );
        self.text_system
            .reuse_layouts(previous.start.line_layout_index.clone()..previous.end.line_layout_index.clone());
        insert(&mut self.next_frame.scene, &captured.operations, by, &to);
        let end = paint_index(self);
        with_cache(window, |cache| {
            if let Some(drawn) = cache.entries.get_mut(&key).and_then(|entry| entry.drawn.as_mut()) {
                drawn.paint = Some(start..end);
            }
        });
    }

    /// Runs the prepaint of `key` at `bounds` and keeps what it registered, so
    /// the next frame can replay it.
    pub fn raster_capture_prepaint<R>(
        &mut self,
        key: u64,
        bounds: Bounds<Pixels>,
        cx: &mut App,
        f: impl FnOnce(&mut Self, &mut App) -> R,
    ) -> R {
        let window = self.handle.window_id();
        let fresh = with_cache(window, |cache| {
            if cache.seen.insert(key) {
                true
            } else {
                cache.entries.remove(&key);
                false
            }
        });
        if !fresh {
            return f(self, cx);
        }
        let real = self.content_mask().bounds;
        let wide = self.raster_mask();
        let callbacks = self.next_frame_callbacks.borrow().len();
        let start = self.prepaint_index();
        self.content_mask_stack.push(wide);
        let (result, entities) = cx.detect_accessed_entities(|cx| f(self, cx));
        self.content_mask_stack.pop();
        let end = self.prepaint_index();
        let hitboxes: Vec<Hitbox> = self.next_frame.hitboxes[start.hitboxes_index..end.hitboxes_index].to_vec();
        for hitbox in &mut self.next_frame.hitboxes[start.hitboxes_index..end.hitboxes_index] {
            hitbox.content_mask.bounds = hitbox.content_mask.bounds.intersect(&real);
        }
        let view = self.current_view();
        let replayable = start.deferred_draws_index == end.deferred_draws_index
            && self.next_frame_callbacks.borrow().len() == callbacks;
        let pending = Captured {
            origin: bounds.origin,
            size: bounds.size,
            covered: wide.bounds,
            scale_factor: self.scale_factor(),
            inherited: self.raster_inherited(),
            hitboxes,
            operations: Vec::new(),
            entities: entities.into_iter().filter(|entity| *entity != view).collect(),
            replayable,
        };
        with_cache(window, |cache| {
            let frame = cache.frame;
            let area = cache.scroll.current_area();
            let entry = cache.entries.entry(key).or_default();
            if entry.drawn.as_ref().is_some_and(|drawn| drawn.frame + 1 == frame && drawn.origin != bounds.origin) {
                cache.moved_at = Some(Instant::now());
            }
            entry.drawn = Some(Drawn { frame, moved: None, replayed: false, origin: bounds.origin, prepaint: start..end, paint: None, area });
            entry.captured = None;
            entry.shift = None;
            entry.pending = Some(pending);
        });
        result
    }

    /// Runs the paint of `key`, after [`Window::raster_capture_prepaint`] ran
    /// its prepaint in this frame, and keeps what it painted.
    pub fn raster_capture_paint<R>(&mut self, key: u64, cx: &mut App, f: impl FnOnce(&mut Self, &mut App) -> R) -> R {
        let window = self.handle.window_id();
        let pending = with_cache(window, |cache| cache.entries.get_mut(&key).and_then(|entry| entry.pending.take()));
        let Some(mut pending) = pending else {
            return f(self, cx);
        };
        let real = self.content_mask().scale(self.scale_factor()).bounds;
        let wide = ContentMask { bounds: pending.covered };
        let callbacks = self.next_frame_callbacks.borrow().len();
        let start = paint_index(self);
        let base = with_cache(window, |cache| std::mem::replace(&mut cache.scene_base, start.scene_index));
        let scene = std::mem::take(&mut self.next_frame.scene);
        self.content_mask_stack.push(wide);
        let (result, entities) = cx.detect_accessed_entities(|cx| f(self, cx));
        self.content_mask_stack.pop();
        with_cache(window, |cache| cache.scene_base = base);
        let mut painted = std::mem::replace(&mut self.next_frame.scene, scene);
        let operations = without_empty_layers(painted.paint_operations.iter().map(copy).collect());
        for operation in &mut painted.paint_operations {
            if let PaintOperation::Primitive(primitive) = operation {
                *primitive = shifted(primitive, Point::default(), &real);
            }
        }
        self.next_frame.scene.replay(0..painted.len(), &painted);
        let end = paint_index(self);
        if end.scene_index - start.scene_index != painted.len() {
            let inside = start.scene_index..start.scene_index + painted.len();
            with_cache(window, |cache| forget_inside(cache, key, &inside));
        }
        let view = self.current_view();
        pending.entities.extend(entities.into_iter().filter(|entity| *entity != view));
        pending.replayable &= start.input_handlers_index == end.input_handlers_index
            && start.mouse_observers_index == end.mouse_observers_index
            && self.next_frame_callbacks.borrow().len() == callbacks
            && operations.iter().all(movable)
            && !operations.iter().any(|operation| cut_at_reach(operation, &pending, self.scale_factor()));
        pending.operations = operations;
        with_cache(window, |cache| {
            if pending.replayable {
                cache.stats.captured += 1;
            } else {
                cache.stats.refused += 1;
            }
            if let Some(entry) = cache.entries.get_mut(&key)
                && let Some(drawn) = entry.drawn.as_mut()
            {
                drawn.paint = Some(start..end);
                entry.captured = Some(Rc::new(pending));
            }
        });
        result
    }

    /// What the cache of this window did since the last call, and holds now.
    pub fn raster_stats(&self) -> RasterStats {
        with_cache(self.handle.window_id(), |cache| {
            let mut stats = std::mem::take(&mut cache.stats);
            stats.views = std::mem::take(&mut cache.scroll.views);
            stats.entries = cache.entries.len();
            stats.operations = cache
                .entries
                .values()
                .filter_map(|entry| entry.captured.as_ref())
                .map(|captured| captured.operations.len())
                .sum();
            stats
        })
    }
}

impl Window {
    /// How many windows the caches hold, for tests.
    #[doc(hidden)]
    pub fn raster_cached_windows() -> usize {
        CACHES.with_borrow(|caches| caches.len())
    }

    /// Every paint operation and hitbox of the frame on screen, one line each,
    /// for tests comparing a replayed frame with a live one.
    #[doc(hidden)]
    pub fn raster_frame_digest(&self) -> Vec<String> {
        let operations = without_empty_layers(self.rendered_frame.scene.paint_operations.iter().map(copy).collect());
        let mut lines: Vec<String> = operations
            .iter()
            .map(|operation| match operation {
                PaintOperation::Primitive(primitive) => {
                    let shown = primitive.bounds().intersect(&primitive.content_mask().bounds);
                    let color = match primitive {
                        Primitive::Quad(quad) => format!("{:?}", quad.background),
                        Primitive::MonochromeSprite(sprite) => format!("{:?}", sprite.color),
                        Primitive::Underline(underline) => format!("{:?}", underline.color),
                        _ => String::new(),
                    };
                    format!(
                        "{:?} {:.1?} {:.1?} {:.1?} {:.1?} {:.1?} {:.1?} {}",
                        primitive.kind(),
                        primitive.bounds().origin.x.0,
                        primitive.bounds().origin.y.0,
                        primitive.bounds().size.width.0,
                        shown.origin.y.0,
                        shown.size.height.0,
                        shown.size.width.0,
                        color.replace(' ', ""),
                    )
                }
                PaintOperation::StartLayer => "start layer".into(),
                PaintOperation::EndLayer => "end layer".into(),
            })
            .collect();
        lines.extend(self.rendered_frame.hitboxes.iter().filter(|hitbox| !hitbox.bounds.intersect(&hitbox.content_mask.bounds).is_empty()).map(|hitbox| {
            let shown = hitbox.bounds.intersect(&hitbox.content_mask.bounds);
            format!(
                "hitbox {:.1?} {:.1?} {:.1?} {:.1?} {:.1?} {:.1?} {:?}",
                hitbox.bounds.origin.x.0,
                hitbox.bounds.origin.y.0,
                hitbox.bounds.size.width.0,
                hitbox.bounds.size.height.0,
                shown.origin.y.0,
                shown.size.height.0,
                hitbox.behavior
            )
        }));
        lines
    }
}
