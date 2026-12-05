//! HERDR: SCROLL-LATENCY: opt-in synthetic trackpad scrolling through the app's own event queue.
//!
//! `HERDR_SCROLL_SYNTH=delay,seconds,hz,delta_px[,fx,fy[,momentum_seconds]]` waits `delay`
//! seconds after the first frame, then sends a precise scroll gesture to the window at `hz`
//! (direction flips every second) at fraction `fx`,`fy` of it, then momentum events.
//! Each event is queued on the main dispatch queue, so a busy main thread delays it like a
//! real one and `HERDR_SCROLL_TRACE` sees its age.

use objc2::rc::autoreleasepool;
use dispatch2::DispatchQueue;
use objc2::runtime::{AnyClass, AnyObject};
use objc2::msg_send;
use objc2_foundation::{NSPoint, NSRect};
use std::ffi::c_void;
use std::sync::Once;
use std::time::{Duration, Instant};

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn CGEventCreateScrollWheelEvent2(
        source: *const c_void,
        units: u32,
        wheel_count: u32,
        wheel1: i32,
        wheel2: i32,
        wheel3: i32,
    ) -> *mut c_void;
    fn CGEventSetIntegerValueField(event: *mut c_void, field: u32, value: i64);
    fn CGEventSetLocation(event: *mut c_void, location: NSPoint);
    fn CGEventSetTimestamp(event: *mut c_void, timestamp: u64);
    fn CFRelease(cf: *const c_void);
}

unsafe extern "C" {
    fn clock_gettime_nsec_np(clock: u32) -> u64;
}

const CLOCK_UPTIME_RAW: u32 = 8;

const IS_CONTINUOUS: u32 = 88;
const WINDOW_UNDER_POINTER: u32 = 91;
const WINDOW_UNDER_POINTER_THAT_CAN_HANDLE: u32 = 92;
const POINT_DELTA_AXIS_1: u32 = 96;
const SCROLL_PHASE: u32 = 99;
const MOMENTUM_PHASE: u32 = 123;

struct Plan {
    delay: f64,
    seconds: f64,
    hz: f64,
    delta: i32,
    fx: f64,
    fy: f64,
    momentum: f64,
}

fn plan() -> Option<Plan> {
    let spec = std::env::var("HERDR_SCROLL_SYNTH").ok()?;
    let n: Vec<f64> = spec.split(',').filter_map(|s| s.trim().parse().ok()).collect();
    if n.len() < 4 {
        return None;
    }
    Some(Plan {
        delay: n[0],
        seconds: n[1],
        hz: n[2],
        delta: n[3] as i32,
        fx: n.get(4).copied().unwrap_or(0.5),
        fy: n.get(5).copied().unwrap_or(0.5),
        momentum: n.get(6).copied().unwrap_or(0.0),
    })
}

/// Starts the synthetic gesture once, for the first window that draws; `native_window` is its `NSWindow`.
pub fn maybe_start(native_window: *mut AnyObject) {
    static STARTED: Once = Once::new();
    if native_window.is_null() || std::env::var_os("HERDR_SCROLL_SYNTH").is_none() {
        return;
    }
    STARTED.call_once(|| {
        let Some(plan) = plan() else {
            eprintln!("scroll-synth: bad HERDR_SCROLL_SYNTH");
            return;
        };
        // SAFETY: called on the main thread with a live `NSWindow`.
        let (frame, number, screen_height) = unsafe {
            let frame: NSRect = msg_send![native_window, frame];
            let number: isize = msg_send![native_window, windowNumber];
            let screens: *mut AnyObject = msg_send![AnyClass::get(c"NSScreen").unwrap(), screens];
            let primary: *mut AnyObject = msg_send![screens, objectAtIndex: 0usize];
            let primary_frame: NSRect = msg_send![primary, frame];
            (frame, number, primary_frame.size.height)
        };
        let point = NSPoint::new(
            frame.size.width * plan.fx,
            screen_height - frame.size.height * (1.0 - plan.fy),
        );
        let window = native_window as usize;
        std::thread::spawn(move || run(plan, point, window, number as i64));
    });
}

