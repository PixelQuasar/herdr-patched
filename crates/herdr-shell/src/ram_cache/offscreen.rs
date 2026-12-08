//! Lazy off-screen rows of a vertical scroll area.
//!
//! Scrolling notifies the view that owns the scroll area, so every frame of a
//! scroll rebuilds that view from its unchanged snapshot: every row is
//! materialized, laid out, prepainted and painted, though only a few are on
//! screen. This keeps the measured height of each row, keyed by what the row
//! describes. A row with a known height takes a fixed-height slot in layout,
//! is built only if the slot is on screen, and otherwise keeps its element
//! state alive without being drawn. A height is used only once two draws in a
//! row measured it alike (a text view may show its old text for a frame), and
//! rows within a screen of the visible part are always laid out as usual, so
//! what a script reads of the scroll area matches a full draw.
//!
//! A row is eligible only when nothing in it can change size or behavior
//! between snapshots without changing its description: no inputs, nested
//! views, registered or module components, animations, focus, or window-wide
//! listeners. A cached height is checked against the slot's width and the
//! inherited text style on every frame; a row whose real height turns out to
//! differ is remeasured and the view is drawn again. While text is selected
//! every row is drawn, so a selection can reach rows scrolled out of view.
//!
//! A row that is itself a column gets the same treatment one level down, so a
//! long block that changes as a whole (a reply streaming under the last
//! message) still skips the parts of it that are off screen.

use std::{
    cell::RefCell,
    collections::HashMap,
    fmt::Write as _,
    hash::{Hash, Hasher},
    rc::Rc,
};

use gpui::{
    AnyElement, App, AvailableSpace, Bounds, Element, ElementId, EntityId, GlobalElementId,
    InspectorElementId, IntoElement, KeptElementStates, LayoutId, ParentElement as _, Pixels, Size, Style,
    Styled as _, Window, px,
};

use crate::{
    engine::ShellRuntime,
    snapshot::RenderSnapshot,
    spec::{Component, SpecArena, SpecId, SpecOp},
};

/// The signature of `materialize_node`, passed in so it stays private.
pub(crate) type Materialize = fn(
    &Rc<ShellRuntime>,
    Option<&RenderSnapshot>,
    &SpecArena,
    SpecId,
    gpui::Hsla,
    &mut Window,
    &mut App,
) -> AnyElement;

/// The children of node `id` as rows of a vertical scroll area, or `None` to
/// materialize them as usual.
#[allow(clippy::too_many_arguments)]
pub(crate) fn children(
    runtime: &Rc<ShellRuntime>,
    snapshot: Option<&RenderSnapshot>,
    arena: &SpecArena,
    id: SpecId,
    component: &Component,
    refinement: &gpui::StyleRefinement,
    scroll_y: bool,
    scroll_x: bool,
    inherited: gpui::Hsla,
    materialize: Materialize,
    window: &mut Window,
    cx: &mut App,
) -> Option<Vec<AnyElement>> {
    if !super::offscreen_enabled() {
        forget();
        return None;
    }
    let level = column_scroll(id, component, refinement, scroll_y, scroll_x)?;
    let align = column_align(component, refinement);
    rows(runtime, snapshot, arena, id, level, align, inherited, materialize, window, cx)
}

