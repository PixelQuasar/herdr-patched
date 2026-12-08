// Unsent message text per chat, kept across a chat or app reload.
const KEY = "ushi-naruse.drafts";
const MAX_AGE = 30 * 24 * 3600 * 1000;

const read = () => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {}; } catch { return {}; }
};

/** The draft saved for chat `id`, or "". */
export const loadDraft = (id) => (id ? read()[id]?.text ?? "" : "");

/** Saves (or with "" forgets) the draft of chat `id`; old drafts of other chats expire. */
export function saveDraft(id, text) {
  if (!id) return;
  const all = read(), now = Date.now();
  if ((all[id]?.text ?? "") === text) return;
  for (const k of Object.keys(all)) if (now - (all[k]?.at ?? 0) > MAX_AGE) delete all[k];
  if (text) all[id] = { text, at: now }; else delete all[id];
  localStorage.setItem(KEY, JSON.stringify(all));
}
