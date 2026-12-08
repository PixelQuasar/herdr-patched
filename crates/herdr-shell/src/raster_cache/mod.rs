//! Scroll rows drawn once and moved while scrolling (`RASTER-CACHE`).
//!
//! A scroll row that did not change is not rebuilt, laid out, prepainted or
//! painted while its scroll area moves: the window replays what it drew in the
//! frame before at the row's new origin. The frame after a scroll stops draws
//! every row live again.
//!
//! A view whose scroll area moved, and nothing else in it, is not rebuilt at
//! all: the window draws its frame before with the area's rows moved.
//!
//! - `HERDR_RASTER_CACHE=0` turns it off.
//! - `HERDR_RASTER_CACHE_SCROLL=0` keeps rebuilding the view and only replays its rows.
//! - `HERDR_RASTER_CACHE_FILE=<path>` holds `0` or `1`, reread once a second, to
//!   flip it in a running process for A/B measurements.
//! - `HERDR_RASTER_CACHE_TRACE=1` prints a `raster-cache:` line to stderr once a second.

#[cfg(test)]
mod tests;

use std::{
    cell::{Cell, RefCell},
    time::{Duration, Instant},
};

use gpui::{App, Bounds, Pixels, Size, Window};

struct Config {
    on: bool,
    scroll: bool,
    file: Option<String>,
    trace: bool,
}

fn env_flag(name: &str, default: bool) -> bool {
    match std::env::var(name) {
        Ok(value) => !matches!(value.trim(), "0" | "false" | "off" | "no"),
        Err(_) => default,
    }
}

thread_local! {
    static CONFIG: Config = Config {
        on: env_flag("HERDR_RASTER_CACHE", true),
        scroll: env_flag("HERDR_RASTER_CACHE_SCROLL", true),
        file: std::env::var("HERDR_RASTER_CACHE_FILE").ok().filter(|path| !path.is_empty()),
        trace: env_flag("HERDR_RASTER_CACHE_TRACE", false),
    };
    static FILE_SWITCH: Cell<(Option<Instant>, bool)> = const { Cell::new((None, true)) };
    static FORCED: Cell<Option<bool>> = const { Cell::new(None) };
    static FORCED_SCROLL: Cell<Option<bool>> = const { Cell::new(None) };
    static TRACE: RefCell<Option<Instant>> = const { RefCell::new(None) };
}

/// Overrides the environment for this thread.
#[cfg(test)]
pub(crate) fn force(on: Option<bool>) {
    FORCED.with(|forced| forced.set(on));
}

/// Overrides `HERDR_RASTER_CACHE_SCROLL` for this thread.
#[cfg(test)]
pub(crate) fn force_scroll(on: Option<bool>) {
    FORCED_SCROLL.with(|forced| forced.set(on));
}

fn scroll_enabled() -> bool {
    FORCED_SCROLL.with(Cell::get).unwrap_or_else(|| CONFIG.with(|config| config.scroll))
}

fn file_switch() -> bool {
    let Some(path) = CONFIG.with(|config| config.file.clone()) else {
        return true;
    };
    FILE_SWITCH.with(|cell| {
        let (read_at, on) = cell.get();
        if read_at.is_some_and(|at| at.elapsed() < Duration::from_secs(1)) {
            return on;
        }
        let on = std::fs::read_to_string(&path).map(|text| text.trim() != "0").unwrap_or(true);
        cell.set((Some(Instant::now()), on));
        on
    })
}

/// Whether a view that only scrolled draws its frame before; the window asks on every scroll.
fn scroll_on() -> bool {
    enabled() && scroll_enabled() && crate::ram_cache::offscreen_enabled()
}

fn enabled() -> bool {
    FORCED.with(Cell::get).unwrap_or_else(|| CONFIG.with(|config| config.on) && file_switch())
}

/// The size row `key` was drawn at in the frame before, when it can replay.
pub(crate) fn size(key: u64, window: &Window) -> Option<Size<Pixels>> {
    enabled().then(|| window.raster_size(key)).flatten()
}

/// Replays the prepaint of row `key` at `bounds`; whether it did.
pub(crate) fn replay_prepaint(key: u64, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) -> bool {
    let on = enabled();
    window.raster_scroll_replay(scroll_on);
    on && window.raster_replay_prepaint(key, bounds, cx)
}

/// Replays the paint of a row whose prepaint replayed.
pub(crate) fn replay_paint(key: u64, window: &mut Window) {
    window.raster_replay_paint(key);
    trace(window);
}

/// Notes a row left undrawn off screen, which a scroll replay must not show.
pub(crate) fn hole(bounds: Bounds<Pixels>, window: &Window) {
    if enabled() {
        window.raster_hole(bounds);
    }
}

/// Runs a row's live prepaint, keeping it for the next frame.
pub(crate) fn prepaint<R>(
    key: u64,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
    f: impl FnOnce(&mut Window, &mut App) -> R,
) -> R {
    let on = enabled();
    window.raster_scroll_replay(scroll_on);
    if !on {
        return f(window, cx);
    }
    window.raster_capture_prepaint(key, bounds, cx, f)
}

/// Runs a row's live paint, keeping it for the next frame.
pub(crate) fn paint<R>(key: u64, window: &mut Window, cx: &mut App, f: impl FnOnce(&mut Window, &mut App) -> R) -> R {
    let result = window.raster_capture_paint(key, cx, f);
    trace(window);
    result
}

fn trace(window: &Window) {
    if !CONFIG.with(|config| config.trace) {
        return;
    }
    TRACE.with_borrow_mut(|since| {
        let now = Instant::now();
        let at = *since.get_or_insert(now);
        if now.duration_since(at) < Duration::from_secs(1) {
            return;
        }
        *since = Some(now);
        let stats = window.raster_stats();
        eprintln!(
            "raster-cache: on={} scroll={} views={} replayed={} captured={} refused={} entries={} operations={}",
            enabled(),
            scroll_enabled(),
            stats.views,
            stats.replayed,
            stats.captured,
            stats.refused,
            stats.entries,
            stats.operations,
        );
    });
}