#[allow(clippy::too_many_arguments)]
fn rows(
    runtime: &Rc<ShellRuntime>,
    snapshot: Option<&RenderSnapshot>,
    arena: &SpecArena,
    id: SpecId,
    level: Level,
    align: gpui::AlignItems,
    inherited: gpui::Hsla,
    materialize: Materialize,
    window: &mut Window,
    cx: &mut App,
) -> Option<Vec<AnyElement>> {
    let container = arena.node(id)?;
    let children = container.children();
    if children.len() < 2 {
        return None;
    }
    let snapshot = snapshot.filter(|snapshot| std::ptr::eq(snapshot.arena(), arena))?;
    if gpui_base::TextSelection::has_selection(window, cx) {
        return None;
    }
    let view = window.current_view();
    let place = match level {
        Level::Scroll => MEMO.with_borrow_mut(|memo| memo.for_view(view, snapshot).ordinal(id)),
        Level::Row(place) => place,
    };
    if matches!(level, Level::Row(_)) && bounded(&own(arena, id)) {
        return None;
    }
    let keys = row_keys(view, snapshot, container, place);
    let mut rows = Vec::with_capacity(children.len());
    for (index, (child, (key, reaches))) in children.iter().zip(keys).enumerate() {
        let level = level.child(place, index);
        let key = key.filter(|_| alone_alike(&own(arena, *child)));
        let Some(key) = key else {
            rows.push(level.within(*child, || materialize(runtime, Some(snapshot), arena, *child, inherited, window, cx)));
            continue;
        };
        let stored = STORE.with_borrow_mut(|store| store.size(key));
        let size = stored.or_else(|| crate::raster_cache::size(key, window)); // HERDR: RASTER-CACHE: a row that can replay is not built.
        let row = match size {
            Some(size) => {
                let runtime = runtime.clone();
                let snapshot = snapshot.clone();
                let child = *child;
                let ids = window.save_element_ids();
                Row::lazy(
                    key,
                    size,
                    reaches,
                    outer(arena, child),
                    Placing { align, width: own(arena, child).size.width },
                    stored.is_some().then_some(view),
                    Box::new(move |window, cx| {
                        window.with_saved_element_ids(&ids, |window| {
                            level.within(child, || {
                                materialize(&runtime, Some(&snapshot), snapshot.arena(), child, inherited, window, cx)
                            })
                        })
                    }),
                )
            }
            None => {
                super::trace(|trace| trace.rows_eager += 1);
                let mark = window.element_states_mark();
                let element =
                    level.within(*child, || materialize(runtime, Some(snapshot), arena, *child, inherited, window, cx));
                let mut row = Row::eager(key, element);
                row.states.extend_since(window, mark);
                row
            }
        };
        rows.push(row.into_any_element());
    }
    Some(rows)
}

/// A row's own style, as its spec sets it.
fn own(arena: &SpecArena, id: SpecId) -> gpui::StyleRefinement {
    let mut style = gpui::StyleRefinement::default();
    for op in arena.node(id).map(|node| node.ops()).unwrap_or_default() {
        match op {
            SpecOp::NullaryStyle(index) => style = crate::style::apply_nullary(*index, style),
            SpecOp::ParamStyle(name, args) => {
                if let Ok(next) = crate::style::apply_param(name, args, style.clone()) {
                    style = next;
                }
            }
            _ => {}
        }
    }
    style
}

/// Whether a column's height is capped, so its children may shrink to fit it.
fn bounded(style: &gpui::StyleRefinement) -> bool {
    style.size.height.is_some_and(|height| height != gpui::Length::Auto)
        || style.max_size.height.is_some_and(|height| height != gpui::Length::Auto)
}

/// Whether a row laid out on its own comes out as in its column: not when its
/// height depends on the column's, when the column may shrink it (it clips,
/// so it has no minimum height) or when it is hidden and takes no gap.
fn alone_alike(style: &gpui::StyleRefinement) -> bool {
    let relative = |length: Option<gpui::Length>| matches!(length, Some(gpui::Length::Definite(gpui::DefiniteLength::Fraction(_))));
    let sized_by_column = relative(style.size.height) || relative(style.min_size.height) || relative(style.max_size.height);
    let clips = [style.overflow.x, style.overflow.y].into_iter().flatten().any(|overflow| overflow != gpui::Overflow::Visible);
    let shrinks = clips && style.flex_shrink != Some(0.);
    !sized_by_column && !shrinks && style.display != Some(gpui::Display::None)
}

