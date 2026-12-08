use std::{cell::RefCell, ops::Deref as _, rc::Rc};

use gpui::{AppContext as _, Modifiers, ScrollDelta, ScrollWheelEvent, TestAppContext, TouchPhase, VisualTestContext, point, px};

use crate::{ScriptView, ShellRuntime};

const LIST: &str = r#"
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Button, ScrollHandle } from "gpui-base";

export default class List extends View {
  init() {
    this.handle = ScrollHandle.new();
    this.widths = {};
    this.clicked = [];
    this.n = 0;
  }
  render(cx) {
    const widths = Object.keys(this.widths).sort().map((k) => `${k}=${[...this.widths[k]].join("|")}`).join(",");
    return v_flex().size_full()
      .child(div().h(30).flex().child(Button.new("probe").h(30).on_click((_e, cx) => { this.n += 1; cx.notify(); }).child(`clicked=${this.clicked.join(",")} widths=${widths}`)))
      .child(v_flex().id("list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle).px(8)
        .children(Array.from({ length: 80 }, (_, i) => h_flex().id(`row-${i}`).h(30).flex_none().gap(9)
          .when(i % 5 === 1, (el) => el.mt(6).mx(8))
          .when(i % 5 === 2, (el) => el.w_1_2())
          .on_size_change((size) => { (this.widths[`r${String(i).padStart(2, "0")}`] ??= new Set()).add(Math.round(size.width)); })
          .on_click((_e, cx) => { this.clicked.push(i); })
          .child(div().child(`space ${i}`))
          .child(div().flex_1())
          .child(div().child(`${this.n}`)))));
  }
}
"#;

fn widths(cx: &mut TestAppContext, ram: bool, raster: bool) -> String {
    super::force(Some(ram));
    crate::raster_cache::force(Some(raster));
    crate::raster_cache::force_scroll(Some(raster));
    cx.update(crate::init);
    let runtime = ShellRuntime::new_isolated().expect("runtime");
    cx.update(|cx| runtime.set_global(cx));
    let view_type = runtime.load_source("list.js", LIST).expect("load");
    let for_view = Rc::clone(&runtime);
    let list = Rc::new(RefCell::new(None));
    let list_for_root = Rc::clone(&list);
    let window = cx.add_window(move |window, cx| {
        let object = for_view.instantiate(&view_type, window, cx).expect("instantiate");
        let view = cx.new(|_| ScriptView::new(for_view, object));
        *list_for_root.borrow_mut() = Some(view.clone());
        crate::root::ShellRoot::new(view.into(), window, cx)
    });
    let list = list.borrow_mut().take().expect("list view");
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
    let settle = |context: &mut VisualTestContext| {
        context.update(|window, cx| window.simulate_next_frame(cx));
        draw(context);
    };
    let rerender = |context: &mut VisualTestContext| {
        context.simulate_click(point(px(30.), px(15.)), Modifiers::default());
        draw(context);
    };
    draw(&mut context);
    draw(&mut context);
    for _ in 0..3 {
        rerender(&mut context);
    }
    for _ in 0..6 {
        scroll(&mut context, -600.);
        draw(&mut context);
    }
    for _ in 0..6 {
        scroll(&mut context, 600.);
        draw(&mut context);
    }
    settle(&mut context);
    for _ in 0..3 {
        rerender(&mut context);
    }
    settle(&mut context);
    let right = context.update(|window, _| window.viewport_size().width) - px(12.);
    context.simulate_click(point(right, px(140.)), Modifiers::default());
    draw(&mut context);
    scroll(&mut context, -5000.);
    draw(&mut context);
    rerender(&mut context);
    rerender(&mut context);
    scroll(&mut context, 5000.);
    draw(&mut context);
    draw(&mut context);
    context.simulate_click(point(px(19.), px(80.)), Modifiers::default());
    draw(&mut context);
    rerender(&mut context);
    let tree = context
        .update(|_, cx| list.read(cx).snapshot().map(crate::RenderSnapshot::debug_tree))
        .unwrap_or_default();
    super::force(None);
    crate::raster_cache::force(None);
    crate::raster_cache::force_scroll(None);
    tree.lines().find(|line| line.contains("widths=")).unwrap_or_default().trim().to_owned()
}

#[gpui::test]
fn lazy_rows_keep_the_width_their_column_gives_them(cx: &mut TestAppContext) {
    let live = widths(cx, false, false);
    let lazy = widths(cx, true, false);
    println!("\n[ram-cache] live {live}\n[ram-cache] lazy {lazy}\n");
    assert!(live.contains("r00=1904,r01=1888,r02=952,"), "unexpected live widths: {live}");
    assert!(live.contains("clicked=3,1 "), "the edges of rows 3 and 1 missed their clicks: {live}");
    assert_eq!(lazy, live);
}

#[gpui::test]
fn replayed_rows_keep_the_width_their_column_gives_them(cx: &mut TestAppContext) {
    let live = widths(cx, false, false);
    let replayed = widths(cx, true, true);
    println!("\n[ram-cache] live     {live}\n[ram-cache] replayed {replayed}\n");
    assert_eq!(replayed, live);
}

const PROBE: &str = r#"
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Button, ScrollHandle } from "gpui-base";

