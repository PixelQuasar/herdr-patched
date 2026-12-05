//! Skip a display-link tick after the main thread blocked in `nextDrawable`.
//!
//! When every drawable is queued for the screen, `nextDrawable` blocks the main thread
//! until a vsync frees one. Under continuous redraw (scrolling) the queue then stays full:
//! every tick blocks for most of a refresh, the next tick fires at once, and input waits in
//! the queue, so the content falls further behind the fingers each second. After a frame
//! that waited longer than the threshold, the gate skips one tick: the queue drains by one
//! frame, the main thread handles input instead, and the next frame shows all of it.
//!
//! `HERDR_FRAME_GATE_MS` sets the threshold in milliseconds (default 2); `0` turns it off.
//! `HERDR_FRAME_GATE_FILE` names a file whose number, re-read every second, overrides it,
//! to compare both behaviors in one long-running process.

use std::cell::{Cell, RefCell};
use std::time::{Duration, Instant};

fn parse_ms(text: &str) -> Option<f64> {
    text.trim().parse::<f64>().ok()
}

thread_local! {
    static BLOCKED: RefCell<Vec<usize>> = const { RefCell::new(Vec::new()) };
    static THRESHOLD: Cell<(Option<Instant>, Option<Duration>)> = const { Cell::new((None, None)) };
}

fn threshold() -> Option<Duration> {
    THRESHOLD.with(|cell| {
        let (read_at, threshold) = cell.get();
        if read_at.is_some_and(|at| at.elapsed() < Duration::from_secs(1)) {
            return threshold;
        }
        let from_file = std::env::var_os("HERDR_FRAME_GATE_FILE")
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| parse_ms(&text));
        let ms = from_file
            .or_else(|| std::env::var("HERDR_FRAME_GATE_MS").ok().and_then(|v| parse_ms(&v)))
            .unwrap_or(2.0);
        let threshold = (ms > 0.0).then(|| Duration::from_secs_f64(ms / 1000.0));
        cell.set((Some(Instant::now()), threshold));
        threshold
    })
}

/// Notes how long `layer` waited for its last drawable.
pub(super) fn drawable_waited(layer: usize, wait: Duration) {
    if threshold().is_some_and(|threshold| wait >= threshold) {
        BLOCKED.with_borrow_mut(|blocked| {
            if !blocked.contains(&layer) {
                blocked.push(layer);
            }
        });
    }
}

/// Whether to skip this tick for `layer`: its last frame blocked on a full drawable queue.
pub(super) fn should_skip(layer: usize) -> bool {
    BLOCKED.with_borrow_mut(|blocked| {
        let before = blocked.len();
        blocked.retain(|&l| l != layer);
        blocked.len() != before
    })
}