/// How a column lines its children up across itself: a block and a flex
/// column with the default alignment stretch them.
fn column_align(component: &Component, refinement: &gpui::StyleRefinement) -> gpui::AlignItems {
    let display = match component {
        Component::Div => gpui::Display::Block,
        _ => gpui::Display::Flex,
    };
    match refinement.display.unwrap_or(display) {
        gpui::Display::Block => gpui::AlignItems::Stretch,
        _ => refinement.align_items.unwrap_or(gpui::AlignItems::Stretch),
    }
}

/// What a lazy row needs to be laid out on its own as its column lays it out.
struct Placing {
    align: gpui::AlignItems,
    width: Option<gpui::Length>,
}

impl Placing {
    /// Puts `element`, the row whose slot is `slot`, in a box as wide as its
    /// column's content and lined up as the column does, so its width, stretch,
    /// alignment and percentages resolve as in the column. Returns the box, the
    /// box's width, where it goes so the row lands on its slot (its top margin
    /// and relative offset, which the slot already holds, taken off) and the
    /// row's vertical margins. `content` is the column's content box; without
    /// it, the box is guessed from the slot.
    fn place(
        &self,
        element: AnyElement,
        outer: &gpui::StyleRefinement,
        slot: Bounds<Pixels>,
        content: Option<Bounds<Pixels>>,
        window: &Window,
    ) -> (AnyElement, Pixels, gpui::Point<Pixels>, Pixels) {
        let rem = window.rem_size();
        if outer.position == Some(gpui::Position::Absolute) {
            return (element, slot.size.width, slot.origin, px(0.));
        }
        let length = |length: Option<gpui::Length>, base: Pixels| match length {
            Some(gpui::Length::Definite(length)) => length.to_pixels(gpui::AbsoluteLength::Pixels(base), rem),
            _ => px(0.),
        };
        let (margin, inset) = (&outer.margin, &outer.inset);
        let guess = slot.size.width + length(margin.left, slot.size.width) + length(margin.right, slot.size.width);
        let column = match (content, self.width) {
            (Some(content), _) => content.size.width,
            (None, Some(gpui::Length::Definite(gpui::DefiniteLength::Fraction(fraction)))) if fraction > 0. => slot.size.width / fraction,
            _ => guess,
        };
        let shift = |near: Option<gpui::Length>, far: Option<gpui::Length>| match near {
            Some(gpui::Length::Definite(_)) => length(near, column),
            _ => -length(far, column),
        };
        let left = length(margin.left, column) + shift(inset.left, inset.right);
        let top = length(margin.top, column) + shift(inset.top, inset.bottom);
        let mut boxed = gpui::div().flex().flex_col().w(column).child(element);
        boxed.style().align_items = Some(self.align);
        let x = content.map_or(slot.origin.x - left, |content| content.left());
        let origin = gpui::point(x, slot.origin.y - top);
        (boxed.into_any_element(), column, origin, length(margin.top, column) + length(margin.bottom, column))
    }
}

/// The parts of a row's own style that place it among its siblings, which its
/// slot keeps: margins, position, alignment and flex growth.
fn outer(arena: &SpecArena, id: SpecId) -> gpui::StyleRefinement {
    let style = own(arena, id);
    gpui::StyleRefinement {
        margin: style.margin,
        position: style.position,
        inset: style.inset,
        align_self: style.align_self,
        flex_grow: style.flex_grow,
        flex_basis: style.flex_basis,
        ..Default::default()
    }
}

/// Drops everything the caches hold, once they are switched off.
fn forget() {
    STORE.with_borrow_mut(|store| {
        if !store.rows.is_empty() || !store.strikes.is_empty() {
            *store = Store::default();
        }
    });
    MEMO.with_borrow_mut(|memo| {
        if !memo.views.is_empty() {
            memo.views.clear();
        }
    });
}

/// How many rows this thread has skipped so far.
#[cfg(test)]
pub(crate) fn skipped() -> u64 {
    SKIPPED.with(std::cell::Cell::get)
}

/// Where a column whose children may be drawn lazily sits.
#[derive(Clone, Copy)]
enum Level {
    /// A vertical scroll area.
    Scroll,
    /// A row of such a scroll area, with where that row is.
    Row(u64),
}

