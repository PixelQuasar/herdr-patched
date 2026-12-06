use std::{cell::RefCell, ops::Deref as _, rc::Rc, time::Instant};

use gpui::{
    AppContext as _, Modifiers, MouseButton, ScrollDelta, ScrollWheelEvent, TestAppContext, TouchPhase, VisualTestContext, point, px,
};

use crate::{ScriptView, ShellRuntime};

const CHAT: &str = r#"
import { View, div } from "gpui-kit";
import { v_flex, Button, TextView, ScrollHandle } from "gpui-base";

const words = "scroll frame layout prepaint paint queue event view cache chat window display".split(" ");
function sentence(seed, n) {
  let out = [];
  for (let i = 0; i < n; i++) out.push(words[(seed * 7 + i * 13) % words.length]);
  return out.join(" ") + ".";
}

export default class Chat extends View {
  init() {
    this.handle = ScrollHandle.new();
    this.sizes = 0;
    this.heights = {};
    this.clicked = [];
    this.probe = "";
    this.messages = [];
    for (let i = 0; i < 40; i++) {
      const paras = [];
      for (let p = 0; p < 1 + (i % 4); p++) paras.push(sentence(i + p, 12 + ((i * 5 + p) % 30)));
      this.messages.push(`## Answer ${i}\n\n` + paras.join("\n\n") + "\n\n- one\n- two");
    }
  }
  render(cx) {
    const o = this.handle.offset(), c = this.handle.content_size(), v = this.handle.viewport_size();
    this.off = Math.max(0, c.height - o.y - v.height);
    const follow = this.stick || this.off <= 1;
    this.log = (this.log ?? "") + `R${Math.round(this.off)}/${Math.round(o.y)}/${Math.round(c.height)}${follow ? "f" : ""} `;
    const heights = Object.keys(this.heights).sort().map((k) => `${k}=${Math.round(this.heights[k])}`).join(",");
    const root = v_flex().size_full()
      .child(div().h(30).flex().child(
        Button.new("probe").h(30).on_click((_e, cx) => cx.notify())
          .child(`off=${Math.round(o.y)} content=${Math.round(c.height)} sizes=${this.sizes} clicked=${this.clicked.join(",")} heights=${heights}`)))
      .child(div().h(0).overflow_hidden().child(`log=${this.log}`))
      .child(div().h(30).flex().child(Button.new("grow").h(30).w(60).on_click((_e, cx) => { this.messages[39] += " more streamed text arrives here"; this.messages[3] += " and an edit"; cx.notify(); }).child("grow"))
        .child(Button.new("type").h(30).w(60).on_click((_e, cx) => { this.messages[39] += " token"; cx.notify(); }).child("type")))
      .child(div().h(30).child(Button.new("jump").h(30).on_click((_e, cx) => { this.handle.scroll_to_item(5); cx.notify(); }).child("jump")))
      .child(v_flex().id("content").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle).gap(8).px(10)
        .children(this.messages.slice(0, 30).map((m, i) => this.row(m, i)))
        .child(v_flex().id("after").w_full().flex_none().gap(8)
          .on_size_change((size, cx) => { this.sizes += 1; this.heights.after = size.height; const o = this.handle.offset(), c = this.handle.content_size(), v = this.handle.viewport_size(); this.log = (this.log ?? "") + `S${Math.round(size.height)}/${Math.round(o.y)}/${Math.round(c.height)} `; if (c.height - o.y - v.height <= 1) { this.stick = true; cx.notify(); } })
          .children(this.messages.slice(30).map((m, i) => this.row(m, 30 + i))))
        .child(div().id("end").flex_none().h(2)));
    if (follow) { this.handle.scroll_to_item(31); this.stick = false; }
    return root;
  }
  row(m, i) {
    return div().id(`row-${i}`).w_full().flex_none().mb(i % 3 === 0 ? 12 : 0)
      .on_click((_e, cx) => { this.clicked.push(i); })
      .on_size_change((size) => { this.sizes += 1; this.heights[`r${String(i).padStart(2, "0")}`] = size.height; })
      .child(TextView.markdown(`md-${i}`, m))
      .child(div().id(`b-${i}`).h(20).on_click((_e, cx) => { this.clicked.push(i); }).child(`click ${i}`));
  }
}
"#;

pub(super) struct Run {
    pub(super) tree: String,
    pub(super) log: String,
    pub(super) per_frame_ms: f64,
    pub(super) stream_frame_ms: f64,
    pub(super) skipped: u64,
    pub(super) selected: String,
    pub(super) skipped_while_selected: u64,
}