const pad = (i) => String(i).padStart(2, "0");
const words = (i, n) => Array.from({ length: n }, (_, k) => ["wrap", "row", "text", "scroll", "cache"][(i + k) % 5]).join(" ");

export default class Probe extends View {
  init() {
    this.handle = ScrollHandle.new();
    this.sizes = {};
    this.n = 0;
    this.flip = false;
    this.contents = new Set();
  }
  record(key, size) {
    (this.sizes[key] ??= new Set()).add(`${Math.round(size.width)}x${Math.round(size.height)}`);
  }
  render(cx) {
    if (this.flip) this.contents.add(Math.round(this.handle.content_size().height));
    const sizes = Object.keys(this.sizes).sort().map((k) => `${k}=${[...this.sizes[k]].join("|")}`).join(",");
    return v_flex().size_full()
      .child(div().h(30).flex().child(Button.new("probe").h(30).on_click((_e, cx) => { this.n += 1; cx.notify(); }).child(`n=${this.n}`)))
      .child(div().h(30).flex().child(Button.new("flip").h(30).on_click((_e, cx) => { this.flip = !this.flip; cx.notify(); }).child("flip")))
      .child(div().child(`sizes=${sizes} contents=${[...this.contents].join("|")}`))
      .child(__LIST__);
  }
}
"#;

/// What a script sees of a list after scrolling, flipping its state and idling:
/// the sizes its rows reported and whether anything changed while idle; and
/// how many rows the cache skipped.
fn probe(cx: &mut TestAppContext, list: &str, ram: bool, raster: bool) -> (String, u64) {
    let skipped = super::offscreen::skipped();
    super::force(Some(ram));
    crate::raster_cache::force(Some(raster));
    crate::raster_cache::force_scroll(Some(raster));
    cx.update(crate::init);
    let runtime = ShellRuntime::new_isolated().expect("runtime");
    cx.update(|cx| runtime.set_global(cx));
    let view_type = runtime.load_source("probe.js", &PROBE.replace("__LIST__", list)).expect("load");
    let for_view = Rc::clone(&runtime);
    let view = Rc::new(RefCell::new(None));
    let view_for_root = Rc::clone(&view);
    let window = cx.add_window(move |window, cx| {
        let object = for_view.instantiate(&view_type, window, cx).expect("instantiate");
        let view = cx.new(|_| ScriptView::new(for_view, object));
        *view_for_root.borrow_mut() = Some(view.clone());
        crate::root::ShellRoot::new(view.into(), window, cx)
    });
    let view = view.borrow_mut().take().expect("probe view");
    let mut context = VisualTestContext::from_window(*window.deref(), cx);
    let draw = |context: &mut VisualTestContext| {
        context.run_until_parked();
        context.update(|window, cx| window.draw(cx).clear(cx));
    };
    let frame = |context: &mut VisualTestContext| {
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
        draw(context);
    };
    let click = |context: &mut VisualTestContext, y: f32| {
        context.simulate_click(point(px(12.), px(y)), Modifiers::default());
        draw(context);
    };
    let tree = |context: &mut VisualTestContext| {
        context
            .update(|_, cx| view.read(cx).snapshot().map(crate::RenderSnapshot::debug_tree))
            .unwrap_or_default()
    };
    draw(&mut context);
    draw(&mut context);
    for pass in 0..2 {
        click(&mut context, 15.);
        for _ in 0..6 {
            scroll(&mut context, -600.);
        }
        for _ in 0..6 {
            scroll(&mut context, 600.);
        }
        frame(&mut context);
        click(&mut context, 15.);
        if pass == 0 {
            click(&mut context, 45.);
            frame(&mut context);
        }
    }
    let before = tree(&mut context);
    for _ in 0..8 {
        frame(&mut context);
    }
    let after = tree(&mut context);
    super::force(None);
    crate::raster_cache::force(None);
    crate::raster_cache::force_scroll(None);
    let sizes = after.lines().find(|line| line.contains("sizes=")).unwrap_or_default().trim().to_owned();
    (format!("{sizes} idle_changed={}", before != after), super::offscreen::skipped() - skipped)
}

fn assert_probe_like_live(cx: &mut TestAppContext, list: &str) {
    let (live, _) = probe(cx, list, false, false);
    let (ram, skipped) = probe(cx, list, true, false);
    let (raster, _) = probe(cx, list, true, true);
    println!("\n[probe] skipped {skipped}\n[probe] live   {live}\n[probe] ram    {ram}\n[probe] raster {raster}\n");
    assert!(skipped > 0, "no row was skipped");
    assert_eq!(ram, live, "RAM cache");
    assert_eq!(raster, live, "RAM and raster caches");
}