/// How a child of a lazy column is materialized: as a possible row column, or not.
#[derive(Clone, Copy)]
struct Within(Option<u64>);

impl Level {
    fn child(self, place: u64, index: usize) -> Within {
        match self {
            Level::Scroll => {
                let mut hasher = std::hash::DefaultHasher::new();
                (place, index).hash(&mut hasher);
                Within(Some(hasher.finish()))
            }
            Level::Row(_) => Within(None),
        }
    }
}

impl Within {
    fn within<R>(self, child: SpecId, f: impl FnOnce() -> R) -> R {
        let previous = ROW_ROOT.with(|cell| cell.replace(self.0.map(|place| (child, place))));
        let result = f();
        ROW_ROOT.with(|cell| cell.set(previous));
        result
    }
}

/// Whether a node stacks its children in a column that may draw them lazily:
/// a vertical scroll area, or a row of one.
fn column_scroll(
    id: SpecId,
    component: &Component,
    refinement: &gpui::StyleRefinement,
    scroll_y: bool,
    scroll_x: bool,
) -> Option<Level> {
    let row = ROW_ROOT.with(|cell| cell.get()).filter(|(root, _)| *root == id).map(|(_, place)| place);
    if row.is_some() {
        ROW_ROOT.with(|cell| cell.set(None));
    }
    let level = match (scroll_y, scroll_x, row) {
        (true, false, _) => Level::Scroll,
        (false, false, Some(place)) if super::nested_enabled() => Level::Row(place),
        _ => return None,
    };
    let (display, direction) = match component {
        Component::VFlex => (gpui::Display::Flex, gpui::FlexDirection::Column),
        Component::HFlex => (gpui::Display::Flex, gpui::FlexDirection::Row),
        Component::Div => (gpui::Display::Block, gpui::FlexDirection::Row),
        _ => return None,
    };
    let column = match refinement.display.unwrap_or(display) {
        gpui::Display::Block => true,
        gpui::Display::Flex => refinement.flex_direction.unwrap_or(direction) == gpui::FlexDirection::Column,
        _ => false,
    };
    column.then_some(level)
}

/// One key per child: its content, its rank among identical siblings, and
/// the view; `None` for a child that must always be drawn. Beside it, whether
/// the child holds absolutely placed parts, which may reach past its bounds.
fn row_keys(view: EntityId, snapshot: &RenderSnapshot, container: &crate::spec::SpecNode, place: u64) -> Vec<(Option<u64>, bool)> {
    let children = container.children();
    let mut own = HashWriter(std::hash::DefaultHasher::new());
    for op in container.ops() {
        match op {
            SpecOp::Callback(name, _) => {
                let _ = write!(own, "c{name}");
            }
            SpecOp::ActionCallback(name, _) => {
                let _ = write!(own, "a{name}");
            }
            op => {
                let _ = write!(own, "{op:?}");
            }
        }
    }
    let own = own.0.finish();
    let hashes: Vec<Option<(u64, bool)>> = MEMO.with_borrow_mut(|memo| {
        let entry = memo.for_view(view, snapshot);
        children
            .iter()
            .map(|child| {
                *entry.hashes.entry(*child).or_insert_with(|| {
                    super::trace(|trace| trace.hashed += 1);
                    content_hash(snapshot.arena(), *child)
                })
            })
            .collect()
    });
    let mut seen: HashMap<u64, u32> = HashMap::new();
    hashes
        .into_iter()
        .map(|hash| {
            let Some((hash, reaches)) = hash else {
                return (None, false);
            };
            let rank = seen.entry(hash).or_default();
            *rank += 1;
            let mut hasher = std::hash::DefaultHasher::new();
            (hash, *rank, own, place, view.as_u64()).hash(&mut hasher);
            (Some(hasher.finish()), reaches)
        })
        .collect()
}

