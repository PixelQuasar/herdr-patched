//! ANIM-REDRAW: `spin` and `frames` advanced by the scene at present time.
//!
//! GPUI moves animated sprites in the scene it already has before each present,
//! so a step costs one present and no draw of any view. `HERDR_ANIM_SCENE=0`
//! keeps the older redraw-per-step paths for comparison; `spin` or `frames`
//! moves only that one to the scene.

use std::time::Duration;

use gpui::{
    AnyElement, App, Bounds, Easing, Element, ElementId, GlobalElementId, Hsla, InspectorElementId,
    IntoElement, LayoutId, Pixels, Refineable as _, SharedString, ShapedLine, Style, StyleRefinement, Styled,
    TextAlign, TimedTransformation, Transformation, Window, px,
};

/// What `HERDR_ANIM_SCENE` can keep on the older path.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Spin,
    Frames,
}

/// Whether `kind` runs in the scene.
fn enabled(kind: Kind) -> bool {
    static ON: std::sync::OnceLock<(bool, bool)> = std::sync::OnceLock::new();
    let (spin, frames) = *ON.get_or_init(|| parse_switch(std::env::var("HERDR_ANIM_SCENE").ok().as_deref()));
    if kind == Kind::Spin { spin } else { frames }
}

/// `HERDR_ANIM_SCENE`: unset or `1` both, `0` neither, `spin` or `frames` one.
fn parse_switch(value: Option<&str>) -> (bool, bool) {
    match value {
        Some("0") => (false, false),
        Some("spin") => (true, false),
        Some("frames") => (false, true),
        _ => (true, true),
    }
}

/// How often a spinner's pose changes, as `spin` always stepped.
const SPIN_FPS: f32 = 10.0;

/// `spin(ms, { scale, fps })`: the scene path only; the older paths ignore it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct SpinOptions {
    /// Drawn this many times the laid-out size, rasterized at the laid-out size.
    pub scale: f32,
    pub fps: f32,
}

impl SpinOptions {
    /// The bridged `[scale, fps]` the prelude checked; `None` out of range.
    pub(crate) fn parse(args: &[crate::value::Bridged]) -> Option<Self> {
        let [crate::value::Bridged::Number(scale), crate::value::Bridged::Number(fps)] = args else {
            return None;
        };
        (*scale > 0. && *scale <= 64. && (1. ..=120.).contains(fps)).then(|| Self { scale: *scale as f32, fps: *fps as f32 })
    }
}

/// Wraps the prelude's `spin` to also take `{ scale, fps }`, checked here once.
pub(crate) const SPIN_OPTIONS_JS: &str = r#"
globalThis.__herdrSpinOptions = (spin) => function (ms, options) {
  spin.call(this, ms);
  if (options == null) return this;
  const scale = options.scale ?? 1;
  const fps = options.fps ?? 10;
  if (!(scale > 0 && scale <= 64)) throw new RangeError("spin scale must be above 0 and at most 64");
  if (!(fps >= 1 && fps <= 120)) throw new RangeError("spin fps must be from 1 to 120");
  __apply(this.__id, "spin", [Math.max(100, ms ?? 1000), scale, fps]);
  return this;
};
"#;

/// A turn every `ms`, for an svg's `with_timed_transformation`.
fn spin(ms: f64, options: Option<SpinOptions>) -> TimedTransformation {
    let SpinOptions { scale, fps } = options.unwrap_or(SpinOptions { scale: 1., fps: SPIN_FPS });
    TimedTransformation::rotation(Duration::from_secs_f64(ms / 1000.0), Transformation::scale(gpui::size(scale, scale)))
        .with_max_fps(fps)
}

/// The svg at `path` turned by the scene when it `spin`s.
pub(crate) fn spin_svg(
    spin_ms: Option<f64>,
    options: Option<SpinOptions>,
    path: &SharedString,
    refinement: &StyleRefinement,
    color: Hsla,
) -> Option<AnyElement> {
    let ms = spin_ms.filter(|_| enabled(Kind::Spin))?;
    let mut image = gpui::svg().path(path.clone()).with_timed_transformation(spin(ms, options));
    image.style().refine(refinement);
    image.style().text.color = Some(color);
    Some(image.into_any_element())
}

/// Takes `frames` out of `behavior` when the scene flips them, so no wake is
/// scheduled for them, and answers the element that shows them.
pub(crate) fn take_flipbook<B>(
    mut behavior: B,
    frames: impl FnOnce(&mut B) -> &mut Option<(f64, Vec<String>)>,
) -> (Option<AnyElement>, B) {
    let slot = frames(&mut behavior);
    let flipbook = slot.as_ref().and_then(|(ms, list)| flipbook(list, *ms));
    if flipbook.is_some() {
        *slot = None;
    }
    (flipbook, behavior)
}