#[gpui::test]
fn rows_that_shrink_in_their_column_shrink_alike(cx: &mut TestAppContext) {
    assert_probe_like_live(
        cx,
        r#"v_flex().id("list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle)
          .child(v_flex().id("box").h(300).flex_none()
            .children(Array.from({ length: 30 }, (_, i) => div().id(`p${i}`).h(40).overflow_hidden()
              .on_size_change((s) => this.record(`p${pad(i)}`, s)).child(`part ${i}`))))
          .children(Array.from({ length: 60 }, (_, i) => div().id(`r${i}`).h(40).flex_none().child(`row ${i}`)))"#,
    );
}

#[gpui::test]
fn rows_as_tall_as_their_column_stay_alike(cx: &mut TestAppContext) {
    assert_probe_like_live(
        cx,
        r#"v_flex().id("list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle)
          .children(Array.from({ length: 60 }, (_, i) => (i === 10 ? div().h_full() : div().h(40)).flex_none().id(`r${i}`)
            .on_size_change((s) => this.record(`r${pad(i)}`, s)).child(`row ${i}`)))"#,
    );
}

#[gpui::test]
fn parts_of_a_bubble_that_grows_grow_alike(cx: &mut TestAppContext) {
    assert_probe_like_live(
        cx,
        r##"v_flex().id("list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle)
          .child(div().h(40).child("top"))
          .child(v_flex().id("bubble").self_start().bg("#333333")
            .children(Array.from({ length: 50 }, (_, i) => div().id(`p${i}`).h(36)
              .on_size_change((s) => this.record(`p${pad(i)}`, s))
              .child(i === 49 && this.flip ? `part ${i} ${words(i, 40)}` : `part ${i}`))))"##,
    );
}

#[gpui::test]
fn rows_under_an_inherited_nowrap_wrap_alike(cx: &mut TestAppContext) {
    assert_probe_like_live(
        cx,
        r#"div().flex_1().min_h(0).flex().flex_col().when(this.flip, (el) => el.whitespace_nowrap())
          .child(v_flex().id("list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle)
            .children(Array.from({ length: 60 }, (_, i) => div().id(`r${i}`).w_full()
              .on_size_change((s) => this.record(`r${pad(i)}`, s)).child(words(i, 30 + (i % 7) * 25)))))"#,
    );
}

#[gpui::test]
fn a_chat_column_full_size_stays_lazy(cx: &mut TestAppContext) {
    assert_probe_like_live(
        cx,
        r#"v_flex().id("list").size_full().overflow_y_scrollbar().track_scroll(this.handle).gap(16)
          .child(div().flex_1())
          .children(Array.from({ length: 3 }, (_, i) => div().id(`h${i}`).flex_none().w_full().on_size_change((s) => this.record(`h${pad(i)}`, s)).child(`head ${i}`)))
          .child(v_flex().id("after").flex_none().w_full().gap(16)
            .children(Array.from({ length: 60 }, (_, i) => div().id(`r${i}`).flex_none().w_full()
              .on_size_change((s) => this.record(`r${pad(i)}`, s)).child(`row ${i}`))))
          .child(div().id("end").flex_none().h(2))"#,
    );
}

#[gpui::test]
fn a_padded_column_keeps_its_content_size(cx: &mut TestAppContext) {
    assert_probe_like_live(
        cx,
        r#"v_flex().id("list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle).p(6)
          .children(Array.from({ length: 200 }, (_, i) => h_flex().id(`r${i}`).h(28).flex_none().px(8)
            .on_size_change((s) => this.record(`r${pad(i)}`, s)).child(`row ${i}`)))"#,
    );
}

#[gpui::test]
fn scrolling_to_one_past_the_last_row_stays_put(cx: &mut TestAppContext) {
    assert_probe_like_live(
        cx,
        r#"v_flex().id("list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle).on_scroll_wheel((_e, cx) => cx.notify())
          .when(this.flip, (el) => { this.handle.scroll_to_item(60); this.contents.add(`o${Math.round(this.handle.offset().y)}`); return el; })
          .children(Array.from({ length: 60 }, (_, i) => div().id(`r${i}`).h(40).flex_none().child(`row ${i}`)))"#,
    );
}

#[gpui::test]
fn rows_in_a_column_padded_by_a_fraction_wrap_alike(cx: &mut TestAppContext) {
    assert_probe_like_live(
        cx,
        r#"div().w(600).flex_1().min_h(0).flex().flex_col()
          .child(v_flex().id("list").w(400).flex_1().min_h(0).overflow_y_scroll().track_scroll(this.handle).px_1_4()
            .children(Array.from({ length: 60 }, (_, i) => div().id(`r${i}`).w_full()
              .on_size_change((s) => this.record(`r${pad(i)}`, s)).child(words(i, 12 + (i % 5) * 9)))))"#,
    );
}