/// What a subtree describes, apart from callback identities, and whether it
/// places a part absolutely; `None` when the subtree must not be skipped.
fn content_hash(arena: &SpecArena, root: SpecId) -> Option<(u64, bool)> {
    thread_local! {
        static ABSOLUTE: Option<u16> = crate::style::nullary_index("absolute");
    }
    let absolute = ABSOLUTE.with(|absolute| *absolute);
    let mut reaches = false;
    let mut hasher = HashWriter(std::hash::DefaultHasher::new());
    let mut stack = vec![root];
    let mut visited = 0usize;
    while let Some(id) = stack.pop() {
        visited += 1;
        if visited > 20_000 {
            return None;
        }
        let node = arena.node(id)?;
        let component = node.component()?;
        if !allowed(component) {
            return None;
        }
        write!(hasher, "<{component:?}").ok()?;
        for op in node.ops() {
            match op {
                SpecOp::Callback(name, _) => {
                    if denied_callback(name) {
                        return None;
                    }
                    write!(hasher, "c{name}").ok()?;
                }
                SpecOp::ActionCallback(..) | SpecOp::RegisteredMethod(_) => return None,
                SpecOp::Method(name, args) => {
                    if denied_method(name) {
                        return None;
                    }
                    write!(hasher, "m{name}{args:?}").ok()?;
                }
                SpecOp::StateStyle(name, detached) | SpecOp::Slot(name, detached) => {
                    write!(hasher, "s{name}").ok()?;
                    stack.push(*detached);
                }
                op => {
                    reaches |= matches!(op, SpecOp::NullaryStyle(index) if Some(*index) == absolute);
                    write!(hasher, "{op:?}").ok()?;
                }
            }
        }
        write!(hasher, "#{}", node.children().len()).ok()?;
        stack.extend(node.children().iter().rev());
    }
    Some((hasher.0.finish(), reaches))
}

fn allowed(component: &Component) -> bool {
    matches!(
        component,
        Component::Div
            | Component::HFlex
            | Component::VFlex
            | Component::TextView(_)
            | Component::Text(_)
            | Component::Svg(_)
    )
}

fn denied_method(name: &str) -> bool {
    matches!(
        name,
        "frames"
            | "loop"
            | "spin"
            | "spring"
            | "transition"
            | "track_focus"
            | "content_focus_handle"
            | "tab_index"
            | "tab_stop"
            | "key_context"
            | "autofocus"
            | "drag_paths"
    ) || name.contains("focus")
}

fn denied_callback(name: &str) -> bool {
    name.starts_with("on_window_")
        || name.starts_with("on_key_")
        || name.starts_with("on_drop")
        || name == "on_modifiers_changed"
        || name == "on_action"
}

struct HashWriter(std::hash::DefaultHasher);

impl std::fmt::Write for HashWriter {
    fn write_str(&mut self, text: &str) -> std::fmt::Result {
        self.0.write(text.as_bytes());
        Ok(())
    }
}

/// Content hashes of the last snapshot each view was drawn from.
#[derive(Default)]
struct Memo {
    views: HashMap<EntityId, MemoEntry>,
    tick: u64,
}

struct MemoEntry {
    snapshot: RenderSnapshot,
    hashes: HashMap<SpecId, Option<(u64, bool)>>,
    scrolls: Vec<SpecId>,
    used: u64,
}

impl MemoEntry {
    /// Which scroll area of the view this is, counted in the order they are drawn.
    fn ordinal(&mut self, id: SpecId) -> u64 {
        let index = self.scrolls.iter().position(|scroll| *scroll == id).unwrap_or_else(|| {
            self.scrolls.push(id);
            self.scrolls.len() - 1
        });
        index as u64
    }
}

