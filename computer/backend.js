import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';

const run = promisify(execFile);

/**
 * A backend is: { name, screenshot({maxWidth}) -> {png: Buffer, width, height, screenWidth, screenHeight},
 *   move(x,y), click(x,y,{button,double}), drag(x1,y1,x2,y2), type(text), key(combo), scroll(x,y,dx,dy) }
 * All coordinates are SCREEN pixels. Commands are started with execFile (no shell); text typed by the
 * model is passed as an argument or an environment variable, never spliced into a script.
 * These OS backends need the tools named below and are NOT exercised by the test suite (it uses a mock).
 */

const psExe = 'powershell.exe';
const PS_PRELUDE = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public class PA { 
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[void][PA]::SetProcessDPIAware()
`;

async function ps(script, env = {}) {
  const { stdout } = await run(psExe, ['-NoProfile', '-NonInteractive', '-Command', PS_PRELUDE + script], {
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

const intArg = (v, name) => {
  if (!Number.isFinite(v)) throw new ToolError(`${name} must be a number.`);
  return Math.round(v);
};

// SendKeys syntax: ^ ctrl, % alt, + shift. Named keys go in braces. Windows key is not available there.
const SENDKEYS = { enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', escape: '{ESC}', esc: '{ESC}', backspace: '{BACKSPACE}', delete: '{DELETE}', up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}', home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}', space: ' ', f1: '{F1}', f2: '{F2}', f3: '{F3}', f4: '{F4}', f5: '{F5}', f6: '{F6}', f7: '{F7}', f8: '{F8}', f9: '{F9}', f10: '{F10}', f11: '{F11}', f12: '{F12}' };

export function toSendKeys(combo) {
  const parts = String(combo).toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new ToolError('Empty key combo.');
  const key = parts.pop();
  let prefix = '';
  for (const m of parts) {
    if (m === 'ctrl' || m === 'control') prefix += '^';
    else if (m === 'alt') prefix += '%';
    else if (m === 'shift') prefix += '+';
    else throw new ToolError(`Unsupported modifier "${m}" on Windows (use ctrl, alt, shift).`);
  }
  const named = SENDKEYS[key];
  if (named) return prefix + named;
  if (key.length === 1) return prefix + (/[+^%~(){}[\]]/.test(key) ? `{${key}}` : key);
  throw new ToolError(`Unknown key "${key}".`);
}

export const windowsBackend = {
  name: 'windows',
  async screenshot({ maxWidth = 1280, region = null, upscale = 1 } = {}) {
    // region = {x,y,w,h} in screen pixels (cropped before scaling; upscale > 1 enlarges it for better OCR).
    const rg = region ? [region.x, region.y, region.w, region.h].map((v, i) => intArg(v, 'region')) : [0, 0, 0, 0];
    const out = await ps(`
$b=[System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height
$g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left,$b.Top,0,0,$bmp.Size)
$rx=[int]$env:PA_RX; $ry=[int]$env:PA_RY; $rw=[int]$env:PA_RW; $rh=[int]$env:PA_RH
if($rw -gt 0 -and $rh -gt 0){ $rect=New-Object System.Drawing.Rectangle ($rx-$b.Left),($ry-$b.Top),$rw,$rh; $bmp=$bmp.Clone($rect,$bmp.PixelFormat) }
$up=[double]$env:PA_UP
$w=[int]([Math]::Min($bmp.Width*$up,[int]$env:PA_MAXW)); $h=[int]($bmp.Height*$w/$bmp.Width)
$r=New-Object System.Drawing.Bitmap $bmp,$w,$h
$ms=New-Object System.IO.MemoryStream; $r.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png)
"$($b.Width) $($b.Height) $w $h " + [Convert]::ToBase64String($ms.ToArray())`, { PA_MAXW: String(maxWidth), PA_RX: String(rg[0]), PA_RY: String(rg[1]), PA_RW: String(rg[2]), PA_RH: String(rg[3]), PA_UP: String(upscale) });
    const [sw, sh, w, h, b64] = out.trim().split(' ');
    return { png: Buffer.from(b64, 'base64'), width: +w, height: +h, screenWidth: +sw, screenHeight: +sh, region: region ?? null, regionApplied: Boolean(region) };
  },
  async move(x, y) {
    await ps(`[void][PA]::SetCursorPos(${intArg(x, 'x')},${intArg(y, 'y')})`);
  },
  async click(x, y, { button = 'left', double = false } = {}) {
    const [down, up] = button === 'right' ? [8, 16] : button === 'middle' ? [32, 64] : [2, 4];
    const once = `[PA]::mouse_event(${down},0,0,0,[UIntPtr]::Zero); [PA]::mouse_event(${up},0,0,0,[UIntPtr]::Zero)`;
    await ps(`[void][PA]::SetCursorPos(${intArg(x, 'x')},${intArg(y, 'y')}); Start-Sleep -Milliseconds 60; ${once}${double ? `; Start-Sleep -Milliseconds 80; ${once}` : ''}`);
  },
  async drag(x1, y1, x2, y2) {
    await ps(`[void][PA]::SetCursorPos(${intArg(x1, 'x1')},${intArg(y1, 'y1')}); Start-Sleep -Milliseconds 80; [PA]::mouse_event(2,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 120; [void][PA]::SetCursorPos(${intArg(x2, 'x2')},${intArg(y2, 'y2')}); Start-Sleep -Milliseconds 120; [PA]::mouse_event(4,0,0,0,[UIntPtr]::Zero)`);
  },
  async type(text) {
    // Text goes through the environment and is escaped for SendKeys inside PowerShell, never into the script.
    await ps(`$t=$env:PA_TEXT -replace '([+^%~(){}\\[\\]])','{$1}'; [System.Windows.Forms.SendKeys]::SendWait($t)`, { PA_TEXT: text });
  },
  async key(combo) {
    await ps(`[System.Windows.Forms.SendKeys]::SendWait($env:PA_KEYS)`, { PA_KEYS: toSendKeys(combo) });
  },
  async scroll(x, y, dx, dy) {
    // 120 = one wheel notch; positive dy scrolls down (so the wheel delta is negative).
    await ps(`[void][PA]::SetCursorPos(${intArg(x, 'x')},${intArg(y, 'y')}); [PA]::mouse_event(0x0800,0,0,${-intArg(dy, 'dy') * 120},[UIntPtr]::Zero)${dx ? `; [PA]::mouse_event(0x1000,0,0,${intArg(dx, 'dx') * 120},[UIntPtr]::Zero)` : ''}`);
  },
};

const x = (args) => run('xdotool', args.map(String));

export const linuxBackend = {
  name: 'linux-x11',
  async screenshot({ maxWidth = 1280, region = null, upscale = 1 } = {}) {
    const file = path.join(os.tmpdir(), `puter-shot-${process.pid}-${Date.now()}.png`);
    try {
      let tool = 'scrot';
      try {
        await run('scrot', ['-o', '-q', '5', file]);
      } catch {
        tool = 'import';
        await run('import', ['-window', 'root', file]);
      }
      const geo = (await x(['getdisplaygeometry'])).stdout.trim().split(/\s+/).map(Number);
      const [sw, sh] = geo;
      let w = sw, h = sh;
      if (sw > maxWidth && !region) {
        try {
          await run('convert', [file, '-resize', `${maxWidth}x`, file]);
          w = maxWidth;
          h = Math.round((sh * maxWidth) / sw);
        } catch { /* no ImageMagick: send full size and report its true dimensions */ }
      }
      if (!region && upscale > 1) {
        try {
          await run('convert', [file, '-resize', `${Math.round(upscale * 100)}%`, file]);
          w = Math.round(sw * upscale);
          h = Math.round(sh * upscale);
        } catch { /* no ImageMagick: OCR at 1x */ }
      }
      let regionApplied = false;
      if (region) {
        try {
          await run('convert', [file, '-crop', `${intArg(region.w, 'w')}x${intArg(region.h, 'h')}+${intArg(region.x, 'x')}+${intArg(region.y, 'y')}`, '+repage', ...(upscale > 1 ? ['-resize', `${Math.round(upscale * 100)}%`] : []), file]);
          regionApplied = true;
        } catch { /* no ImageMagick: caller filters the full-screen result */ }
      }
      return { png: await fs.readFile(file), width: regionApplied ? Math.round(region.w * (upscale > 1 ? upscale : 1)) : w, height: regionApplied ? Math.round(region.h * (upscale > 1 ? upscale : 1)) : h, screenWidth: sw, screenHeight: sh, via: tool, region: region ?? null, regionApplied };
    } finally {
      await fs.rm(file, { force: true });
    }
  },
  async move(px, py) {
    await x(['mousemove', intArg(px, 'x'), intArg(py, 'y')]);
  },
  async click(px, py, { button = 'left', double = false } = {}) {
    const b = button === 'right' ? 3 : button === 'middle' ? 2 : 1;
    await x(['mousemove', intArg(px, 'x'), intArg(py, 'y'), 'click', ...(double ? ['--repeat', 2, '--delay', 80] : []), b]);
  },
  async drag(x1, y1, x2, y2) {
    await x(['mousemove', intArg(x1, 'x1'), intArg(y1, 'y1'), 'mousedown', 1, 'mousemove', intArg(x2, 'x2'), intArg(y2, 'y2'), 'mouseup', 1]);
  },
  async type(text) {
    await x(['type', '--delay', 20, '--', text]);
  },
  async key(combo) {
    await x(['key', '--', String(combo).replace(/\bctrl\b/i, 'ctrl')]);
  },
  async scroll(px, py, dx, dy) {
    await x(['mousemove', intArg(px, 'x'), intArg(py, 'y')]);
    const v = intArg(dy, 'dy');
    if (v) await x(['click', '--repeat', Math.abs(v), v > 0 ? 5 : 4]);
    const h = intArg(dx, 'dx');
    if (h) await x(['click', '--repeat', Math.abs(h), h > 0 ? 7 : 6]);
  },
};

const MAC_KEYCODES = { enter: 36, return: 36, tab: 48, space: 49, backspace: 51, delete: 117, escape: 53, esc: 53, left: 123, right: 124, down: 125, up: 126 };
const osa = (script, ...args) => run('osascript', ['-e', script, ...args.map(String)]);

export const macBackend = {
  name: 'macos',
  async screenshot({ maxWidth = 1280 } = {}) {
    const file = path.join(os.tmpdir(), `puter-shot-${process.pid}-${Date.now()}.png`);
    try {
      await run('screencapture', ['-x', '-t', 'png', file]);
      const info = (await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file])).stdout;
      const pw = +/pixelWidth: (\d+)/.exec(info)?.[1], ph = +/pixelHeight: (\d+)/.exec(info)?.[1];
      // Retina: screen points are usually half the pixels. Report the shrunk image and map back to points.
      const bounds = (await osa('tell application "Finder" to get bounds of window of desktop')).stdout.trim().split(/,\s*/).map(Number);
      const [sw, sh] = [bounds[2], bounds[3]];
      await run('sips', ['-Z', String(Math.min(maxWidth, pw)), file]);
      const after = (await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file])).stdout;
      return { png: await fs.readFile(file), width: +/pixelWidth: (\d+)/.exec(after)?.[1], height: +/pixelHeight: (\d+)/.exec(after)?.[1], screenWidth: sw || pw, screenHeight: sh || ph };
    } finally {
      await fs.rm(file, { force: true });
    }
  },
  async move(px, py) { await run('cliclick', [`m:${intArg(px, 'x')},${intArg(py, 'y')}`]); },
  async click(px, py, { button = 'left', double = false } = {}) {
    if (button !== 'left') throw new ToolError('Only left click is supported on macOS (cliclick).');
    await run('cliclick', [`${double ? 'dc' : 'c'}:${intArg(px, 'x')},${intArg(py, 'y')}`]);
  },
  async drag(x1, y1, x2, y2) { await run('cliclick', [`dd:${intArg(x1, 'x1')},${intArg(y1, 'y1')}`, `du:${intArg(x2, 'x2')},${intArg(y2, 'y2')}`]); },
  async type(text) { await osa('on run argv\ntell application "System Events" to keystroke (item 1 of argv)\nend run', text); },
  async key(combo) {
    const parts = String(combo).toLowerCase().split('+').map((s) => s.trim());
    const key = parts.pop();
    const mods = parts.map((m) => ({ ctrl: 'control down', control: 'control down', alt: 'option down', option: 'option down', shift: 'shift down', cmd: 'command down', command: 'command down', meta: 'command down' }[m])).filter(Boolean);
    if (mods.length !== parts.length) throw new ToolError('Unsupported modifier.');
    const using = mods.length ? ` using {${mods.join(', ')}}` : '';
    if (MAC_KEYCODES[key] !== undefined) await osa(`tell application "System Events" to key code ${MAC_KEYCODES[key]}${using}`);
    else if (key.length === 1) await osa(`on run argv\ntell application "System Events" to keystroke (item 1 of argv)${using}\nend run`, key);
    else throw new ToolError(`Unknown key "${key}".`);
  },
  async scroll() { throw new ToolError('Scrolling is not supported by the macOS backend (cliclick has no scroll). Use the Page Down / arrow keys with the key action instead.'); },
};

// ---------- text observation (accessibility tree first, OCR fallback) ----------
import { ocrFile, withTempPng, have } from './ocr-engines.js';

/** OCR fallback: screenshot -> OCR engine (tesseract | windows | paddle, see computer/ocr-engines.js) -> text lines with screen coordinates. */
export async function ocrObserve(backend, { lang = 'eng', region = null, upscale = region ? 3 : 2, engine = 'auto' } = {}) {
  const shot = await backend.screenshot({ maxWidth: 6000, upscale, ...(region ? { region } : {}) });
  const { engine: used, elements: raw } = await withTempPng(shot.png, (file) => ocrFile(file, { lang, engine }));
  const mul = (e, k, dx = 0, dy = 0) => ({ ...e, x: Math.round(e.x * k) + dx, y: Math.round(e.y * k) + dy, w: Math.round(e.w * k), h: Math.round(e.h * k), words: (e.words ?? []).map((w) => ({ ...w, x: Math.round(w.x * k) + dx, y: Math.round(w.y * k) + dy, w: Math.round(w.w * k), h: Math.round(w.h * k) })) });
  let elements;
  if (region && shot.regionApplied) {
    // Boxes are relative to the crop (possibly enlarged): map back to screen pixels.
    elements = raw.map((e) => mul(e, region.w / shot.width, Math.round(region.x), Math.round(region.y)));
  } else {
    elements = raw.map((e) => mul(e, shot.screenWidth / shot.width));
    if (region) elements = elements.filter((e) => e.x >= region.x && e.y >= region.y && e.x + e.w <= region.x + region.w && e.y + e.h <= region.y + region.h);
  }
  return { source: 'ocr', ocrEngine: used, screen: { w: shot.screenWidth, h: shot.screenHeight }, windows: [], elements };
}

const parseJsonOut = (s) => {
  try {
    return JSON.parse(s.trim() || '[]');
  } catch {
    throw new ToolError('The accessibility helper returned unreadable output.');
  }
};

windowsBackend.observe = async function observe({ maxScan = 600 } = {}) {
  const out = await ps(`
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public class FG { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }
"@
$fg=[FG]::GetForegroundWindow()
$wins=@(Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { @{ title=$_.MainWindowTitle; active=($_.MainWindowHandle -eq $fg) } })
$els=@()
if ($fg -ne [IntPtr]::Zero) {
  $root=[System.Windows.Automation.AutomationElement]::FromHandle($fg)
  $all=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
  $n=[Math]::Min($all.Count,${intArg(maxScan, 'maxScan')})
  for($i=0;$i -lt $n;$i++){
    try{ $e=$all.Item($i); $c=$e.Current
      if($c.IsOffscreen){continue}
      $r=$c.BoundingRectangle; if($r.IsEmpty){continue}
      $v=''; try{ $p=$e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); $v=$p.Current.Value }catch{}
      $els+=@{ role=($c.ControlType.ProgrammaticName -replace 'ControlType\.','').ToLower(); name=$c.Name; value=$v; x=[int]$r.X; y=[int]$r.Y; w=[int]$r.Width; h=[int]$r.Height; enabled=$c.IsEnabled }
    }catch{}
  }
}
$b=[System.Windows.Forms.SystemInformation]::VirtualScreen
$g2=[System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero); $dpi=[int]$g2.DpiX
@{ source='uia'; screen=@{w=$b.Width;h=$b.Height;dpi=$dpi}; windows=$wins; elements=$els } | ConvertTo-Json -Depth 5 -Compress`);
  return parseJsonOut(out);
};
windowsBackend.focus = async function focus(title) {
  await ps(`Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.Interaction]::AppActivate($env:PA_TITLE)`, { PA_TITLE: title });
};

const ATSPI_PY = `
import json,sys
try:
    import pyatspi
