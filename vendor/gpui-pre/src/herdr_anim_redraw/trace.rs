//! Opt-in frame cost trace (`HERDR_ANIM_TRACE=1`).
//!
//! Once a second prints to stderr how many frames were drawn and presented,
//! what each draw phase cost, and how many cached views were rebuilt or reused, and the most
//! paint operations a presented scene held.

use std::cell::RefCell;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// Whether the trace is on.
pub(crate) fn enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("HERDR_ANIM_TRACE").is_some_and(|v| v != "0"))
}

#[derive(Default, Clone, Copy)]
struct Phase {
    sum: Duration,
    max: Duration,
}

impl Phase {
    fn add(&mut self, d: Duration) {
        self.sum += d;
        self.max = self.max.max(d);
    }
}

/// Draw phases in the order they run.
#[derive(Clone, Copy)]
pub(crate) enum Step {
    /// Root render and `request_layout`, including taffy.
    Layout,
    /// Prepaint, including cached views rebuilt in it.
    Prepaint,
    /// Paint.
    Paint,
    /// The whole `Window::draw`.
    Draw,
    /// The platform present of a drawn scene.
    Present,
}

struct Stats {
    since: Instant,
    draws: u32,
    presents: u32,
    phases: [Phase; 5],
    rebuilt: u32,
    reused: u32,
    paint_ops: usize,
}

impl Default for Stats {
    fn default() -> Self {
        Self {
            since: Instant::now(),
            draws: 0,
            presents: 0,
            phases: [Phase::default(); 5],
            rebuilt: 0,
            reused: 0,
            paint_ops: 0,
        }
    }
}

thread_local! {
    static STATS: RefCell<Stats> = RefCell::new(Stats::default());
}

fn with(f: impl FnOnce(&mut Stats)) {
    if enabled() {
        STATS.with(|s| f(&mut s.borrow_mut()));
    }
}

/// A timestamp when tracing, for [`record`].
pub(crate) fn start() -> Option<Instant> {
    enabled().then(Instant::now)
}

/// Records one phase that began at `at`.
pub(crate) fn record(step: Step, at: Option<Instant>) {
    let Some(at) = at else { return };
    let d = at.elapsed();
    with(|s| {
        s.phases[step as usize].add(d);
        match step {
            Step::Draw => s.draws += 1,
            Step::Present => s.presents += 1,
            _ => {}
        }
    });
    if matches!(step, Step::Present) {
        flush();
    }
}

/// Records the phase that began at `at` and starts the next one.
pub(crate) fn next(step: Step, at: Option<Instant>) -> Option<Instant> {
    record(step, at);
    start()
}

/// Records a present that began at `at` of a scene with `paint_ops` operations.
pub(crate) fn presented(at: Option<Instant>, paint_ops: usize) {
    with(|s| s.paint_ops = s.paint_ops.max(paint_ops));
    record(Step::Present, at);
}

/// A cached view was rebuilt (`true`) or replayed from its last frame.
pub(crate) fn view(rebuilt: bool) {
    with(|s| if rebuilt { s.rebuilt += 1 } else { s.reused += 1 });
}

fn flush() {
    STATS.with(|s| {
        let mut s = s.borrow_mut();
        if s.since.elapsed() < Duration::from_secs(1) {
            return;
        }
        let ms = |p: &Phase, n: u32| {
            format!(
                "{:.2}/{:.2}",
                p.sum.as_secs_f64() * 1000.0 / n.max(1) as f64,
                p.max.as_secs_f64() * 1000.0
            )
        };
        let secs = s.since.elapsed().as_secs_f64();
        let busy: Duration = s.phases[Step::Draw as usize].sum + s.phases[Step::Present as usize].sum;
        eprintln!(
            "anim-trace: draws={} presents={} busy={:.1}% layout={} prepaint={} paint={} draw={} present={} views_rebuilt={} views_reused={} paint_ops={}",
            s.draws,
            s.presents,
            busy.as_secs_f64() * 100.0 / secs,
            ms(&s.phases[Step::Layout as usize], s.draws),
            ms(&s.phases[Step::Prepaint as usize], s.draws),
            ms(&s.phases[Step::Paint as usize], s.draws),
            ms(&s.phases[Step::Draw as usize], s.draws),
            ms(&s.phases[Step::Present as usize], s.presents),
            s.rebuilt,
            s.reused,
            s.paint_ops,
        );
        *s = Stats::default();
    });
}