impl Memo {
    fn for_view(&mut self, view: EntityId, snapshot: &RenderSnapshot) -> &mut MemoEntry {
        self.tick += 1;
        let tick = self.tick;
        if self.views.len() > 8 {
            let oldest = tick.saturating_sub(1_000);
            self.views.retain(|_, entry| entry.used >= oldest);
        }
        let entry = self.views.entry(view).or_insert_with(|| MemoEntry {
            snapshot: snapshot.clone(),
            hashes: HashMap::new(),
            scrolls: Vec::new(),
            used: tick,
        });
        if !std::ptr::eq(entry.snapshot.arena(), snapshot.arena()) {
            entry.snapshot = snapshot.clone();
            entry.hashes.clear();
            entry.scrolls.clear();
        }
        entry.used = tick;
        entry
    }
}

/// What a drawn row measured.
struct Measured {
    height: Pixels,
    width: Pixels,
    viewport: Pixels,
    window: Size<Pixels>,
    text: u64,
    states: KeptElementStates,
    used: u64,
    near: bool,
    confirmed: bool,
}

impl Measured {
    fn same_as(&self, other: &Measured) -> bool {
        (self.height - other.height).abs() < px(0.5)
            && (self.width - other.width).abs() < px(0.5)
            && (self.viewport - other.viewport).abs() < px(0.5)
            && self.window == other.window
            && self.text == other.text
    }

    fn fits(&self, window: &Window) -> bool {
        self.window == window.viewport_size() && self.text == text_key(window)
    }

    fn bytes(&self) -> usize {
        std::mem::size_of::<Self>() + 64 + self.states.len() * 96
    }
}

#[derive(Default)]
struct Store {
    rows: HashMap<u64, Measured>,
    strikes: HashMap<u64, u8>,
    bytes: usize,
    tick: u64,
    swept: Option<(std::time::Instant, u64)>,
}

const STRIKES: u8 = 3;

/// How long a row no view asks about is kept.
const UNUSED_FOR: std::time::Duration = std::time::Duration::from_secs(60);

impl Store {
    fn size(&mut self, key: u64) -> Option<Size<Pixels>> {
        self.tick += 1;
        let tick = self.tick;
        if self.strikes.get(&key).is_some_and(|strikes| *strikes >= STRIKES) {
            return None;
        }
        let row = self.rows.get_mut(&key)?;
        row.used = tick;
        (row.confirmed && !row.near).then_some(Size { width: row.width, height: row.height })
    }

    fn get(&self, key: u64) -> Option<&Measured> {
        self.rows.get(&key)
    }

    fn strike(&mut self, key: u64) {
        if self.strikes.len() > 100_000 {
            self.strikes.clear();
        }
        *self.strikes.entry(key).or_default() += 1;
        self.remove(key);
    }

    fn remove(&mut self, key: u64) {
        if let Some(row) = self.rows.remove(&key) {
            self.bytes = self.bytes.saturating_sub(row.bytes());
        }
    }

    fn put(&mut self, key: u64, mut row: Measured) {
        self.tick += 1;
        row.used = self.tick;
        row.confirmed = self.rows.get(&key).is_some_and(|previous| previous.same_as(&row));
        self.remove(key);
        self.bytes += row.bytes();
        self.rows.insert(key, row);
        self.sweep();
        let budget = super::budget_bytes();
        while self.bytes > budget && !self.rows.is_empty() {
            let mut ages: Vec<u64> = self.rows.values().map(|row| row.used).collect();
            ages.sort_unstable();
            let cutoff = ages[ages.len() / 4];
            self.rows.retain(|_, row| row.used > cutoff);
            self.bytes = self.rows.values().map(Measured::bytes).sum();
        }
        let (entries, bytes) = (self.rows.len(), self.bytes);
        super::trace(|trace| {
            trace.entries = entries;
            trace.bytes = bytes;
        });
    }

    /// Drops rows not asked about since the sweep before, one sweep a minute.
    fn sweep(&mut self) {
        let now = std::time::Instant::now();
        let Some((at, tick)) = self.swept else {
            self.swept = Some((now, self.tick));
            return;
        };
        if now.duration_since(at) < UNUSED_FOR {
            return;
        }
        self.rows.retain(|_, row| row.used > tick);
        self.bytes = self.rows.values().map(Measured::bytes).sum();
        self.swept = Some((now, self.tick));
    }
}

