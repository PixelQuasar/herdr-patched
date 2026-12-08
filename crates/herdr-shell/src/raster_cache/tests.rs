use std::{cell::RefCell, collections::HashSet, ops::Deref as _, rc::Rc};

use gpui::{
    AppContext as _, Modifiers, MouseButton, MouseMoveEvent, PlatformInput, ScrollDelta, ScrollWheelEvent, TestAppContext, TouchPhase, VisualTestContext, point, px,
};

use crate::{ScriptView, ShellRuntime};

const CHAT: &str = r##"
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextView, ScrollHandle } from "gpui-base";

const CENTERED = "__ALIGN__".length > 0;
const words = "scroll frame layout prepaint paint queue event view cache chat window display".split(" ");
function sentence(seed, n) {
  let out = [];
  for (let i = 0; i < n; i++) out.push(words[(seed * 7 + i * 13) % words.length]);
  return out.join(" ") + ".";
}

export default class Chat extends View {
  init() {
    this.handle = ScrollHandle.new();
    this.clicked = [];
    this.dim = false;
    this.deco = false;
    this.wheels = 0;
    this.messages = [];
    for (let i = 0; i < 40; i++) {
      const paras = [];
      for (let p = 0; p < 1 + (i % 3); p++) paras.push(sentence(i + p, 10 + ((i * 5 + p) % 25)));
      this.messages.push(`## Answer ${i}\n\n` + paras.join("\n\n") + "\n\n- one\n- `two`");
    }
  }
  render(cx) {
    return v_flex().size_full().text_color(this.dim ? "#888888" : "#eeeeee")
      .when(this.deco, (el) => el.underline().text_center())
      .on_scroll_wheel((_e, cx) => {
        this.wheels += 1;
        if (this.wheels % 9 === 4) { this.dim = !this.dim; cx.notify(); }
        if (this.wheels === 5) { this.deco = !this.deco; cx.notify(); }
      })
      .child(h_flex().h(30)
        .child(div().id("dim").w(60).h(30).on_click((_e, cx) => { this.dim = !this.dim; cx.notify(); }).child("dim"))
        .child(div().child(`clicked=${this.clicked.join(",")}`)))
      .child(v_flex().id("content").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.handle).gap(8).px(10)__ALIGN__
        .children(this.messages.map((m, i) => this.row(m, i))));
  }
  row(m, i) {
    const kind = i % 5;
    const base = kind === 3 ? h_flex().items_start().gap(6) : div();
    let row = base.id(`row-${i}`)
      .on_mouse_down("right", (e, cx) => { this.clicked.push(`r${i}@${Math.round(e.position.y)}`); cx.notify(); })
      .on_click((_e, cx) => { this.clicked.push(`e${i}`); cx.notify(); })
      .mb(i % 3 === 0 ? 12 : 0).rounded(6).bg(i % 2 ? "#202020" : "#262626");
    row = CENTERED && i === 38 ? row.overflow_hidden() : row.flex_none();
    if (i % 11 === 10) row = row.hidden();
    row = kind === 2 ? row.w_1_2() : i % 7 === 5 ? row.mx_1_4() : i % 7 === 6 ? row.max_w_1_2() : row.w_full();
    if (kind === 1) row = row.mt(6).mx(8);
    if (kind === 4) row = row.relative().child(div().id(`badge-${i}`).absolute().top(i % 10 === 9 ? -100 : -6).right(4).w(16).h(16).bg("#aa3333")
      .on_click((_e, cx) => { this.clicked.push(`g${i}`); cx.notify(); }));
    const text = TextView.markdown(`md-${i}`, m);
    return row
      .child(kind === 3 ? div().flex_1().child(text) : text)
      .child(div().id(`b-${i}`).h(20).w(120).cursor_pointer().hover((s) => s.bg("#404040"))
        .on_click((e, cx) => { this.clicked.push(`b${i}`); cx.notify(); }).child(`click ${i}`));
  }
}
"##;

struct Run {
    frames: Vec<Vec<String>>,
    probe: String,
    selected: String,
    replayed: u64,
    views: u64,
}

fn run(cx: &mut TestAppContext, ram: bool, on: bool, scroll_views: bool) -> Run {
    run_in(cx, "", ram, on, scroll_views)
}

