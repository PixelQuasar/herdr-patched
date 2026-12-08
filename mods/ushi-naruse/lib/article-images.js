// A reply's pictures on lines of their own, `![caption](/abs/path.png)`, drawn large
// in the column, as in an article, instead of as a link.
const LINE = /^\s*!\[([^\]]*)\]\(\s*<?((?:\/|file:\/\/)[^)>]+?\.(?:png|jpe?g|gif|webp|bmp|tiff?|svg))>?\s*\)\s*$/i;

const pathOf = (raw) => decodeURI(raw.replace(/^file:\/\//, ""));

/** Splits markdown into `{ md }` and `{ image: { path, alt } }` parts. */
export function splitImages(md) {
  const out = [];
  let text = [];
  for (const line of md.split("\n")) {
    const m = LINE.exec(line);
    if (!m) { text.push(line); continue; }
    if (text.join("").trim()) out.push({ md: text.join("\n") });
    text = [];
    out.push({ image: { path: pathOf(m[2]), alt: m[1].trim() } });
  }
  if (text.join("").trim() || !out.length) out.push({ md: text.join("\n") });
  return out;
}

/** The article pictures of a text, `{ path }` each. */
export const articleImages = (text) => (text ?? "").split("\n").map((l) => LINE.exec(l)).filter(Boolean).map((m) => ({ path: pathOf(m[2]) }));

/** The size to draw a picture `{ w, h }` at, at most `maxW` wide; Retina screenshots at half. */
export function articleSize(pic, maxW) {
  const natural = pic.w > 1400 ? pic.w / 2 : pic.w;
  const w = Math.max(40, Math.min(natural, maxW));
  return { w: Math.round(w), h: Math.round((w * pic.h) / pic.w) };
}
