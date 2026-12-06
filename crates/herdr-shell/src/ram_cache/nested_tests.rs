use gpui::TestAppContext;

use super::tests::run;

#[gpui::test]
fn lazy_parts_of_a_column_row_change_nothing_a_script_can_see(cx: &mut TestAppContext) {
    super::force_nested(Some(false));
    let flat = run(cx, true);
    super::force_nested(Some(true));
    let nested = run(cx, true);
    super::force_nested(None);
    println!("\n[ram-cache] rows skipped: scroll rows only {}, with parts of column rows {}\n", flat.skipped, nested.skipped);
    assert!(nested.skipped > flat.skipped, "no part of a column row was skipped");
    assert_eq!(nested.tree, flat.tree);
    assert_eq!(nested.log, flat.log);
    assert_eq!(nested.selected, flat.selected);
    assert_eq!(nested.skipped_while_selected, 0);
}