thread_local! {
    static SKIPPED: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    static ROW_ROOT: std::cell::Cell<Option<(SpecId, u64)>> = const { std::cell::Cell::new(None) };
    static STORE: RefCell<Store> = RefCell::new(Store::default());
    static MEMO: RefCell<Memo> = RefCell::new(Memo::default());
}

fn text_key(window: &Window) -> u64 {
    let style = window.text_style();
    let mut hasher = HashWriter(std::hash::DefaultHasher::new());
    let _ = write!(
        hasher,
        "{:?}{:?}{:?}{:?}{:?}{:?}{:?}{:?}{:?}{:?}{:?}{}",
        style.font_family,
        style.font_features,
        style.font_fallbacks,
        style.font_size,
        style.line_height,
        style.font_weight,
        style.font_style,
        style.white_space,
        style.text_overflow,
        style.line_clamp,
        window.rem_size(),
        window.scale_factor(),
    );
    hasher.0.finish()
}

type Build = Box<dyn FnOnce(&mut Window, &mut App) -> AnyElement>;

/// A row of a scroll area, drawn now or only when on screen.
struct Row {
    key: u64,
    near: bool,
    reaches: bool,
    size: Option<Size<Pixels>>,
    outer: gpui::StyleRefinement,
    placing: Option<Placing>,
    slot: Option<LayoutId>,
    rerender: Option<EntityId>,
    build: Option<Build>,
    element: Option<AnyElement>,
    states: KeptElementStates,
}

impl Row {
    fn eager(key: u64, element: AnyElement) -> Self {
        Self {
            key,
            near: true,
            reaches: false,
            size: None,
            outer: gpui::StyleRefinement::default(),
            placing: None,
            slot: None,
            rerender: None,
            build: None,
            element: Some(element),
            states: KeptElementStates::default(),
        }
    }

    fn lazy(
        key: u64,
        size: Size<Pixels>,
        reaches: bool,
        outer: gpui::StyleRefinement,
        placing: Placing,
        rerender: Option<EntityId>,
        build: Build,
    ) -> Self {
        Self {
            key,
            near: false,
            reaches,
            size: Some(size),
            outer,
            placing: Some(placing),
            slot: None,
            rerender,
            build: Some(build),
            element: None,
            states: KeptElementStates::default(),
        }
    }

    /// Has the view render again when the row, built from what was stored,
    /// came out other than its slot, so the next frame draws it live.
    fn rerender(&self, cx: &mut App) {
        if let Some(view) = self.rerender {
            cx.defer(move |cx| cx.notify(view));
        }
    }

    fn measure(&mut self, bounds: Bounds<Pixels>, height: Pixels, window: &Window) {
        let row = Measured {
            height,
            width: bounds.size.width,
            viewport: window.content_mask().bounds.size.width,
            window: window.viewport_size(),
            text: text_key(window),
            states: std::mem::take(&mut self.states),
            used: 0,
            near: self.near,
            confirmed: false,
        };
        STORE.with_borrow_mut(|store| store.put(self.key, row));
    }
}

