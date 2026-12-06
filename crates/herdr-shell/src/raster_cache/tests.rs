use std::{cell::RefCell, ops::Deref as _, rc::Rc};

use gpui::{
    AppContext as _, Modifiers, MouseButton, ScrollDelta, ScrollWheelEvent, TestAppContext, TouchPhase, VisualTestContext, point, px,
};

use crate::{ScriptView, ShellRuntime};

const CHAT: &str = r##"
import { View, div } from "gpui-kit";
import { v_flex, TextView, ScrollHandle } from "gpui-base";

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
    this.messages = [];
    for (let i = 0; i < 40; i++) {
      const paras = [];
      for (let p = 0; p < 1 + (i % 3); p++) paras.push(sentence(i + p, 10 + ((i * 5 + p) % 25)));
      this.messages.push(`## Answer ${i}\n\n` + paras.join("\n\n") + "\n\n- one\n- `two`");
    }
  }
  render(cx) {
    return v_flex().size_full()
      .child(div().h(30).child(`clicked=${this.clicked.join(",")}`))
      .child(v_flex().id("content").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.handle).gap(8).px(10)
        .children(this.messages.map((m, i) => this.row(m, i))));
  }
  row(m, i) {
    return div().id(`row-${i}`).on_mouse_down("right", (e, cx) => { this.clicked.push(`r${i}@${Math.round(e.position.y)}`); cx.notify(); }).w_full().flex_none().mb(i % 3 === 0 ? 12 : 0).rounded(6).bg(i % 2 ? "#202020" : "#262626")
      .child(TextView.markdown(`md-${i}`, m))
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

fn run(cx: &mut TestAppContext, on: bool, scroll_views: bool) -> Run {
    super::force(Some(on));
    super::force_scroll(Some(scroll_views));
    crate::ram_cache::force(Some(true));
    cx.update(crate::init);
    let runtime = ShellRuntime::new_isolated().expect("runtime");
    cx.update(|cx| runtime.set_global(cx));
    let view_type = runtime.load_source("chat.js", CHAT).expect("load");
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

fn assert_like(live: &Run, replayed: &Run) {
    assert_eq!(live.frames.len(), replayed.frames.len());
    for (index, (live, replayed)) in live.frames.iter().zip(&replayed.frames).enumerate() {
        let only_live: Vec<_> = live.iter().filter(|line| !replayed.iter().any(|other| close(line, other))).take(6).collect();
        let only_replayed: Vec<_> = replayed.iter().filter(|line| !live.iter().any(|other| close(line, other))).take(6).collect();
        if live.len() != replayed.len() || !only_live.is_empty() || !only_replayed.is_empty() {
            panic!("frame {index} differs: {} vs {} lines\nlive only: {only_live:#?}\nreplayed only: {only_replayed:#?}", live.len(), replayed.len());
        }
    }
    assert!(live.probe.matches('@').count() >= 4, "too few clicks heard: {}", live.probe);
    assert_eq!(replayed.probe, live.probe);
    assert!(live.selected.contains("Answer"), "nothing selected: {:?}", live.selected);
    assert_eq!(replayed.selected, live.selected);
}

#[gpui::test]
fn replayed_rows_draw_and_hit_like_live_ones(cx: &mut TestAppContext) {
    let live = run(cx, false, false);
    let replayed = run(cx, true, false);
    println!("\n[raster-cache] rows replayed: {}, frames compared: {}\n", replayed.replayed, replayed.frames.len());
    assert_eq!(live.replayed, 0);
    assert!(replayed.replayed > 0, "no row was replayed");
    assert_eq!(replayed.views, 0);
    assert_like(&live, &replayed);
}

#[gpui::test]
fn replayed_views_draw_and_hit_like_live_ones(cx: &mut TestAppContext) {
    let live = run(cx, false, true);
    let replayed = run(cx, true, true);
    println!("\n[raster-cache] views replayed: {}, rows: {}, frames compared: {}\n", replayed.views, replayed.replayed, replayed.frames.len());
    assert_eq!(live.views, 0);
    assert!(replayed.views > 0, "no view was replayed");
    assert_like(&live, &replayed);
}