pub(super) fn run(cx: &mut TestAppContext, on: bool) -> Run {
    super::force(Some(on));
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
    let scroll = |context: &mut VisualTestContext, dy: f32| {
        context.simulate_event(ScrollWheelEvent {
            position: point(px(200.), px(300.)),
            delta: ScrollDelta::Pixels(point(px(0.), px(dy))),
            modifiers: Modifiers::default(),
            touch_phase: TouchPhase::Moved,
            ..Default::default()
        });
    };
    let skipped_before = super::offscreen::skipped();
    draw(&mut context);
    draw(&mut context);
    for _ in 0..4 {
        scroll(&mut context, -300.);
        draw(&mut context);
    }
    for _ in 0..4 {
        scroll(&mut context, 300.);
        draw(&mut context);
    }
    context.simulate_mouse_down(point(px(20.), px(100.)), MouseButton::Left, Modifiers::default());
    context.simulate_mouse_move(point(px(300.), px(560.)), MouseButton::Left, Modifiers::default());
    context.simulate_mouse_up(point(px(300.), px(560.)), MouseButton::Left, Modifiers::default());
    draw(&mut context);
    let skipped_at_selection = super::offscreen::skipped();
    for _ in 0..3 {
        scroll(&mut context, -1500.);
        draw(&mut context);
    }
    let selected = context.update(gpui_base::TextSelection::selected_text);
    let skipped_while_selected = super::offscreen::skipped() - skipped_at_selection;
    for _ in 0..3 {
        scroll(&mut context, 1500.);
        draw(&mut context);
    }
    context.update(gpui_base::TextSelection::clear);
    draw(&mut context);
    for _ in 0..6 {
        scroll(&mut context, -120.);
        draw(&mut context);
    }
    let started = Instant::now();
    let frames = 60;
    for step in 0..frames {
        scroll(&mut context, if step < frames / 2 { -40. } else { 40. });
        context.update(|window, cx| window.draw(cx).clear(cx));
    }
    let per_frame_ms = started.elapsed().as_secs_f64() * 1000.0 / frames as f64;
    draw(&mut context);
    context.simulate_click(point(px(30.), px(300.)), Modifiers::default());
    draw(&mut context);
    context.simulate_click(point(px(30.), px(75.)), Modifiers::default());
    draw(&mut context);
    for _ in 0..3 {
        scroll(&mut context, -300.);
        draw(&mut context);
    }
    for _ in 0..5 {
        context.simulate_click(point(px(30.), px(45.)), Modifiers::default());
        draw(&mut context);
        scroll(&mut context, 200.);
        draw(&mut context);
    }
    for _ in 0..10 {
        scroll(&mut context, -2000.);
        draw(&mut context);
    }
    let started = Instant::now();
    for _ in 0..frames {
        context.simulate_click(point(px(90.), px(45.)), Modifiers::default());
        context.update(|window, cx| window.draw(cx).clear(cx));
    }
    let stream_frame_ms = started.elapsed().as_secs_f64() * 1000.0 / frames as f64;
    draw(&mut context);
    context.simulate_resize(gpui::size(px(520.), px(600.)));
    draw(&mut context);
    for _ in 0..4 {
        scroll(&mut context, -400.);
        draw(&mut context);
    }
    context.simulate_click(point(px(30.), px(15.)), Modifiers::default());
    draw(&mut context);
    let tree = context
        .update(|_, cx| chat.read(cx).snapshot().map(crate::RenderSnapshot::debug_tree))
        .unwrap_or_default();
    let probe = tree.lines().find(|line| line.contains("off=")).unwrap_or_default().trim().to_owned();
    let log = tree.lines().find(|line| line.contains("log=")).unwrap_or_default().trim().to_owned();
    super::force(None);
    Run { tree: probe, log, per_frame_ms, stream_frame_ms, selected, skipped_while_selected, skipped: super::offscreen::skipped() - skipped_before }
}

#[gpui::test]
fn lazy_rows_change_nothing_a_script_can_see(cx: &mut TestAppContext) {
    let eager = run(cx, false);
    let lazy = run(cx, true);
    println!(
        "\n[ram-cache] scroll frame: eager {:.3} ms, lazy {:.3} ms; streaming frame: eager {:.3} ms, lazy {:.3} ms ({} rows skipped)\n{}\n",
        eager.per_frame_ms, lazy.per_frame_ms, eager.stream_frame_ms, lazy.stream_frame_ms, lazy.skipped, lazy.tree
    );
    assert_eq!(eager.skipped, 0);
    assert!(lazy.skipped > 0, "no row was skipped");
    assert!(!eager.tree.contains("clicked= "), "no row heard its click: {}", eager.tree);
    assert_eq!(lazy.tree, eager.tree);
    assert!(eager.log.contains("S"), "no size change logged: {}", eager.log);
    assert_eq!(lazy.log, eager.log);
    assert!(eager.selected.contains("Answer 1") && eager.selected.contains("Answer 2"), "no selection across rows: {:?}", eager.selected);
    assert_eq!(lazy.selected, eager.selected);
    assert_eq!(lazy.skipped_while_selected, 0);
}
