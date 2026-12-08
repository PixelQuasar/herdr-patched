// Models and effort levels for Claude Code and Codex: what can be picked,
// how to start an agent with them, and how to switch a running one.
import { hc } from "herdr";
import { Buffer } from "buffer";
import { onAgent } from "./source.js";

export const CLAUDE_MODELS = [
  { id: "claude-opus-5-5", name: "Opus 5.5", alias: "opus" },
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", alias: "sonnet" },
  { id: "claude-fable-5-1", name: "Fable 5.1", alias: "fable" },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", alias: "haiku" },
];
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// A file under the agent machine's home; "" when there's none. Windows: PowerShell
// (herdr-mods, spec 014).
const cat = async (path, on) =>
  (await onAgent(on, 'cat "$HOME/$1" 2>/dev/null', "$f = Join-Path $env:USERPROFILE $args[0]; if ([IO.File]::Exists($f)) { [IO.File]::ReadAllText($f) }", [path])).stdout;

// { models: [{ id, name, efforts }], model, effort }: the choices and the defaults.
export async function catalog(kind, on) {
  if (kind === "claude") {
    let s = {};
    try { s = JSON.parse(await cat(".claude/settings.json", on)); } catch {}
    const extra = (s.modelPicker?.options ?? []).filter((o) => typeof o?.model === "string" && !CLAUDE_MODELS.some((m) => m.id === o.model || m.alias === o.model))
      .map((o) => ({ id: o.model, name: o.label ?? o.model, efforts: CLAUDE_EFFORTS }));
    const model = CLAUDE_MODELS.find((m) => m.alias === s.model || m.id === s.model)?.id ?? extra.find((m) => m.id === s.model)?.id ?? CLAUDE_MODELS[0].id;
    const effort = s.modelSettings?.[model]?.effortLevel ?? s.effortLevel ?? "medium";
    const advisor = s.advisorModel ? CLAUDE_MODELS.find((m) => m.alias === s.advisorModel || m.id === s.advisorModel)?.id ?? s.advisorModel : null;
    return { models: [...CLAUDE_MODELS.map((m) => ({ ...m, efforts: CLAUDE_EFFORTS })), ...extra], model, effort, advisor,
      bypassAccepted: s.skipDangerousModePermissionPrompt === true };
  }
  let c = {};
  try { c = JSON.parse(await cat(".codex/models_cache.json", on)); } catch {}
  const models = (c.models ?? []).filter((m) => m.visibility === "list").map((m) => ({
    id: m.slug, name: m.display_name ?? m.slug,
    efforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort),
  }));
  const toml = await cat(".codex/config.toml", on);
  return {
    models,
    model: /^model\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? models[0]?.id,
    effort: /^model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? "medium",
  };
}

export const modelName = (models, id) =>
  models?.find((m) => m.id === id || m.id.replace(/\[1m\]$/i, "") === id)?.name ?? CLAUDE_MODELS.find((m) => m.id === id || id?.startsWith(m.id))?.name ?? id ?? "";

/** Sets Claude Code's advisor model (null: off) in the agent machine's settings, as /advisor does. */
export async function setAdvisor(model, on) {
  const s = JSON.parse(await cat(".claude/settings.json", on) || "{}");
  if (model) s.advisorModel = CLAUDE_MODELS.find((m) => m.id === model)?.alias ?? model;
  else delete s.advisorModel;
  const data = Buffer.from(JSON.stringify(s, null, 2) + "\n").toString("base64");
  const r = await onAgent(on,
    'f="$HOME/.claude/settings.json"; printf %s "$1" | base64 -d > "$f.tmp" && mv "$f.tmp" "$f"',
    "$f = Join-Path $env:USERPROFILE '.claude\\settings.json'; [IO.File]::WriteAllBytes($f, [Convert]::FromBase64String($args[0]))",
    [data]);
  if (r?.code) throw new Error(r.stderr || "could not save the advisor");
}

export function launchArgv(kind, model, effort, task) {
  const argv = kind === "codex"
    ? ["codex", ...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])]
    : ["claude", ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
  if (task) argv.push(task);
  return argv;
}

// Codex switches for the session only. Claude's /model and /effort also save
// themselves as the default for new sessions, so its settings file is put back.
export async function switchModel(term, kind, model, effort, on, sleep) {
  if (kind === "codex") return hc(["send", term, `/model ${model}${effort ? ` --reasoning=${effort}` : ""}`]);
  const f = '"$HOME/.claude/settings.json"';
  const settings = "$f = Join-Path $env:USERPROFILE '.claude\\settings.json'; ";
  await onAgent(on, `cp ${f} ${f}.chat-bak`, settings + "Copy-Item -LiteralPath $f -Destination ($f + '.chat-bak') -Force", []);
  try {
    if (model) { await hc(["send", term, `/model ${model}`]); await sleep(1200); }
    if (effort) { await hc(["send", term, `/effort ${effort}`]); await sleep(1200); }
  } finally {
    await onAgent(on, `cp ${f}.chat-bak ${f} && rm -f ${f}.chat-bak`,
      settings + "Copy-Item -LiteralPath ($f + '.chat-bak') -Destination $f -Force; Remove-Item -LiteralPath ($f + '.chat-bak') -Force", []);
  }
}
