//! Listeners a replayed subtree carries over hold the bounds of the frame
//! they were drawn in. They see pointer events moved back by how far the
//! subtree moved since, so a position taken against those bounds comes out as
//! against the subtree's place now.

use std::{any::Any, cell::Cell, ops::Range, rc::Rc};

use crate::{
    MouseDownEvent, MouseExitEvent, MouseMoveEvent, MousePressureEvent, MouseUpEvent, PinchEvent, Pixels, Point, ScrollEvent,
    Window,
};

/// How far a subtree moved from where its listeners were drawn.
pub(super) type Shift = Rc<Cell<Point<Pixels>>>;

/// `event` with its position moved back by `by`, for the pointer events that carry one.
fn moved_back(event: &dyn Any, by: Point<Pixels>) -> Option<Box<dyn Any>> {
    macro_rules! back {
        ($($event:ty),*) => {
            $(
                if let Some(event) = event.downcast_ref::<$event>() {
                    let mut event = event.clone();
                    event.position = event.position - by;
                    return Some(Box::new(event));
                }
            )*
        };
    }
    back!(MouseMoveEvent, MouseDownEvent, MouseUpEvent, MousePressureEvent, ScrollEvent, PinchEvent, MouseExitEvent);
    None
}

fn moved(event: &dyn Any, shift: &Shift) -> Option<Box<dyn Any>> {
    let by = shift.get();
    if by == Point::default() {
        return None;
    }
    moved_back(event, by)
}

/// Has the next frame's mouse listeners and observers in these ranges see
/// events moved back by `shift`.
pub(super) fn follow(window: &mut Window, listeners: Range<usize>, observers: Range<usize>, shift: &Shift) {
    for slot in &mut window.next_frame.mouse_listeners[listeners] {
        if let Some(mut listener) = slot.take() {
            let shift = shift.clone();
            *slot = Some(Box::new(move |event, phase, window, cx| match moved(event, &shift) {
                Some(event) => listener(event.as_ref(), phase, window, cx),
                None => listener(event, phase, window, cx),
            }));
        }
    }
    for slot in &mut window.next_frame.mouse_observers[observers] {
        if let Some(mut observer) = slot.take() {
            let shift = shift.clone();
            *slot = Some(Box::new(move |event, window, cx| match moved(event, &shift) {
                Some(event) => observer(event.as_ref(), window, cx),
                None => observer(event, window, cx),
            }));
        }
    }
}
