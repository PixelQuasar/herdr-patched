/** The app's lists, read once per tick: each call converts the whole window state. */
import { spaces as hostSpaces, panes as hostPanes, terminals as hostTerminals } from "herdr";

let memo = null;
const tick = () => {
  if (!memo) { memo = {}; Promise.resolve().then(() => { memo = null; }); }
  return memo;
};
const cached = (key, read) => () => { const m = tick(); return key in m ? m[key] : (m[key] = read()); };

export const spaces = cached("spaces", hostSpaces);
export const panes = cached("panes", hostPanes);
export const terminals = cached("terminals", hostTerminals);