struct Delivery {
    window: usize,
    event: usize,
}

extern "C" fn deliver(context: *mut c_void) {
    // SAFETY: `context` is the `Delivery` boxed by `post`; the window outlives the app's run and
    // the event was retained for this call.
    unsafe {
        let delivery = Box::from_raw(context.cast::<Delivery>());
        let event = delivery.event as *mut AnyObject;
        let () = msg_send![delivery.window as *mut AnyObject, sendEvent: event];
        let () = msg_send![event, release];
    }
}

fn post(point: NSPoint, target: usize, window: i64, delta: i32, phase: i64, momentum: i64) {
    autoreleasepool(|_| {
        // SAFETY: plain CoreGraphics calls on an event this function owns; the main queue takes the retained `NSEvent`.
        unsafe {
            let event = CGEventCreateScrollWheelEvent2(std::ptr::null(), 0, 1, delta, 0, 0);
            if event.is_null() {
                return;
            }
            CGEventSetTimestamp(event, clock_gettime_nsec_np(CLOCK_UPTIME_RAW));
            CGEventSetLocation(event, point);
            CGEventSetIntegerValueField(event, IS_CONTINUOUS, 1);
            CGEventSetIntegerValueField(event, POINT_DELTA_AXIS_1, delta as i64);
            CGEventSetIntegerValueField(event, SCROLL_PHASE, phase);
            CGEventSetIntegerValueField(event, MOMENTUM_PHASE, momentum);
            CGEventSetIntegerValueField(event, WINDOW_UNDER_POINTER, window);
            CGEventSetIntegerValueField(event, WINDOW_UNDER_POINTER_THAT_CAN_HANDLE, window);
            let ns_event: *mut AnyObject =
                msg_send![AnyClass::get(c"NSEvent").unwrap(), eventWithCGEvent: event];
            CFRelease(event);
            if ns_event.is_null() {
                return;
            }
            let ns_event: *mut AnyObject = msg_send![ns_event, retain];
            let delivery = Box::new(Delivery { window: target, event: ns_event as usize });
            DispatchQueue::main().exec_async_f(Box::into_raw(delivery).cast(), deliver);
        }
    });
}

fn paced(hz: f64, seconds: f64, mut each: impl FnMut(usize, usize)) {
    let interval = Duration::from_secs_f64(1.0 / hz);
    let count = (seconds * hz) as usize;
    let start = Instant::now();
    for i in 0..count {
        each(i, count);
        let next = start + interval * (i as u32 + 1);
        if let Some(wait) = next.checked_duration_since(Instant::now()) {
            std::thread::sleep(wait);
        }
    }
}

fn run(plan: Plan, point: NSPoint, target: usize, window: i64) {
    std::thread::sleep(Duration::from_secs_f64(plan.delay));
    eprintln!("scroll-synth: start at {point:?}");
    post(point, target, window, 0, 128, 0);
    post(point, target, window, 0, 1, 0);
    let per_flip = plan.hz.max(1.0) as usize;
    paced(plan.hz, plan.seconds, |i, _| {
        let sign = if (i / per_flip) % 2 == 0 { 1 } else { -1 };
        post(point, target, window, plan.delta * sign, 2, 0);
    });
    post(point, target, window, 0, 4, 0);
    if plan.momentum > 0.0 {
        post(point, target, window, 0, 0, 1);
        paced(plan.hz, plan.momentum, |i, count| {
            let left = 1.0 - i as f64 / count as f64;
            post(point, target, window, (plan.delta as f64 * left) as i32, 0, 2);
        });
        post(point, target, window, 0, 0, 3);
    }
    eprintln!("scroll-synth: done");
}
