//! Glyphs moved by the scene like a timed svg.
//!
//! Text painted inside [`Window::with_glyph_animation`] is inserted as animated
//! monochrome sprites, so a text spinner advances at present time without its
//! view being drawn again.

use std::cell::Cell;
use std::sync::OnceLock;

use crate::{App, MonochromeSprite, Pixels, Scene, SpriteAnimation, TimedTransformation, Window, point};

thread_local! {
    static ANIMATION: Cell<Option<(TimedTransformation, f32)>> = const { Cell::new(None) };
}

impl Window {
    /// Paints `f`'s monochrome glyphs with `animation`: later frames only move
    /// or fade them in the scene and present it again.
    pub fn with_glyph_animation<R>(
        &mut self,
        animation: TimedTransformation,
        f: impl FnOnce(&mut Self) -> R,
    ) -> R {
        let outer = ANIMATION.replace(Some((animation, self.scale_factor())));
        let result = f(self);
        ANIMATION.set(outer);
        result
    }
}

/// Whether glyphs painted now are animated, so they must not be subpixel sprites.
pub(crate) fn active() -> bool {
    ANIMATION.get().is_some()
}

/// Inserts a glyph's sprite, with the current glyph animation if there is one.
pub(crate) fn insert(scene: &mut Scene, sprite: MonochromeSprite) {
    let Some((timed, scale_factor)) = ANIMATION.get() else {
        scene.insert_primitive(sprite);
        return;
    };
    let c = sprite.bounds.center();
    let center = point(Pixels(c.x.0 / scale_factor), Pixels(c.y.0 / scale_factor));
    scene.insert_animated_sprite(sprite, SpriteAnimation::new(timed, center, scale_factor));
}

/// [`crate::Easing::Slot`]`(index, count)`: 1 during part `index` of `count` equal parts of a pass, else 0.
pub(crate) fn slot(delta: f32, index: u16, count: u16) -> f32 {
    let at = (delta * count.max(1) as f32).floor() as u16;
    if at.min(count.saturating_sub(1)) == index { 1. } else { 0. }
}

#[cfg(any(test, feature = "test-support", feature = "render-to-image"))]
/// Before a capture, poses animated sprites as a present would, unless `HERDR_ANIM_SCENE=0`.
pub(crate) fn pose_for_capture(window: &mut Window, cx: &App) {
    static ON: OnceLock<bool> = OnceLock::new();
    if *ON.get_or_init(|| std::env::var_os("HERDR_ANIM_SCENE").is_none_or(|v| v != "0")) {
        window.advance_scene_animations(cx);
    }
}