fn run_in(cx: &mut TestAppContext, align: &str, ram: bool, on: bool, scroll_views: bool) -> Run {
    super::force(Some(on));
    super::force_scroll(Some(scroll_views));
    crate::ram_cache::force(Some(ram));
    cx.update(crate::init);
    let runtime = ShellRuntime::new_isolated().expect("runtime");
    cx.update(|cx| runtime.set_global(cx));
    let view_type = runtime.load_source("chat.js", &CHAT.replace("__ALIGN__", align)).expect("load");
    let for_view = Rc::clone(&runtime);
    let chat = Rc::new(RefCell::new(None));
    let chat_for_root = Rc::clone(&chat);
    let window = cx.add_window(move |window, cx| {
        let object = for_view.instantiate(&view_type, window, cx).expect("instantiate");
        let view = cx.new(|_| ScriptView::new(for_view, object));
        *chat_for_root.borrow_mut() = Some(view.clone());
        crate::root::ShellRoot::new(view.into(), window, cx)
    });
    let chat = chat.borrow_mut().take().expect("chat view");
    let mut context = VisualTestContext::from_window(*window.deref(), cx);
    let draw = |context: &mut VisualTestContext| {
        context.run_until_parked();
        context.update(|window, cx| window.draw(cx).clear(cx));
    };
    let settle = |context: &mut VisualTestContext| {
        context.update(|window, cx| window.simulate_next_frame(cx));
        draw(context);
    };
    let scroll = |context: &mut VisualTestContext, dy: f32| {
        context.simulate_event(ScrollWheelEvent {
            position: point(px(200.), px(300.)),
            delta: ScrollDelta::Pixels(point(px(0.), px(dy))),
            modifiers: Modifiers::default(),
            touch_phase: TouchPhase::Moved,
            ..Default::default()
        });
    };
    let digest = |context: &mut VisualTestContext| context.update(|window, _| window.raster_frame_digest());
    let mut frames = Vec::new();
    draw(&mut context);
    draw(&mut context);
    for step in 0..12 {
        scroll(&mut context, if step < 8 { -70. } else { 45. });
        draw(&mut context);
        frames.push(digest(&mut context));
    }
    for dy in [-3000., 3000., -3000., 3000.] {
        scroll(&mut context, dy);
        context.update(|window, cx| window.draw(cx).clear(cx));
        frames.push(digest(&mut context));
        draw(&mut context);
        frames.push(digest(&mut context));
    }
    for y in [120., 260., 410.] {
        context.simulate_mouse_move(point(px(40.), px(y)), None, Modifiers::default());
        scroll(&mut context, -37.);
        draw(&mut context);
        frames.push(digest(&mut context));
        context.simulate_mouse_down(point(px(40.), px(y)), MouseButton::Right, Modifiers::default());
        context.simulate_mouse_up(point(px(40.), px(y)), MouseButton::Right, Modifiers::default());
        draw(&mut context);
    }
    for y in [150., 330.] {
        scroll(&mut context, -90.);
        draw(&mut context);
        context.simulate_mouse_down(point(px(40.), px(y)), MouseButton::Right, Modifiers::default());
        context.simulate_mouse_up(point(px(40.), px(y)), MouseButton::Right, Modifiers::default());
        draw(&mut context);
        context.simulate_click(point(px(40.), px(y)), Modifiers::default());
        draw(&mut context);
    }
    settle(&mut context);
    frames.push(digest(&mut context));
    for _ in 0..2 {
        context.simulate_click(point(px(20.), px(15.)), Modifiers::default());
        draw(&mut context);
        frames.push(digest(&mut context));
    }
    let right = context.update(|window, _| window.viewport_size().width) - px(24.);
    for y in [160., 340., 520.] {
        context.simulate_click(point(right, px(y)), Modifiers::default());
        draw(&mut context);
        frames.push(digest(&mut context));
    }
    scroll(&mut context, -120.);
    draw(&mut context);
    context.simulate_mouse_down(point(px(20.), px(100.)), MouseButton::Left, Modifiers::default());
    context.simulate_mouse_move(point(px(300.), px(560.)), MouseButton::Left, Modifiers::default());
    context.simulate_mouse_up(point(px(300.), px(560.)), MouseButton::Left, Modifiers::default());
    draw(&mut context);
    let selected = context.update(gpui_base::TextSelection::selected_text);
    context.update(gpui_base::TextSelection::clear);
    settle(&mut context);
    frames.push(digest(&mut context));
    let stats = context.update(|window, _| window.raster_stats());
    let tree = context
        .update(|_, cx| chat.read(cx).snapshot().map(crate::RenderSnapshot::debug_tree))
        .unwrap_or_default();
    let probe = tree.lines().find(|line| line.contains("clicked=")).unwrap_or_default().trim().to_owned();
    super::force(None);
    super::force_scroll(None);
    crate::ram_cache::force(None);
    Run { frames, probe, selected, replayed: stats.replayed, views: stats.views }
}

