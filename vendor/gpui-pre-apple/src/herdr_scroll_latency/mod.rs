//! HERDR: SCROLL-LATENCY: scroll latency work for macOS, kept out of upstream files.
//!
//! Upstream files only call the hooks below (`vendor/PATCHES.md` A5–A7, M11).

mod gate;
mod synth;
mod trace;

use objc2::runtime::AnyObject;
use objc2_quartz_core::CAMetalLayer;
use std::time::Instant;

pub use trace::{FrameTrace, ScrollEventTrace};

/// Runs once per display-link tick, before GPUI's frame; `true` skips the tick.
pub fn on_tick(native_window: *mut AnyObject, layer: *mut CAMetalLayer) -> bool {
    synth::maybe_start(native_window);
    let skip = gate::should_skip(layer as usize);
    trace::record_tick(skip);
    skip
}

/// Times one `nextDrawable` call of `MetalRenderer::draw`.
pub struct DrawableWait {
    layer: usize,
    started: Instant,
    with_transaction: bool,
}

impl DrawableWait {
    /// Starts timing before `layer.nextDrawable()` for a present of `scene`.
    pub fn begin(layer: &CAMetalLayer, scene: &gpui::Scene, with_transaction: bool) -> Self {
        trace::record_present(scene);
        let layer = layer as *const CAMetalLayer as usize;
        Self { layer, started: Instant::now(), with_transaction }
    }

    /// Ends timing once `nextDrawable` returned a drawable.
    pub fn end(self) {
        let wait = self.started.elapsed();
        trace::record_drawable_wait(wait, self.with_transaction);
        gate::drawable_waited(self.layer, wait);
    }
}
