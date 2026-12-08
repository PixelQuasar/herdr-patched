import { home, readTextFile } from "herdr";
import * as fs from "fs/promises";

const LIST_TTL = 30000;
let listed = null;

/** Arc mounts registered on this machine ({root, store}), re-read every half minute. */
async function registered() {
  if (listed && Date.now() - listed.at < LIST_TTL) return listed.list;
  const text = await readTextFile(`${home()}/.arc/mount-points`).catch(() => null);
  const list = [...(text ?? "").matchAll(/Mount:\s*"([^"]+)"\s*Store:\s*"([^"]+)"/g)].map(([, root, store]) => ({ root, store }));
  listed = { at: Date.now(), list };
  return list;
}

/** The registered arc mount holding `path` whose checkout is not mounted now, or null. */
export async function unmountedFor(path) {
  if (!path) return null;
  const hit = (await registered())
    .filter((m) => path === m.root || path.startsWith(`${m.root}/`))
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (!hit) return null;
  return (await fs.exists(`${hit.root}/.arc`).catch(() => true)) ? null : hit;
}

const tilde = (p) => (p.startsWith(`${home()}/`) ? `~${p.slice(home().length)}` : p);

/** The command that mounts `m` back. */
export const mountCommand = (m) => `arc mount -S ${tilde(m.store)} ${tilde(m.root)}`;
