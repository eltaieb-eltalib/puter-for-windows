import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ToolError } from '../utils/errors.js';
import { windowsBackend, linuxBackend, macBackend } from './backend.js';

const run = promisify(execFile);
const psExe = 'powershell.exe';

/**
 * Window management, clipboard and semantic UI actions (UIA patterns), added to each OS backend.
 * Text and titles reach scripts only through environment variables, never spliced into script text.
 * The Windows scripts are built here and syntax-tested, but have NOT been run on a real Windows machine by the author.
 */

const WIN_PRELUDE = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public class WM {
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hgt, bool repaint);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
`;

async function ps(script, env = {}, { sta = false } = {}) {
  const args = ['-NoProfile', '-NonInteractive', ...(sta ? ['-STA'] : []), '-Command', WIN_PRELUDE + script];
  const { stdout } = await run(psExe, args, { env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 30000 });
  return stdout;
}

const json = (s, what) => {
  try { return JSON.parse(s.trim() || 'null'); } catch { throw new ToolError(`${what} returned unreadable output.`); }
};
const int = (v, n) => {
  if (!Number.isFinite(v)) throw new ToolError(`${n} must be a number.`);
  return Math.round(v);
};

export const WINDOW_OPS = ['list', 'focus', 'minimize', 'maximize', 'restore', 'close', 'move_resize'];

// ---------- script builders (exported so tests can check them without Windows) ----------
export const winListScript = () => `
$fg=[WM]::GetForegroundWindow()
$out=@()
foreach($p in (Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle })){
  $r=New-Object WM+RECT; [void][WM]::GetWindowRect($p.MainWindowHandle,[ref]$r)
  $out+=@{ pid=$p.Id; process=$p.ProcessName; title=$p.MainWindowTitle; active=($p.MainWindowHandle -eq $fg); minimized=[WM]::IsIconic($p.MainWindowHandle); maximized=[WM]::IsZoomed($p.MainWindowHandle); x=$r.Left; y=$r.Top; w=($r.Right-$r.Left); h=($r.Bottom-$r.Top) }
}
ConvertTo-Json -InputObject @($out) -Depth 4 -Compress`;

// The target is chosen by PA_TITLE (case-insensitive substring) or PA_PID; exactly one window must match.
export const winOpScript = () => `
$t=$env:PA_TITLE; $id=$env:PA_PID
$c=@(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and ( ($id -and $_.Id -eq [int]$id) -or ((-not $id) -and $_.MainWindowTitle.ToLower().Contains($t.ToLower())) ) })
if($c.Count -eq 0){ @{ ok=$false; error='no window matches' } | ConvertTo-Json -Compress; exit 0 }
if($c.Count -gt 1){ @{ ok=$false; error='several windows match'; matches=@($c | ForEach-Object { $_.MainWindowTitle }) } | ConvertTo-Json -Compress; exit 0 }
$p=$c[0]; $h=$p.MainWindowHandle
switch($env:PA_OP){
  'focus'{ [void][WM]::ShowWindowAsync($h,9); [void][WM]::SetForegroundWindow($h) }
  'minimize'{ [void][WM]::ShowWindowAsync($h,6) }
  'maximize'{ [void][WM]::ShowWindowAsync($h,3) }
  'restore'{ [void][WM]::ShowWindowAsync($h,9) }
  'close'{ [void]$p.CloseMainWindow() }
  'move_resize'{ [void][WM]::MoveWindow($h,[int]$env:PA_X,[int]$env:PA_Y,[int]$env:PA_W,[int]$env:PA_H,$true) }
  default{ @{ ok=$false; error='unknown op' } | ConvertTo-Json -Compress; exit 0 }
}
@{ ok=$true; title=$p.MainWindowTitle; pid=$p.Id } | ConvertTo-Json -Compress`;

// UIA patterns: find the element under (PA_X,PA_Y), check its name still matches PA_NAME, then use the best pattern.
export const uiaScript = () => `
$pt=New-Object System.Windows.Point ([double]$env:PA_X),([double]$env:PA_Y)
$e=[System.Windows.Automation.AutomationElement]::FromPoint($pt)
if($e -eq $null){ @{ ok=$false; error='no element at that point' } | ConvertTo-Json -Compress; exit 0 }
$want=$env:PA_NAME
function Pat($el,$P){ $o=$null; if($el.TryGetCurrentPattern($P,[ref]$o)){ return $o } else { return $null } }
$cur=$e; $depth=0; $used=$null
while($cur -ne $null -and $depth -lt 4){
  $name=$cur.Current.Name
  if($want -and $name -and -not ($name.ToLower().Contains($want.ToLower()) -or $want.ToLower().Contains($name.ToLower()))){ $cur=[System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($cur); $depth++; continue }
  switch($env:PA_OP){
    'set_value'{ $o=Pat $cur ([System.Windows.Automation.ValuePattern]::Pattern); if($o -ne $null -and -not $o.Current.IsReadOnly){ $o.SetValue($env:PA_TEXT); $used='value' } }
    'select'{ $o=Pat $cur ([System.Windows.Automation.SelectionItemPattern]::Pattern); if($o -ne $null){ $o.Select(); $used='select' } }
    'toggle'{ $o=Pat $cur ([System.Windows.Automation.TogglePattern]::Pattern); if($o -ne $null){ $o.Toggle(); $used='toggle' } }
    'expand'{ $o=Pat $cur ([System.Windows.Automation.ExpandCollapsePattern]::Pattern); if($o -ne $null){ $o.Expand(); $used='expand' } }
    default{
      $o=Pat $cur ([System.Windows.Automation.InvokePattern]::Pattern); if($o -ne $null){ $o.Invoke(); $used='invoke' }
      else { $o=Pat $cur ([System.Windows.Automation.TogglePattern]::Pattern); if($o -ne $null){ $o.Toggle(); $used='toggle' }
      else { $o=Pat $cur ([System.Windows.Automation.SelectionItemPattern]::Pattern); if($o -ne $null){ $o.Select(); $used='select' } } }
    }
  }
  if($used){ break }
  $cur=[System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($cur); $depth++
}
if($used){ @{ ok=$true; pattern=$used; name=$cur.Current.Name } | ConvertTo-Json -Compress }
else { @{ ok=$false; error='no suitable UI Automation pattern on that element (use screen_act click instead)' } | ConvertTo-Json -Compress }`;

// pywinauto alternative observer (optional: python -m pip install pywinauto). Same output shape as the PowerShell observer.
export const PYWINAUTO_SCRIPT = `
import json, sys
try:
    from pywinauto import Desktop
except Exception:
    print(json.dumps({"error": "nopywinauto"})); sys.exit(0)
limit = int(sys.argv[1]) if len(sys.argv) > 1 else 600
d = Desktop(backend="uia")
wins = []; els = []; active = None
for w in d.windows():
    try:
        t = w.window_text()
        if not t: continue
        a = w.has_focus() if hasattr(w, "has_focus") else False
        wins.append({"title": t, "active": bool(a)})
        if a and active is None: active = w
    except Exception: pass
if active is None and d.windows():
    try: active = d.windows()[0]
    except Exception: pass
if active is not None:
    try:
        for e in active.descendants():
            if len(els) >= limit: break
            try:
                i = e.element_info; r = i.rectangle
                if r.width() <= 0 or r.height() <= 0 or not e.is_visible(): continue
                els.append({"role": (i.control_type or "").lower(), "name": i.name or "", "value": "", "x": r.left, "y": r.top, "w": r.width(), "h": r.height(), "enabled": bool(e.is_enabled())})
            except Exception: pass
    except Exception: pass
print(json.dumps({"source": "pywinauto", "windows": wins, "elements": els}))
`;

// ---------- Windows ----------
windowsBackend.listWindows = async () => json(await ps(winListScript()), 'Window list') ?? [];
windowsBackend.windowOp = async ({ op, title, pid, x, y, w, h }) => {
  if (!WINDOW_OPS.includes(op) || op === 'list') throw new ToolError(`Unknown window operation "${op}".`);
  if (!title && !pid) throw new ToolError('Give the window title (or part of it) or pid.');
  const env = { PA_OP: op, PA_TITLE: String(title ?? ''), PA_PID: pid ? String(int(pid, 'pid')) : '' };
  if (op === 'move_resize') Object.assign(env, { PA_X: String(int(x, 'x')), PA_Y: String(int(y, 'y')), PA_W: String(int(w, 'w')), PA_H: String(int(h, 'h')) });
  const r = json(await ps(winOpScript(), env), 'Window operation');
  if (!r?.ok) throw new ToolError(`Window ${op} failed: ${r?.error ?? 'unknown'}${r?.matches ? ` (${r.matches.join(' | ')})` : ''}.`);
  return r;
};
windowsBackend.clipboardGet = async () => (await ps('[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $t=[System.Windows.Forms.Clipboard]::GetText(); if($t){[Console]::Out.Write($t)}', {}, { sta: true }));
windowsBackend.clipboardSet = async (text) => { await ps('[System.Windows.Forms.Clipboard]::SetText($env:PA_TEXT)', { PA_TEXT: text }, { sta: true }); };
windowsBackend.uia = async ({ op = 'invoke', x, y, name = '', text = '' }) => {
  const r = json(await ps(uiaScript(), { PA_OP: op, PA_X: String(int(x, 'x')), PA_Y: String(int(y, 'y')), PA_NAME: String(name), PA_TEXT: String(text) }), 'UI Automation');
  if (!r?.ok) throw new ToolError(r?.error ?? 'UI Automation action failed.');
  return r;
};
windowsBackend.observePywinauto = async ({ maxScan = 600 } = {}) => {
  let stdout;
  try {
    ({ stdout } = await run('python', ['-c', PYWINAUTO_SCRIPT, String(int(maxScan, 'maxScan'))], { maxBuffer: 32 * 1024 * 1024, timeout: 30000 }));
  } catch (err) { throw new ToolError(`pywinauto could not run: ${String(err.message).split('\n')[0]}`); }
  const j = json(stdout, 'pywinauto');
  if (j?.error === 'nopywinauto') throw new ToolError('pywinauto is not installed (python -m pip install pywinauto).');
  return { ...j, screen: { w: 0, h: 0 } };
};

// ---------- Linux (X11) ----------
const xdo = (a) => run('xdotool', a.map(String));
function pipeTo(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    c.on('error', reject);
    c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
    c.stdin.end(input);
  });
}
linuxBackend.listWindows = async () => {
  const ids = (await xdo(['search', '--onlyvisible', '--name', '.']).catch(() => ({ stdout: '' }))).stdout.split(/\s+/).filter(Boolean);
  let active = '';
  try { active = (await xdo(['getactivewindow'])).stdout.trim(); } catch { /* none */ }
  const out = [];
  for (const id of ids.slice(0, 60)) {
    try {
      const title = (await xdo(['getwindowname', id])).stdout.trim();
      if (!title) continue;
      const g = Object.fromEntries((await xdo(['getwindowgeometry', '--shell', id])).stdout.split('\n').filter(Boolean).map((l) => l.split('=')));
      out.push({ pid: Number((await xdo(['getwindowpid', id]).catch(() => ({ stdout: 0 }))).stdout) || undefined, id, title, active: id === active, x: +g.X, y: +g.Y, w: +g.WIDTH, h: +g.HEIGHT });
    } catch { /* window vanished */ }
  }
  return out;
};
linuxBackend.windowOp = async ({ op, title, pid, x, y, w, h }) => {
  if (!title && !pid) throw new ToolError('Give the window title (or part of it) or pid.');
  const found = (await linuxBackend.listWindows()).filter((q) => (pid ? q.pid === pid : q.title.toLowerCase().includes(String(title).toLowerCase())));
  if (found.length !== 1) throw new ToolError(`Window ${op} failed: ${found.length ? 'several windows match (' + found.map((f) => f.title).join(' | ') + ')' : 'no window matches'}.`);
  const id = found[0].id;
  switch (op) {
    case 'focus': await xdo(['windowactivate', id]).catch(() => xdo(['windowfocus', id])); break; // no EWMH window manager: plain focus
    case 'minimize': await xdo(['windowminimize', id]); break;
    case 'maximize': await run('wmctrl', ['-i', '-r', id, '-b', 'add,maximized_vert,maximized_horz']); break;
    case 'restore': await run('wmctrl', ['-i', '-r', id, '-b', 'remove,maximized_vert,maximized_horz']).catch(() => xdo(['windowactivate', id])); break;
    case 'close': await run('wmctrl', ['-i', '-c', id]); break;
    case 'move_resize': await xdo(['windowmove', id, int(x, 'x'), int(y, 'y')]); await xdo(['windowsize', id, int(w, 'w'), int(h, 'h')]); break;
    default: throw new ToolError(`Unknown window operation "${op}".`);
  }
  return { ok: true, title: found[0].title };
};
linuxBackend.clipboardGet = async () => {
  try { return (await run('xclip', ['-selection', 'clipboard', '-o'])).stdout; } catch { /* try xsel */ }
  try { return (await run('xsel', ['--clipboard', '--output'])).stdout; } catch { throw new ToolError('Clipboard needs xclip or xsel installed.'); }
};
linuxBackend.clipboardSet = async (text) => {
  try { return await pipeTo('xclip', ['-selection', 'clipboard', '-i'], text); } catch { /* try xsel */ }
  try { return await pipeTo('xsel', ['--clipboard', '--input'], text); } catch { throw new ToolError('Clipboard needs xclip or xsel installed.'); }
};

// ---------- macOS (minimal) ----------
macBackend.clipboardGet = async () => (await run('pbpaste', [])).stdout;
macBackend.clipboardSet = (text) => pipeTo('pbcopy', [], text);
macBackend.listWindows = async () => {
  const { stdout } = await run('osascript', ['-e', 'tell application "System Events" to get name of (processes where background only is false)']);
  return stdout.trim().split(/,\s*/).filter(Boolean).map((title) => ({ title, process: title }));
};
macBackend.windowOp = async ({ op, title }) => {
  if (op !== 'focus') throw new ToolError(`macOS backend supports only focus (got ${op}).`);
  await run('osascript', ['on run argv\ntell application (item 1 of argv) to activate\nend run', String(title)]);
  return { ok: true, title };
};

export { windowsBackend, linuxBackend, macBackend };