impl Element for Row {
    type RequestLayoutState = ();
    type PrepaintState = Option<Pixels>;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        if let Some(element) = self.element.as_mut() {
            let mark = window.element_states_mark();
            let layout = element.request_layout(window, cx);
            self.states.extend_since(window, mark);
            return (layout, ());
        }
        let fits = STORE.with_borrow(|store| store.get(self.key).is_some_and(|row| row.fits(window)));
        if let Some(build) = self.build.take_if(|_| !fits) {
            super::trace(|trace| trace.rows_invalid += 1);
            let mark = window.element_states_mark();
            let mut element = build(window, cx);
            let layout = element.request_layout(window, cx);
            self.states.extend_since(window, mark);
            self.element = Some(element);
            return (layout, ());
        }
        let size = self.size.unwrap_or_default();
        let mut style = Style::default();
        gpui::Refineable::refine(&mut style, &self.outer);
        style.size.width = size.width.into();
        style.size.height = size.height.into();
        style.flex_shrink = 0.;
        let slot = window.request_layout(style, [], cx);
        self.slot = Some(slot);
        (slot, ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Option<Pixels> {
        let mask = window.content_mask().bounds;
        let margin = mask.size.height;
        self.near = bounds.top() < mask.bottom() + margin && bounds.bottom() > mask.top() - margin;
        if let Some(element) = self.element.as_mut() {
            let mark = window.element_states_mark();
            crate::raster_cache::prepaint(self.key, bounds, window, cx, |window, cx| element.prepaint(window, cx)); // HERDR: RASTER-CACHE:
            self.states.extend_since(window, mark);
            return Some(bounds.size.height);
        }
        let valid = STORE.with_borrow(|store| {
            store.get(self.key).is_some_and(|row| {
                (row.viewport - window.content_mask().bounds.size.width).abs() < px(0.5)
                    && (row.width - bounds.size.width).abs() < px(0.5)
                    && row.text == text_key(window)
            })
        });
        if !valid {
            super::trace(|trace| trace.rows_invalid += 1);
            STORE.with_borrow_mut(|store| store.remove(self.key));
            window.request_animation_frame();
        }
        if valid && crate::raster_cache::replay_prepaint(self.key, bounds, window, cx) {
            STORE.with_borrow(|store| store.get(self.key).map(|row| window.keep_element_states(&row.states)));
            return None; // HERDR: RASTER-CACHE: a moved row is replayed.
        }
        let reach = if self.reaches { margin } else { px(0.) };
        let visible = window.content_mask().bounds.dilate(reach).intersects(&bounds);
        if !visible && valid {
            crate::raster_cache::hole(bounds, window); // HERDR: RASTER-CACHE:
            SKIPPED.with(|skipped| skipped.set(skipped.get() + 1));
            super::trace(|trace| trace.rows_skipped += 1);
            STORE.with_borrow(|store| {
                if let Some(row) = store.get(self.key) {
                    window.keep_element_states(&row.states);
                }
            });
            return None;
        }
        let build = self.build.take()?;
        super::trace(|trace| trace.rows_built += 1);
        let mark = window.element_states_mark();
        let element = build(window, cx);
        let (mut element, width, origin, margins) = match self.placing.as_ref() {
            Some(placing) => {
                let content = self.slot.and_then(|slot| window.parent_content_bounds(slot));
                placing.place(element, &self.outer, bounds, content, window)
            }
            None => (element, bounds.size.width, bounds.origin, px(0.)),
        };
        let available = Size {
            width: AvailableSpace::Definite(width),
            height: AvailableSpace::MinContent,
        };
        let size = element.layout_as_root(available, window, cx);
        let height = size.height - margins;
        crate::raster_cache::prepaint(self.key, bounds, window, cx, |window, cx| element.prepaint_at(origin, window, cx)); // HERDR: RASTER-CACHE:
        self.states.extend_since(window, mark);
        self.element = Some(element);
        if !valid {
            self.rerender(cx);
            return None;
        }
        if (height - bounds.size.height).abs() >= px(0.5) {
            super::trace(|trace| trace.rows_resized += 1);
            STORE.with_borrow_mut(|store| store.strike(self.key));
            window.request_animation_frame();
            self.rerender(cx);
        }
        Some(height)
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        height: &mut Option<Pixels>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some(element) = self.element.as_mut() else {
            return crate::raster_cache::replay_paint(self.key, window); // HERDR: RASTER-CACHE:
        };
        let mark = window.element_states_mark();
        crate::raster_cache::paint(self.key, window, cx, |window, cx| element.paint(window, cx)); // HERDR: RASTER-CACHE:
        self.states.extend_since(window, mark);
        if let Some(height) = *height {
            self.measure(bounds, height, window);
        }
    }
}
