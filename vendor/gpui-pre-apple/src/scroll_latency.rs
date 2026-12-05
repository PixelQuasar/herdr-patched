//! HERDR: SCROLL-LATENCY: opt-in timing of scroll input and frames on the main thread.
//!
//! `HERDR_SCROLL_TRACE=1` prints a one-line summary to stderr for every second with scroll input.

use objc2_foundation::NSProcessInfo;
use std::cell::RefCell;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// Whether `HERDR_SCROLL_TRACE` is set to something other than `0`.
pub fn enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| {
        process_start();
        std::env::var("HERDR_SCROLL_TRACE").is_ok_and(|v| !v.is_empty() && v != "0")
    })
}

/// Time since an `NSEvent` timestamp (seconds of system uptime).
pub fn event_age(timestamp: f64) -> Duration {
    let now = NSProcessInfo::processInfo().systemUptime();
    Duration::from_secs_f64((now - timestamp).max(0.0))
}

#[derive(Default)]
struct Series {
    samples: Vec<Duration>,
}

impl Series {
    fn push(&mut self, sample: Duration) {
        self.samples.push(sample);
    }

    fn summary(&mut self) -> String {
        if self.samples.is_empty() {
            return "-".into();
        }
        self.samples.sort();
        let ms = |d: Duration| d.as_secs_f64() * 1000.0;
        let at = |q: f64| self.samples[((self.samples.len() - 1) as f64 * q) as usize];
        let total: Duration = self.samples.iter().sum();
        format!(
            "n={} avg={:.2} p50={:.2} p95={:.2} max={:.2}",
            self.samples.len(),
            ms(total / self.samples.len() as u32),
            ms(at(0.5)),
            ms(at(0.95)),
            ms(at(1.0)),
        )
    }
}

struct Stats {
    started: Instant,
    age: Series,
    dispatch: Series,
    frame: Series,
    drawable: Series,
    events_since_frame: u32,
    max_events_per_frame: u32,
    transaction_presents: u32,
    skipped_ticks: u32,
    presents: u32,
    repeat_presents: u32,
}

impl Default for Stats {
    fn default() -> Self {
        Self {
            started: Instant::now(),
            age: Series::default(),
            dispatch: Series::default(),
            frame: Series::default(),
            drawable: Series::default(),
            events_since_frame: 0,
            max_events_per_frame: 0,
            transaction_presents: 0,
            skipped_ticks: 0,
            presents: 0,
            repeat_presents: 0,
        }
    }
}

fn process_start() -> Instant {
    static START: OnceLock<Instant> = OnceLock::new();
    *START.get_or_init(Instant::now)
}

thread_local! {
    static LAST_SCENE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static STATS: RefCell<Stats> = RefCell::new(Stats::default());
}

fn with_stats(f: impl FnOnce(&mut Stats)) {
    if !enabled() {
        return;
    }
    STATS.with_borrow_mut(|stats| {
        f(stats);
        if stats.started.elapsed() >= Duration::from_secs(1) {
            if !stats.age.samples.is_empty() || !stats.drawable.samples.is_empty() {
                eprintln!(
                    "scroll-trace: t={:.0} age[{}] dispatch[{}] frame[{}] drawable[{}] max_events_per_frame={} transaction_presents={} skipped_ticks={} presents={} repeat_presents={}",
                    process_start().elapsed().as_secs_f64(),
                    stats.age.summary(),
                    stats.dispatch.summary(),
                    stats.frame.summary(),
                    stats.drawable.summary(),
                    stats.max_events_per_frame,
                    stats.transaction_presents,
                    stats.skipped_ticks,
                    stats.presents,
                    stats.repeat_presents,
                );
            }
            *stats = Stats::default();
        }
    });
}

/// Records one scroll event: how old it was when handled and how long dispatching it took.
pub fn record_scroll(age: Duration, dispatch: Duration) {
    with_stats(|stats| {
        stats.age.push(age);
        stats.dispatch.push(dispatch);
        stats.events_since_frame += 1;
        stats.max_events_per_frame = stats.max_events_per_frame.max(stats.events_since_frame);
    });
}

/// Records one frame callback on the main thread.
pub fn record_frame(duration: Duration) {
    with_stats(|stats| {
        stats.frame.push(duration);
        stats.events_since_frame = 0;
    });
}

/// Records how long the main thread waited for a drawable.
pub fn record_drawable_wait(wait: Duration, with_transaction: bool) {
    with_stats(|stats| {
        stats.drawable.push(wait);
        stats.transaction_presents += with_transaction as u32;
    });
}

/// Times dispatching one scroll event; inert for other input or when tracing is off.
pub struct ScrollEventTrace(Option<(Duration, Instant)>);

impl ScrollEventTrace {
    /// Starts timing `event` if it is a scroll; `native_event` is its `NSEvent`.
    pub fn begin(event: &gpui::PlatformInput, native_event: *mut objc2::runtime::AnyObject) -> Self {
        if !enabled() || !matches!(event, gpui::PlatformInput::Scroll(_)) || native_event.is_null() {
            return Self(None);
        }
        // SAFETY: AppKit keeps `native_event`, a live `NSEvent`, alive for the handler.
        let timestamp: f64 = unsafe { objc2::msg_send![native_event, timestamp] };
        Self(Some((event_age(timestamp), Instant::now())))
    }

    pub fn end(self) {
        if let Some((age, started)) = self.0 {
            record_scroll(age, started.elapsed());
        }
    }
}

/// Times one frame callback.
pub struct FrameTrace(Option<Instant>);

impl FrameTrace {
    pub fn begin() -> Self {
        Self(enabled().then(Instant::now))
    }

    pub fn end(self) {
        if let Some(started) = self.0 {
            record_frame(started.elapsed());
        }
    }
}

/// Records a display-link tick and whether the frame gate skipped it.
pub fn record_tick(skipped: bool) {
    with_stats(|stats| stats.skipped_ticks += skipped as u32);
}

/// Records a present of `scene`. GPUI swaps two frames' buffers on every draw, so the same
/// buffers as the last present mean the scene was presented again without a redraw.
pub fn record_present(scene: &gpui::Scene) {
    if !enabled() {
        return;
    }
    let buffers = scene.quads.as_ptr() as usize ^ (scene.monochrome_sprites.as_ptr() as usize).rotate_left(17);
    let repeat = LAST_SCENE.replace(buffers) == buffers;
    with_stats(|stats| {
        stats.presents += 1;
        stats.repeat_presents += repeat as u32;
    });
}
