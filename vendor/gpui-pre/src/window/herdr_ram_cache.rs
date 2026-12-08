//! HERDR: RAM-CACHE: lets a host skip drawing a subtree for a frame without
//! losing the element state it owns.

use std::any::TypeId;

use crate::{GlobalElementId, Window};

/// The element states one subtree accessed while it was drawn.
#[derive(Clone, Default)]
pub struct KeptElementStates(Vec<(GlobalElementId, TypeId)>);

impl KeptElementStates {
    /// How many states are kept.
    pub fn len(&self) -> usize {
        self.0.len()
    }

    /// Whether nothing is kept.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Adds the states accessed since `mark` (see [`Window::element_states_mark`]).
    pub fn extend_since(&mut self, window: &Window, mark: usize) {
        let accessed = &window.next_frame.accessed_element_states;
        if let Some(new) = accessed.get(mark..) {
            self.0.extend(new.iter().cloned());
        }
    }
}

impl Window {
    /// A position in this frame's list of accessed element states.
    pub fn element_states_mark(&self) -> usize {
        self.next_frame.accessed_element_states.len()
    }

    /// The content box of the element `layout_id` was laid out in, inside its
    /// padding and border, as laid out in this frame; for prepaint.
    pub fn parent_content_bounds(&mut self, layout_id: crate::LayoutId) -> Option<crate::Bounds<crate::Pixels>> {
        let (parent, inset) = self.layout_engine.as_ref()?.parent_inset(layout_id)?;
        let bounds = self.layout_bounds(parent);
        let scale = self.scale_factor();
        let edge = |device: f32| crate::px(device / scale);
        Some(crate::Bounds::from_corners(
            crate::point(bounds.left() + edge(inset.left), bounds.top() + edge(inset.top)),
            crate::point(bounds.right() - edge(inset.right), bounds.bottom() - edge(inset.bottom)),
        ))
    }

    /// Carries `states` into the next frame as if their elements were drawn.
    pub fn keep_element_states(&mut self, states: &KeptElementStates) {
        self.next_frame
            .accessed_element_states
            .extend(states.0.iter().cloned());
    }
}

/// The element id path at one point of a frame, to build a subtree later
/// under the same ids it would have had. Kept opaque so it holds whatever
/// type this gpui version uses for the path.
#[derive(Clone)]
pub struct SavedElementIds(std::rc::Rc<dyn std::any::Any>);

impl Window {
    /// The element id path right now.
    pub fn save_element_ids(&self) -> SavedElementIds {
        SavedElementIds(std::rc::Rc::new(self.element_id_stack.clone()))
    }

    /// Runs `f` with the element id path that `ids` saved.
    pub fn with_saved_element_ids<R>(
        &mut self,
        ids: &SavedElementIds,
        f: impl FnOnce(&mut Self) -> R,
    ) -> R {
        let saved = ids.0.downcast_ref().expect("element ids saved by this window type");
        let previous = std::mem::replace(&mut self.element_id_stack, Clone::clone(saved));
        let result = f(self);
        self.element_id_stack = previous;
        result
    }
}
