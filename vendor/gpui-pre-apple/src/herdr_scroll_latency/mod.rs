//! HERDR: SCROLL-LATENCY: scroll latency work for macOS, kept out of upstream files.
//!
//! Upstream files only call the hooks below (`vendor/PATCHES.md` A5–A6, M11).

mod synth;
mod trace;

use objc2::runtime::AnyObject;
use objc2_quartz_core::CAMetalLayer;
use std::time::Instant;

pub use trace::{FrameTrace, ScrollEventTrace};

/// Runs once per display-link tick, before GPUI's frame; `true` skips the tick.
pub fn on_tick(native_window: *mut AnyObject, _layer: *mut CAMetalLayer) -> bool {
    synth::maybe_start(native_window);
    let skip = false;
    trace::record_tick(skip);
    skip
}

/// Times one `nextDrawable` call of `MetalRenderer::draw`.
pub struct DrawableWait {
    started: Instant,
    with_transaction: bool,
}

impl DrawableWait {
    /// Starts timing before `layer.nextDrawable()` for a present of `scene`.
    pub fn begin(_layer: &CAMetalLayer, scene: &gpui::Scene, with_transaction: bool) -> Self {
        trace::record_present(scene);
        Self { started: Instant::now(), with_transaction }
    }

    /// Ends timing once `nextDrawable` returned a drawable.
    pub fn end(self) {
        trace::record_drawable_wait(self.started.elapsed(), self.with_transaction);
    }
}