/// The node's children: the flipbook alone when there is one.
pub(crate) fn or_flipbook<C: FromIterator<AnyElement>>(flipbook: Option<AnyElement>, children: C) -> C {
    match flipbook {
        Some(flipbook) => std::iter::once(flipbook).collect(),
        None => children,
    }
}

/// The longest frame the scene flips: a spinner glyph or two, laid out as the
/// text path would and never wrapped.
const FLIP_CHARS: usize = 3;

/// The element showing `frames` in turn, one every `ms`, when the scene can
/// flip them: each frame is a few plain glyphs.
fn flipbook(frames: &[String], ms: f64) -> Option<AnyElement> {
    let flips = |f: &String| f.chars().count() <= FLIP_CHARS && !f.chars().any(char::is_whitespace) && !has_emoji(f);
    if !enabled(Kind::Frames) || frames.is_empty() || frames.len() > usize::from(u16::MAX) || !frames.iter().all(flips) {
        return None;
    }
    Some(
        Flipbook {
            frames: frames.iter().map(|f| SharedString::from(f.clone())).collect(),
            ms,
        }
        .into_any_element(),
    )
}

/// Color glyphs are image sprites, which the scene doesn't animate.
fn has_emoji(text: &str) -> bool {
    text.chars().any(|c| {
        let c = c as u32;
        c == 0xFE0F || (0x1F000..=0x1FAFF).contains(&c) || (0x2600..=0x27BF).contains(&c)
    })
}

struct Flipbook {
    frames: Vec<SharedString>,
    ms: f64,
}

impl Element for Flipbook {
    type RequestLayoutState = (Vec<ShapedLine>, Pixels);
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let text = window.text_style();
        let font_size = text.font_size.to_pixels(window.rem_size());
        let line_height = text.line_height_in_pixels(window.rem_size());
        let lines: Vec<ShapedLine> = self
            .frames
            .iter()
            .map(|f| {
                let run = text.to_run(f.len());
                window.text_system().shape_line(f.clone(), font_size, &[run], None)
            })
            .collect();
        let width = lines.iter().map(|l| l.width).fold(px(0.), Pixels::max);
        let mut style = Style::default();
        style.size.width = width.into();
        style.size.height = line_height.into();
        style.flex_shrink = 0.;
        (window.request_layout(style, [], cx), (lines, line_height))
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        _: &mut Window,
        _: &mut App,
    ) {
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (lines, line_height): &mut Self::RequestLayoutState,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        let count = lines.len() as u16;
        let period = Duration::from_secs_f64(self.ms * lines.len() as f64 / 1000.0);
        let fps = (1000.0 / self.ms) as f32;
        if cx.reduce_motion() || count == 1 {
            let _ = lines[0].paint(bounds.origin, *line_height, TextAlign::Left, None, window, cx);
            return;
        }
        for (index, line) in lines.iter().enumerate() {
            let shown = TimedTransformation::new(period)
                .from(Transformation::alpha(0.))
                .to(Transformation::alpha(1.))
                .with_alpha_easing(Easing::Slot(index as u16, count))
                .with_max_fps(fps);
            window.with_glyph_animation(shown, |window| {
                let _ = line.paint(bounds.origin, *line_height, TextAlign::Left, None, window, cx);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_spinners_flip_in_the_scene() {
        let braille: Vec<String> = ["⠋", "⠙", "⠹"].map(String::from).to_vec();
        assert_eq!(flipbook(&braille, 90.).is_some(), enabled(Kind::Frames));
    }

    #[test]
    fn spin_options_take_only_what_the_prelude_allows() {
        use crate::value::Bridged::Number;
        assert_eq!(SpinOptions::parse(&[Number(25.), Number(10.)]), Some(SpinOptions { scale: 25., fps: 10. }));
        assert_eq!(SpinOptions::parse(&[Number(0.), Number(10.)]), None);
        assert_eq!(SpinOptions::parse(&[Number(2.), Number(0.5)]), None);
        assert_eq!(SpinOptions::parse(&[]), None);
    }

    #[test]
    fn the_switch_keeps_either_path() {
        assert_eq!(parse_switch(None), (true, true));
        assert_eq!(parse_switch(Some("0")), (false, false));
        assert_eq!(parse_switch(Some("spin")), (true, false));
        assert_eq!(parse_switch(Some("frames")), (false, true));
    }

    #[test]
    fn color_glyphs_words_and_lines_keep_redrawing_their_view() {
        let moons: Vec<String> = ["🌑", "🌓"].map(String::from).to_vec();
        assert!(flipbook(&moons, 90.).is_none());
        assert!(flipbook(&["a\nb".to_owned()], 90.).is_none());
        assert!(flipbook(&["Working.".to_owned(), "Working..".to_owned()], 90.).is_none());
        assert!(flipbook(&["a b".to_owned()], 90.).is_none());
        assert!(flipbook(&[], 90.).is_none());
        assert!(!has_emoji("⠋ working"));
        assert!(has_emoji("✔\u{FE0F}"));
    }
}