/// Where the scrollbar thumb sits, in device pixels: a replay moves it by
/// the scroll, while a live frame also resizes it to rows measured meanwhile.
const THUMB_X: f32 = 3800.;

/// Whether two digest lines name the same thing within half a device pixel,
/// or a device pixel for the scrollbar thumb.
fn close(a: &str, b: &str) -> bool {
    let (a, b): (Vec<_>, Vec<_>) = (a.split(' ').collect(), b.split(' ').collect());
    let thumb = a.first() == Some(&"Quad") && a.get(1).and_then(|x| x.parse::<f32>().ok()).is_some_and(|x| x >= THUMB_X);
    let tolerance = if thumb { 2. } else { 0.5 };
    a.len() == b.len()
        && a.iter().zip(&b).all(|(a, b)| match (a.parse::<f32>(), b.parse::<f32>()) {
            (Ok(a), Ok(b)) => (a - b).abs() <= tolerance,
            _ => a == b,
        })
}

fn is_thumb(line: &str) -> bool {
    line.strip_prefix("Quad ").and_then(|rest| rest.split(' ').next()).and_then(|x| x.parse::<f32>().ok()).is_some_and(|x| x >= THUMB_X)
}

/// A frame without the scrollbar, whose fade-in runs on the wall clock, and
/// the scrollbar's quads when it shows.
fn split_thumb(frame: &[String]) -> (Vec<String>, Vec<String>) {
    let thumb: Vec<String> = frame.iter().filter(|line| is_thumb(line)).cloned().collect();
    let mut rest: Vec<String> = Vec::new();
    for line in frame.iter().filter(|line| !is_thumb(line)) {
        if line == "end layer" && rest.last().is_some_and(|last| last == "start layer") {
            rest.pop();
        } else {
            rest.push(line.clone());
        }
    }
    (rest, thumb)
}

fn assert_like(live: &Run, replayed: &Run) {
    assert_eq!(live.frames.len(), replayed.frames.len());
    let mut fading = 0;
    for (index, (live, replayed)) in live.frames.iter().zip(&replayed.frames).enumerate() {
        let ((live, live_thumb), (replayed, replayed_thumb)) = (split_thumb(live), split_thumb(replayed));
        if !live_thumb.is_empty() && !replayed_thumb.is_empty() {
            let same = live_thumb.len() == replayed_thumb.len() && live_thumb.iter().zip(&replayed_thumb).all(|(a, b)| close(a, b));
            assert!(same, "frame {index}: thumb {replayed_thumb:?} instead of {live_thumb:?}");
        } else if live_thumb.is_empty() != replayed_thumb.is_empty() {
            fading += 1;
        }
        if let Some(at) = (0..live.len().max(replayed.len())).find(|&at| !matches!((live.get(at), replayed.get(at)), (Some(a), Some(b)) if close(a, b))) {
            let around = |frame: &[String]| frame[at.saturating_sub(2)..(at + 3).min(frame.len())].to_vec();
            panic!("frame {index} differs at line {at} of {} vs {}\nlive: {:#?}\nreplayed: {:#?}", live.len(), replayed.len(), around(&live), around(&replayed));
        }
    }
    assert!(fading <= 1, "the scrollbar thumb shows in one run and not the other on {fading} frames");
    let shown = |run: &Run| run.frames.iter().filter(|frame| !split_thumb(frame).1.is_empty()).count();
    assert!(shown(live) * 2 >= live.frames.len(), "the scrollbar thumb shows on too few frames to compare");
    assert!(live.probe.matches('@').count() >= 3, "too few clicks heard: {}", live.probe);
    assert!(live.probe.contains(",e"), "no click on a row's right edge: {}", live.probe);
    assert_eq!(replayed.probe, live.probe);
    assert!(live.selected.contains("Answer"), "nothing selected: {:?}", live.selected);
    assert_eq!(replayed.selected, live.selected);
}

