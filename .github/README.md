# herdr-patched

**English** | [Русский](README.ru.md)

A fork of [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app) with performance patches for macOS.
The `master` branch is upstream plus patch series on top. Upstream files are not rewritten: the logic lives in
new modules, and existing code only gets short insertions with markers (`grep -rn "SCROLL-LATENCY:\|ANIM-REDRAW:\|RAM-CACHE:\|RASTER-CACHE:"`).
Changes to `vendor/` are recorded in `vendor/PATCHES.md`.

## Installation (macOS, Apple Silicon)

You need the Xcode Command Line Tools, [rustup](https://rustup.rs) and Homebrew.

```sh
brew install zig@0.16
git clone https://github.com/PixelQuasar/herdr-patched.git
cd herdr-patched
git submodule update --init --depth 1
ZIG=/opt/homebrew/opt/zig@0.16/bin/zig scripts/install-macos
```

The script builds a release build, installs it to `~/Applications/Herdr.app` and points `~/.local/bin/herdr-app` at it.
The build takes 10–20 minutes. Quit and reopen Herdr: terminals and sessions live in `herdr-core` and survive the restart.
The official Herdr has the same bundle id, so keep only one of them running.
A self-built app does not update itself, and auto-update will not overwrite it.

To update: `git pull && git submodule update`, then run `scripts/install-macos` again.

## Mods (optional)

`mods/` holds the look built on top of the patched core. The core patches do not depend on it.
- `ushi-naruse` (a fork of [naruse/herdr-chat](https://github.com/naruse/herdr-chat), MIT) and
  `ushi-naruse-file`: a rotating gradient ring around the input box, an image viewer with zoom and pan
  inside Herdr, drafts kept across reloads, large images in replies, a scrollable question panel.
- `spaces-bar`, `spaces-status`, `agents-recent`, `terminals-bar-proc`, `activity-bar`, `usage`:
  the "black hole" spinner, gradient status icons, a cool orchid-to-ice theme for the sidebar and tabs.
- `layouts/chat.json`: the layout colors of that theme.

```sh
cp -R mods/ushi-naruse mods/ushi-naruse-file mods/spaces-bar mods/spaces-status mods/agents-recent \
  mods/terminals-bar-proc mods/activity-bar mods/usage ~/.config/herdr-app/mods/
cp mods/layouts/chat.json ~/.config/herdr-app/layouts/
```

This replaces mods of the same name; back up yours first. The input ring needs the patched core
(`.spin(ms, { scale, fps })`).

## What is fixed

### 1. Scroll lag (`SCROLL-LATENCY:`)

**Problem.** In full screen, after a few seconds of scrolling the content starts lagging behind the
trackpad and catches up only after you stop.

**Cause.** In full screen macOS returns `CAMetalLayer` drawables more slowly. The queue of three
buffers fills up, and `nextDrawable` blocks the main thread almost until the next vsync on every frame:
23–33% of the main thread versus 0.8% in a window. Trackpad events pile up in the queue; the worst waited ~1 s.

**Fix.** If `nextDrawable` waited longer than a threshold, the next `CADisplayLink` tick is skipped.
Buffers get freed, the main thread catches up on input, and the next frame shows everything accumulated.
In a window the wait is under 1 ms, so the fix never triggers.
Code: `vendor/gpui-pre-apple/src/herdr_scroll_latency/`.

| Variable | What it does |
| --- | --- |
| `HERDR_FRAME_GATE_MS` | threshold in ms, default `2`; `0` disables the fix |
| `HERDR_SCROLL_TRACE=1` | once a second to stderr: event latency, frame time, drawable wait |

### 2. Animations without redrawing the window (`ANIM-REDRAW:`)

**Problem.** Every step of a mod's spinner (`.spin`, `.frames`) redrew the mod's view or the whole window:
build, layout, paint — all to change 12×12 pixels.

**Fix.** `.spin` and `.frames` with short frames (up to 3 characters) are put into the gpui scene as
animated sprites. Before each frame is presented, the window moves them in the finished scene without rebuilding the view.
gpui already had this path for `svg`; the series adds it for glyphs.
Code: `vendor/gpui-pre/src/herdr_anim_redraw/`, `crates/herdr-shell/src/anim_scene.rs`.

| | Before | After |
| --- | --- | --- |
| Process CPU, 7 agents with spinners | 13.3% | 5.9% |
| Main thread on draw and present | 9.8% | 2.8% |
| Full redraws per second | 33 | 10 |
| 10 `.frames` spinners in a heavy view | ~7% | ~0.2% |

`.loop` and `.transition` (color, size, offset) still redraw the view.

The mod API also gets `.spin(ms, { scale, fps })`. The SVG is rasterized small and scaled up on
present, and the step rate is configurable. This makes large or layered images cheap to spin, such as
a gradient ring around the input box. Without options `.spin` works as before.

| Variable | What it does |
| --- | --- |
| `HERDR_ANIM_SCENE` | `0` — old behavior; `spin` or `frames` — enable only one |
| `HERDR_ANIM_TRACE=1` | once a second to stderr: redraws and presents, cost of each phase |

### 3. Off-screen rows are not redrawn (`RAM-CACHE:`)

**Problem.** While scrolling and while a reply streams in, a view with a scroll area is rebuilt,
laid out and painted in full every frame, including rows far off screen. gpui's built-in view cache
does not help: its key depends on the view's position, which changes every frame while scrolling.

**Fix.** The core remembers the height of every row of a vertical scroll area. An off-screen row
with a settled height becomes an empty slot of the same size: it is not built, laid out or painted,
and its state is kept. The same trick works inside a column row, such as a long agent turn.
Rows with inputs, animations, focus, images and nested views are left alone. While text is selected,
all rows are drawn. A test compares everything a mod sees with and without the cache: scrolling, sizes,
clicks, selection and sticking to the bottom.
Code: `crates/herdr-shell/src/ram_cache/`, `vendor/gpui-pre/src/window/herdr_ram_cache.rs`.

| | No cache | Cache |
| --- | --- | --- |
| Scrolling a long chat: process CPU | 3.93 s | 2.53 s (−36%) |
| Scrolling: frame time | 3.27 ms | 1.71 ms |
| Streaming a short reply: CPU | 2.09 s | 1.43 s (−32%) |
| Streaming a long agent turn: CPU | 1.22 s | 1.10 s (−9%) |
| Cache memory | — | up to 2.5 MB |

| Variable | What it does |
| --- | --- |
| `HERDR_RAM_CACHE=0` | disable the cache |
| `HERDR_RAM_CACHE_NESTED=0` | disable only the level inside a row |
| `HERDR_RAM_CACHE_MB` | memory limit, default 256 |
| `HERDR_RAM_CACHE_TRACE=1` | once a second to stderr: rows built and skipped |

### 4. Raster cache (`RASTER-CACHE:`)

**Problem.** With RAM-CACHE nothing off screen is built, but the visible rows and the whole chat view
are still rebuilt, laid out and painted on every scroll frame, even though only the offset changed.

**Fix.** Like compositing in a browser: what is already drawn is shifted while scrolling, not rebuilt.
- **Rows.** An unchanged row of a scroll area replays the previous frame's paint operations and hitboxes,
  shifted, without build, layout or paint.
- **View.** A frame where only the scroll offset changed does not rebuild the chat view at all: its
  previous frame is replayed, rows are shifted, and the scrollbar thumb moves to its new place.
- 150 ms after scrolling stops, and before a press or touch, the frame is drawn live, so clicks and
  selection work as without the cache. Handlers of a replayed row get events shifted back by the row's
  travel, as where it was drawn, so wheel, drag and mouse moves do not force a redraw and
  `local_position` in them is correct. If a mouse move changes an element's `hover` state, the next
  frame is drawn live. Rows with animations, inputs and native views are not replayed; while
  accessibility (VoiceOver) is on, rows and views are not replayed. Only the previous frame is kept,
  so no extra memory is needed.
- A view that reads the scroll offset itself while rendering sees it up to 150 ms late.

Known limitations:
- While the wheel spins and the mouse stands still, the `hover` highlight travels with the row until a live frame.
- A mouse or wheel handler of a replayed row gets `position` in the coordinates of the frame where the
  row was drawn (`local_position` and hit testing are correct).
- Identical rows are told apart by order: after a reorder, a row's `on_scroll_wheel` may fire with its
  neighbor's handler until a live frame (buttons and clicks are not affected).
- A row the cache always redraws (with an image, with a height taken from the column, shrinkable)
  disables replay of the whole view while it is in the area.
- A part of a row more than a screen away from it (for example, a badge at `top(-2000)`) is not replayed
  and may not show until a live frame; the same applies to a skipped row beyond the second screen if its
  `absolute` child reaches into view. Any `absolute` in a row widens its visibility by a screen,
  so bubbles with badges are skipped less often.
- A row whose ancestor inside the column narrowed while the window width stayed the same is replayed
  at its old width until its height changes.
- A row without clipping with `min_h(0)` cannot shrink below its slot; vertical percentages in
  `top`/`bottom` of a row are taken from the column width; an `absolute` row gets its slot's width.
- The 150 ms timer is per window: while the wheel spins in one view, other replayed views of the window
  also wait for it to stop.
- A capture clipped by a mask resets the places of nested replays, but not empty ones on its right
  edge and not `raster_follow_*` parts inside it.
- The RAM cache keeps the last state of each view with all its handlers; the state of a closed view is
  freed only when the cache holds more than 8 views.

Tests compare painting and click hits with and without the cache: rows of different layouts
(percentages, margins, a centered column, hidden and shrinkable rows, badges), changes of color and
text decoration, long jumps, clicks at a row's edge, frames after scrolling stops, `hover` and mouse
moves after a wheel (what `on_mouse_move` sees), column padding (`p`, `px_1_4`) and `scroll_to_item`
past the last row. Requires the RAM-CACHE series: only RAM-CACHE lazy rows are replayed, so
`HERDR_RAM_CACHE=0` disables this cache too.
Code: `vendor/gpui-pre/src/window/herdr_raster_cache*`, `crates/herdr-shell/src/raster_cache/`.

| Scrolling a long chat, 8 s | No cache | Cache |
| --- | --- | --- |
| Frame time (`Window::draw`) | 3.40 ms | 2.28 ms (−33%) |
| Main thread busy | 39.9% | 28.3% |
| Process CPU | 3.83 s | 3.27 s (−15%) |
| Memory | 169–175 MB | 172–175 MB |

Most of what is left of the frame is inserting ready operations into the scene. Only keeping rows as
textures can remove it; that is not done yet.

| Variable | What it does |
| --- | --- |
| `HERDR_RASTER_CACHE=0` | disable the cache |
| `HERDR_RASTER_CACHE_SCROLL=0` | replay only rows, rebuild the view |
| `HERDR_RASTER_CACHE_TRACE=1` | once a second to stderr: views and rows replayed |

## Pulling a new upstream version

```sh
git remote add upstream https://github.com/herdrdev/herdr-app.git
git fetch upstream
git rebase upstream/master
```

Each series touches only a few places: find them by the markers (command at the top); changes to
`vendor/` are listed with explanations in `vendor/PATCHES.md`.