except Exception:
    print(json.dumps({"error":"nopyatspi"})); sys.exit(0)
els=[];wins=[]
desk=pyatspi.Registry.getDesktop(0)
def walk(a,depth,limit=${'$'}{LIMIT}):
    if len(els)>=limit or depth>40: return
    try:
        st=a.getState()
        if not st.contains(pyatspi.STATE_SHOWING): return
        role=a.getRoleName()
        c=a.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        val=''
        try: val=a.queryText().getText(0,200)
        except Exception: pass
        els.append({"role":role,"name":a.name or "","value":val,"x":c.x,"y":c.y,"w":c.width,"h":c.height,"enabled":st.contains(pyatspi.STATE_ENABLED)})
        for i in range(a.childCount): walk(a.getChildAtIndex(i),depth+1)
    except Exception: pass
for app in desk:
    try:
        for w in app:
            if w.getRole()==pyatspi.ROLE_FRAME:
                act=w.getState().contains(pyatspi.STATE_ACTIVE)
                wins.append({"title":w.name,"active":act})
                if act: walk(w,0)
    except Exception: pass
print(json.dumps({"source":"atspi","windows":wins,"elements":els}))
`;

linuxBackend.observe = async function observe({ maxScan = 600 } = {}) {
  const geo = (await x(['getdisplaygeometry'])).stdout.trim().split(/\s+/).map(Number);
  let res = null;
  if (await have('python3')) {
    try {
      const { stdout } = await run('python3', ['-c', ATSPI_PY.replace('${LIMIT}', String(intArg(maxScan, 'maxScan')))], { timeout: 20000, maxBuffer: 32 * 1024 * 1024 });
      const j = parseJsonOut(stdout);
      if (!j.error && j.elements?.length) res = j;
    } catch { /* fall through to window list + OCR */ }
  }
  let windows = res?.windows ?? [];
  if (!windows.length) {
    try {
      const active = (await x(['getactivewindow', 'getwindowname'])).stdout.trim();
      windows = [{ title: active, active: true }];
    } catch { /* no window manager info */ }
  }
  return { ...(res ?? { source: 'none', elements: [] }), windows, screen: { w: geo[0], h: geo[1] } };
};
linuxBackend.focus = async function focus(title) {
  await x(['search', '--name', title, 'windowactivate']);
};

macBackend.observe = async function observe({ maxScan = 150 } = {}) {
  const script = `tell application "System Events"
 set p to first process whose frontmost is true
 set out to "WIN" & tab & (name of p) & linefeed
 try
  set els to entire contents of window 1 of p
  set n to 0
  repeat with e in els
   set n to n + 1
   if n > ${intArg(maxScan, 'maxScan')} then exit repeat
   try
    set pos to position of e
    set sz to size of e
    set nm to ""
    try
     set nm to (name of e) as text
    end try
    set out to out & (role of e) & tab & nm & tab & (item 1 of pos) & tab & (item 2 of pos) & tab & (item 1 of sz) & tab & (item 2 of sz) & linefeed
   end try
  end repeat
 end try
 return out
end tell`;
  const { stdout } = await osa(script);
  const windows = [];
  const elements = [];
  for (const line of stdout.split(/\r?\n/)) {
    const c = line.split('\t');
    if (c[0] === 'WIN') windows.push({ title: c[1], active: true });
    else if (c.length >= 6) elements.push({ role: c[0].replace(/^AX/, '').toLowerCase(), name: c[1], x: +c[2], y: +c[3], w: +c[4], h: +c[5] });
  }
  return { source: 'ax', windows, elements, screen: { w: 0, h: 0 } };
};
macBackend.focus = async function focus(title) {
  await osa('on run argv\ntell application (item 1 of argv) to activate\nend run', title);
};

export function detectBackend(platform = process.platform) {
  if (platform === 'win32') return windowsBackend;
  if (platform === 'darwin') return macBackend;
  if (platform === 'linux') return linuxBackend;
  throw new ToolError(`Computer use is not supported on ${platform}.`);
}