#[gpui::test]
fn lazy_rows_draw_and_hit_like_live_ones(cx: &mut TestAppContext) {
    let live = run(cx, false, false, false);
    let lazy = run(cx, true, false, false);
    assert_eq!(lazy.replayed, 0);
    assert_like(&live, &lazy);
}

#[gpui::test]
fn replayed_rows_draw_and_hit_like_live_ones(cx: &mut TestAppContext) {
    let live = run(cx, false, false, false);
    let replayed = run(cx, true, true, false);
    println!("\n[raster-cache] rows replayed: {}, frames compared: {}\n", replayed.replayed, replayed.frames.len());
    assert_eq!(live.replayed, 0);
    assert!(replayed.replayed > 0, "no row was replayed");
    assert_eq!(replayed.views, 0);
    assert_like(&live, &replayed);
}

#[gpui::test]
fn replayed_views_draw_and_hit_like_live_ones(cx: &mut TestAppContext) {
    let live = run(cx, false, false, true);
    let replayed = run(cx, true, true, true);
    println!("\n[raster-cache] views replayed: {}, rows: {}, frames compared: {}\n", replayed.views, replayed.replayed, replayed.frames.len());
    assert_eq!(live.views, 0);
    assert!(replayed.views > 0, "no view was replayed");
    assert_like(&live, &replayed);
}

#[gpui::test]
fn rows_of_a_centered_column_draw_and_hit_like_live_ones(cx: &mut TestAppContext) {
    let live = run_in(cx, ".items_center()", false, false, false);
    let lazy = run_in(cx, ".items_center()", true, false, false);
    assert_like(&live, &lazy);
    let replayed = run_in(cx, ".items_center()", true, true, true);
    assert_like(&live, &replayed);
}

/// Replays rows by scrolling, each wheel event drawing a frame, then sends
/// `input`. Returns what the frame drawn for the input did.
fn after_a_replay(cx: &mut TestAppContext, input: impl FnOnce(&mut VisualTestContext)) -> gpui::RasterStats {
    super::force(Some(true));
    super::force_scroll(Some(false));
    crate::ram_cache::force(Some(true));
    cx.update(crate::init);
    let runtime = ShellRuntime::new_isolated().expect("runtime");
    cx.update(|cx| runtime.set_global(cx));
    let view_type = runtime.load_source("chat.js", &CHAT.replace("__ALIGN__", "")).expect("load");
    let window = cx.add_window(move |window, cx| {
        let object = runtime.instantiate(&view_type, window, cx).expect("instantiate");
        let view = cx.new(|_| ScriptView::new(runtime, object));
        crate::root::ShellRoot::new(view.into(), window, cx)
    });
    let mut context = VisualTestContext::from_window(*window.deref(), cx);
    let scroll = |context: &mut VisualTestContext| {
        context.simulate_event(ScrollWheelEvent {
            position: point(px(200.), px(300.)),
            delta: ScrollDelta::Pixels(point(px(0.), px(-37.))),
            modifiers: Modifiers::default(),
            touch_phase: TouchPhase::Moved,
            ..Default::default()
        });
    };
    let stats = |context: &mut VisualTestContext| context.update(|window, _| window.raster_stats());
    for _ in 0..6 {
        scroll(&mut context);
    }
    stats(&mut context);
    scroll(&mut context);
    assert!(stats(&mut context).replayed > 0, "the last frame replayed no row");
    input(&mut context);
    let by_input = stats(&mut context);
    super::force(None);
    super::force_scroll(None);
    crate::ram_cache::force(None);
    by_input
}

/// The colours of the quads a frame paints.
fn quad_colors(context: &mut VisualTestContext) -> HashSet<String> {
    let digest = context.update(|window, _| window.raster_frame_digest());
    digest.iter().filter(|line| line.starts_with("Quad ")).filter_map(|line| line.rsplit(' ').next().map(str::to_owned)).collect()
}

