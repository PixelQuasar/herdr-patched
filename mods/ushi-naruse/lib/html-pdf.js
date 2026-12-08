// An HTML file printed to PDF by the machine's headless browser (herdr-mods spec 026),
// as the viewer prints HTML (spec 017, cria-file-preview programs.js CONVERT): Chromium
// or Chrome, else Puppeteer's chrome-headless-shell (from mermaid-cli) on macOS and
// Linux; Chrome or Edge on Windows. Each run has a browser profile of its own, removed
// after. No browser: "__no_browser__" on stderr (sh exits 127; PowerShell throws it).
// Pure strings.

/** sh -c PRINT_SH print <src.html> <out.pdf> */
export const PRINT_SH = String.raw`
src=$1 out=$2
[ -f "$src" ] || { echo "No such file: $src" >&2; exit 1; }
b=$(command -v chromium || command -v chromium-browser || command -v google-chrome-stable || command -v google-chrome)
if [ -z "$b" ]; then
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" "/Applications/Chromium.app/Contents/MacOS/Chromium" "$HOME"/.cache/puppeteer/chrome-headless-shell/*/*/chrome-headless-shell; do
    [ -x "$c" ] && b=$c
  done
fi
[ -n "$b" ] || { echo "__no_browser__" >&2; exit 127; }
tmp=$(mktemp -d) || exit 1
"$b" --headless --disable-gpu --no-first-run --no-default-browser-check --user-data-dir="$tmp/profile" --no-pdf-header-footer --print-to-pdf-no-header --print-to-pdf="$tmp/out.pdf" "file://$src" >/dev/null 2>&1
[ -s "$tmp/out.pdf" ] || { rm -rf "$tmp"; echo "The browser made no PDF" >&2; exit 1; }
mv -f "$tmp/out.pdf" "$out" && rm -rf "$tmp"`;

/** powershell PRINT_WINDOWS <src.html> <out.pdf> (Windows paths) */
export const PRINT_WINDOWS = String.raw`
$src, $out = $args
if (-not [IO.File]::Exists($src)) { throw ('No such file: ' + $src) }
# Each path in parentheses: PowerShell's comma binds tighter than +.
$b = @(($env:ProgramFiles + '\Google\Chrome\Application\chrome.exe'), (${'$'}{env:ProgramFiles(x86)} + '\Microsoft\Edge\Application\msedge.exe'), ($env:ProgramFiles + '\Microsoft\Edge\Application\msedge.exe')) | Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1
if (-not $b) { throw '__no_browser__' }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('naruse-print-' + [Guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($tmp)
$pdf = $tmp + '\out.pdf'
$p = Start-Process -FilePath $b -ArgumentList @('--headless', '--disable-gpu', '--no-first-run', ('--user-data-dir=' + $tmp + '\profile'), '--no-pdf-header-footer', ('--print-to-pdf=' + $pdf), ([Uri]$src).AbsoluteUri) -Wait -PassThru -WindowStyle Hidden
if (-not [IO.File]::Exists($pdf) -or (Get-Item -LiteralPath $pdf).Length -eq 0) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue; throw 'The browser made no PDF' }
Move-Item -LiteralPath $pdf -Destination $out -Force
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue`;
