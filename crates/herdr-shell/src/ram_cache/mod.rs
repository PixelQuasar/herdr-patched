//! Memory-for-CPU caches (`RAM-CACHE`).
//!
//! Every cache here is bounded and can be switched off without a rebuild:
//!
//! - `HERDR_RAM_CACHE=0` turns all of them off.
//! - `HERDR_RAM_CACHE_OFFSCREEN=0` turns off lazy off-screen scroll rows.
//! - `HERDR_RAM_CACHE_NESTED=0` keeps them to the scroll area's own rows, not
//!   the parts of a row that is itself a column.
//! - `HERDR_RAM_CACHE_MB` caps the memory they may hold (default 256).
//! - `HERDR_RAM_CACHE_FILE=<path>` holds `0` or `1`, reread once a second, to
//!   flip them in a running process for A/B measurements.
//! - `HERDR_RAM_CACHE_TRACE=1` prints a `ram-cache:` line to stderr once a second.

pub(crate) mod offscreen;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod nested_tests;
#[cfg(test)]
mod width_tests;

use std::{
    cell::{Cell, RefCell},
    time::{Duration, Instant},
};

struct Config {
    all: bool,
    offscreen: bool,
    nested: bool,
    budget_bytes: usize,
    file: Option<String>,
    trace: bool,
}

fn env_flag(name: &str, default: bool) -> bool {
    match std::env::var(name) {
        Ok(value) => !matches!(value.trim(), "0" | "false" | "off" | "no"),
        Err(_) => default,
    }
}

impl Config {
    fn from_env() -> Self {
        let megabytes = std::env::var("HERDR_RAM_CACHE_MB")
            .ok()
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(256);
        Self {
            all: env_flag("HERDR_RAM_CACHE", true),
            offscreen: env_flag("HERDR_RAM_CACHE_OFFSCREEN", true),
            nested: env_flag("HERDR_RAM_CACHE_NESTED", true),
            budget_bytes: megabytes.saturating_mul(1024 * 1024),
            file: std::env::var("HERDR_RAM_CACHE_FILE").ok().filter(|path| !path.is_empty()),
            trace: env_flag("HERDR_RAM_CACHE_TRACE", false),
        }
    }
}

thread_local! {
    static CONFIG: Config = Config::from_env();
    static FILE_SWITCH: Cell<(Option<Instant>, bool)> = const { Cell::new((None, true)) };
    static TRACE: RefCell<Trace> = RefCell::new(Trace::default());
    static FORCED: Cell<Option<bool>> = const { Cell::new(None) };
    static FORCED_NESTED: Cell<Option<bool>> = const { Cell::new(None) };
}

/// Overrides the environment for this thread's caches.
#[cfg(test)]
pub(crate) fn force(on: Option<bool>) {
    FORCED.with(|forced| forced.set(on));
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
        let on = std::fs::read_to_string(&path)
            .map(|text| text.trim() != "0")
            .unwrap_or(true);
        cell.set((Some(Instant::now()), on));
        on
    })
}

/// Whether lazy off-screen scroll rows are on right now.
pub(crate) fn offscreen_enabled() -> bool {
    if let Some(on) = FORCED.with(Cell::get) {
        return on;
    }
    CONFIG.with(|config| config.all && config.offscreen) && file_switch()
}

/// Overrides `HERDR_RAM_CACHE_NESTED` for this thread.
#[cfg(test)]
pub(crate) fn force_nested(on: Option<bool>) {
    FORCED_NESTED.with(|forced| forced.set(on));
}

/// Whether the parts of a scroll row that is a column are lazy too.
pub(crate) fn nested_enabled() -> bool {
    FORCED_NESTED.with(Cell::get).unwrap_or_else(|| CONFIG.with(|config| config.nested))
}

/// The byte budget each cache keeps under.
pub(crate) fn budget_bytes() -> usize {
    CONFIG.with(|config| config.budget_bytes)
}

/// Per-second counters for `HERDR_RAM_CACHE_TRACE=1`.
#[derive(Default)]
pub(crate) struct Trace {
    since: Option<Instant>,
    pub(crate) rows_eager: u64,
    pub(crate) rows_built: u64,
    pub(crate) rows_skipped: u64,
    pub(crate) rows_resized: u64,
    pub(crate) rows_invalid: u64,
    pub(crate) hashed: u64,
    pub(crate) entries: usize,
    pub(crate) bytes: usize,
}

/// Counts into this second's trace line, when tracing is on.
pub(crate) fn trace(update: impl FnOnce(&mut Trace)) {
    if !CONFIG.with(|config| config.trace) {
        return;
    }
    TRACE.with_borrow_mut(|trace| {
        update(trace);
        let now = Instant::now();
        let since = *trace.since.get_or_insert(now);
        if now.duration_since(since) >= Duration::from_secs(1) {
            eprintln!(
                "ram-cache: on={} rows eager={} built={} skipped={} resized={} invalid={} hashed={} entries={} bytes={}",
                offscreen_enabled(),
                trace.rows_eager,
                trace.rows_built,
                trace.rows_skipped,
                trace.rows_resized,
                trace.rows_invalid,
                trace.hashed,
                trace.entries,
                trace.bytes,
            );
            *trace = Trace {
                since: Some(now),
                ..Trace::default()
            };
        }
    });
}