#[gpui::test]
fn a_hover_on_a_replayed_frame_restyles_the_button_and_a_move_within_it_keeps_replaying(cx: &mut TestAppContext) {
    let mut restyled = Vec::new();
    let drawn = after_a_replay(cx, |context| {
        let button = context
            .update(|window, _| window.raster_frame_digest())
            .iter()
            .filter_map(|line| {
                let numbers: Vec<f32> = line.strip_prefix("hitbox ")?.split(' ').take(4).map(|x| x.parse().ok()).collect::<Option<_>>()?;
                (numbers[2] == 120. && numbers[3] == 20. && (100. ..400.).contains(&numbers[1])).then_some(numbers)
            })
            .next()
            .expect("no button on screen");
        let at = point(px(button[0] + 60.), px(button[1] + 10.));
        let wheel = |context: &mut VisualTestContext, at| {
            context.simulate_event(ScrollWheelEvent {
                position: at,
                delta: ScrollDelta::Pixels(point(px(0.), px(-2.))),
                modifiers: Modifiers::default(),
                touch_phase: TouchPhase::Moved,
                ..Default::default()
            });
        };
        let before = quad_colors(context);
        context.simulate_mouse_move(at, None, Modifiers::default());
        restyled.extend(quad_colors(context).difference(&before).cloned());
        wheel(context, at);
        wheel(context, at);
        assert!(context.update(|window, _| window.raster_stats()).replayed > 0, "the wheel after the hover replayed no row");
        let within = point(at.x + px(5.), at.y);
        context.update(|window, cx| {
            window.dispatch_event(PlatformInput::MouseMove(MouseMoveEvent { position: within, pressed_button: None, modifiers: Modifiers::default() }), cx)
        });
        wheel(context, within);
        let after = quad_colors(context);
        assert!(restyled.iter().all(|color| after.contains(color)), "the wheel dropped the hover colour");
    });
    assert!(!restyled.is_empty(), "the hovered button kept its colour");
    assert!(drawn.replayed > 0, "a move within the hovered button stopped the replay");
}

#[gpui::test]
fn a_press_on_a_replayed_frame_draws_a_live_one_first(cx: &mut TestAppContext) {
    let drawn = after_a_replay(cx, |context| {
        context.simulate_mouse_down(point(px(40.), px(300.)), MouseButton::Right, Modifiers::default());
        context.simulate_mouse_up(point(px(40.), px(300.)), MouseButton::Right, Modifiers::default());
    });
    assert!(drawn.captured > 0, "the press drew no live frame");
    assert_eq!(drawn.replayed, 0);
}

#[gpui::test]
fn a_closed_window_leaves_no_cache_behind(cx: &mut TestAppContext) {
    super::force(Some(true));
    crate::ram_cache::force(Some(true));
    cx.update(crate::init);
    let runtime = ShellRuntime::new_isolated().expect("runtime");
    cx.update(|cx| runtime.set_global(cx));
    let view_type = runtime.load_source("chat.js", &CHAT.replace("__ALIGN__", "")).expect("load");
    let open = |cx: &mut TestAppContext| {
        let (runtime, view_type) = (Rc::clone(&runtime), view_type.clone());
        let window = cx.add_window(move |window, cx| {
            let object = runtime.instantiate(&view_type, window, cx).expect("instantiate");
            let view = cx.new(|_| ScriptView::new(runtime, object));
            crate::root::ShellRoot::new(view.into(), window, cx)
        });
        let mut context = VisualTestContext::from_window(*window.deref(), cx);
        context.update(|window, cx| window.draw(cx).clear(cx));
        window
    };
    let before = gpui::Window::raster_cached_windows();
    let first = open(cx);
    let second = open(cx);
    assert_eq!(gpui::Window::raster_cached_windows(), before + 2);
    first.update(cx, |_, window, _| window.remove_window()).expect("close");
    cx.run_until_parked();
    VisualTestContext::from_window(*second.deref(), cx).update(|window, cx| window.draw(cx).clear(cx));
    super::force(None);
    crate::ram_cache::force(None);
    assert_eq!(gpui::Window::raster_cached_windows(), before + 1);
}

