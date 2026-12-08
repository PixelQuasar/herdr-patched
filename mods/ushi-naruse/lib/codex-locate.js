// Finding the rollout (session log) a Codex terminal is writing (herdr-mods spec 032).
// Pure strings: the scripts run on the agent's machine through `exec`.
//
// Codex writes its own thread's rollout, and separate ones for reviewers and
// subagents in the same folder: a rollout counts when its first line (session_meta)
// has a string `source` ("cli", "vscode", "exec") and no thread_source of subagent or
// guardian_review. Codex creates its rollout at the first message and keeps it open.
//
// Arguments: $1 the Codex process id, $2 its folder, $3 the rollout the chat follows
// now ("" for none). Prints the rollout's path, or nothing (no log yet).

/** POSIX sh. The rollouts open in the process, its children and grandchildren; and,
 *  since Codex 0.172 hands sessions to a shared app-server daemon outside the
 *  terminal's tree, those open in any `codex app-server` that name this folder. Of
 *  each set: the one followed now while it is open and counts, else the newest that
 *  counts; a Codex run with --no-daemon owns its rollout, so it skips the daemon. Where open files can be seen (/proc, lsof) and none fits, nothing: Codex
 *  hasn't started its log, and an older session in the folder is not this one. */
export const CODEX_LOCATE_SH = `
counts() { l=$(head -n 1 "$1" 2>/dev/null) || return 1
  case $l in *'"type":"session_meta"'*) ;; *) return 1 ;; esac
  printf '%s' "$l" | grep -q -E '"source":[{]|"thread_source":"(subagent|guardian_review)"' && return 1
  return 0; }
here() { counts "$1" && head -n 1 "$1" | grep -qF "\\"cwd\\":\\"$dir\\""; }
opened() { for p in "$@"; do
  { lsof -p "$p" -Fn 2>/dev/null | sed -n 's/^n//p'; ls -l "/proc/$p/fd" 2>/dev/null | sed 's/.* -> //'; }
done | grep '/sessions/.*rollout-.*\\.jsonl$' | sort -u; }
pick() { [ -n "$2" ] || return 1
  if [ -n "$cur" ] && printf '%s\\n' "$2" | grep -qxF "$cur" && $1 "$cur"; then echo "$cur"; return 0; fi
  printf '%s\\n' "$2" | xargs ls -t 2>/dev/null | while IFS= read -r f; do $1 "$f" && { echo "$f"; break; }; done | grep .; }
dir=$2 cur=$3
kids=$(pgrep -P "$1" | tr '\\n' ' ')
grand=$(for k in $kids; do pgrep -P "$k"; done | tr '\\n' ' ')
pick counts "$(opened "$1" $kids $grand)" && exit 0
ps -o args= -p "$1" 2>/dev/null | grep -q -- '--no-daemon' && exit 0
pick here "$(opened $(pgrep -f 'codex app-server'))" && exit 0
{ [ -d "/proc/$1/fd" ] || command -v lsof >/dev/null 2>&1; } && exit 0
find "$HOME/.codex/sessions" -name 'rollout-*.jsonl' -mtime -2 2>/dev/null | xargs ls -t 2>/dev/null | while IFS= read -r f; do
  head -n 1 "$f" | grep -qF "\\"cwd\\":\\"$2\\"" && counts "$f" && { echo "$f"; break; }
done`;

/** Windows PowerShell (no double quotes: Windows PowerShell 5 mangles them on its
 *  command line; a quote is [char]34). Open files can't be seen there: the rollout
 *  followed now while it counts and was written since the process started, else the
 *  newest such rollout for the folder. */
export const CODEX_LOCATE_PS = String.raw`
$q = [string][char]34
$proc = Get-Process -Id ([int]$args[0]) -ErrorAction SilentlyContinue
$since = if ($proc) { $proc.StartTime } else { (Get-Date).AddDays(-2) }
$want = $q + 'cwd' + $q + ':' + $q + ([string]$args[1]).Replace('\', '\\') + $q
function firstLine($path) {
  $s = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite')
  try { (New-Object IO.StreamReader($s)).ReadLine() } finally { $s.Close() }
}
function counts($line) {
  if (-not $line -or -not $line.Contains($q + 'type' + $q + ':' + $q + 'session_meta' + $q)) { return $false }
  if ($line.Contains($q + 'source' + $q + ':{')) { return $false }
  foreach ($x in 'subagent', 'guardian_review') { if ($line.Contains($q + 'thread_source' + $q + ':' + $q + $x + $q)) { return $false } }
  return $true
}
$dir = Join-Path $env:USERPROFILE '.codex\sessions'
$files = @(Get-ChildItem -LiteralPath $dir -Recurse -Filter 'rollout-*.jsonl' -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -ge $since } | Sort-Object LastWriteTime -Descending)
$cur = [string]$args[2]
if ($cur) { foreach ($f in $files) { if ($f.FullName -eq $cur -and (counts (firstLine $f.FullName))) { $f.FullName; return } } }
foreach ($f in $files) {
  $l = firstLine $f.FullName
  if ($l -and $l.Contains($want) -and (counts $l)) { $f.FullName; return }
}`;