const MOVES: &str = r#"
import { View, div } from "gpui-kit";
import { v_flex, Button, ScrollHandle } from "gpui-base";

export default class Moves extends View {
  init() {
    this.handle = ScrollHandle.new();
    this.moves = [];
  }
  render(cx) {
    return v_flex().size_full()
      .child(div().h(30).flex().child(Button.new("probe").h(30).on_click((_e, cx) => cx.notify()).child(`moves=${this.moves.join(",")}`)))
      .child(v_flex().id("list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle)
        .children(Array.from({ length: 120 }, (_, i) => div().id(`r${i}`).h(40).flex_none()
          .on_mouse_move((e, _cx) => { this.moves.push(`${i}:${Math.round(e.local_position.y)}`); })
          .child(`row ${i}`))));
  }
}
"#;

/// The rows and row-local heights a script's `on_mouse_move` saw for moves
/// sent between wheel turns, without a frame drawn for the moves; and how
/// many rows and views replayed.
fn moves_after_wheels(cx: &mut TestAppContext, on: bool, scroll_views: bool) -> (String, gpui::RasterStats) {
    super::force(Some(on));
    super::force_scroll(Some(scroll_views));
    crate::ram_cache::force(Some(true));
    cx.update(crate::init);
    let runtime = ShellRuntime::new_isolated().expect("runtime");
    cx.update(|cx| runtime.set_global(cx));
    let view_type = runtime.load_source("moves.js", MOVES).expect("load");
    let for_view = Rc::clone(&runtime);
    let moves = Rc::new(RefCell::new(None));
    let moves_for_root = Rc::clone(&moves);
    let window = cx.add_window(move |window, cx| {
        let object = for_view.instantiate(&view_type, window, cx).expect("instantiate");
        let view = cx.new(|_| ScriptView::new(for_view, object));
        *moves_for_root.borrow_mut() = Some(view.clone());
        crate::root::ShellRoot::new(view.into(), window, cx)
    });
    let view = moves.borrow_mut().take().expect("moves view");
    let mut context = VisualTestContext::from_window(*window.deref(), cx);
    context.run_until_parked();
    context.update(|window, cx| window.draw(cx).clear(cx));
    let mut stats = gpui::RasterStats::default();
    for step in 0..8 {
        context.simulate_event(ScrollWheelEvent {
            position: point(px(200.), px(300.)),
            delta: ScrollDelta::Pixels(point(px(0.), px(-23.))),
            modifiers: Modifiers::default(),
            touch_phase: TouchPhase::Moved,
            ..Default::default()
        });
        let drawn = context.update(|window, _| window.raster_stats());
        stats.replayed += drawn.replayed;
        stats.views += drawn.views;
        let position = point(px(60.), px(300. + step as f32));
        context.update(|window, cx| {
            window.dispatch_event(PlatformInput::MouseMove(MouseMoveEvent { position, pressed_button: None, modifiers: Modifiers::default() }), cx)
        });
    }
    context.simulate_click(point(px(12.), px(15.)), Modifiers::default());
    context.run_until_parked();
    context.update(|window, cx| window.draw(cx).clear(cx));
    let tree = context.update(|_, cx| view.read(cx).snapshot().map(crate::RenderSnapshot::debug_tree)).unwrap_or_default();
    super::force(None);
    super::force_scroll(None);
    crate::ram_cache::force(None);
    (tree.lines().find(|line| line.contains("moves=")).unwrap_or_default().trim().to_owned(), stats)
}

#[gpui::test]
fn a_move_after_a_wheel_reaches_a_replayed_row_where_it_is(cx: &mut TestAppContext) {
    let (live, _) = moves_after_wheels(cx, false, false);
    let (rows, by_rows) = moves_after_wheels(cx, true, false);
    let (views, by_views) = moves_after_wheels(cx, true, true);
    println!("\n[moves] live  {live}\n[moves] rows  {rows}\n[moves] views {views}\n");
    assert!(live.matches(':').count() >= 8, "too few moves heard: {live}");
    assert!(by_rows.replayed > 0, "no row replayed");
    assert!(by_views.views > 0, "no view replayed");
    assert_eq!(rows, live, "replayed rows");
    assert_eq!(views, live, "replayed views");
}
