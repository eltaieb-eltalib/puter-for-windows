import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { parseTesseractTsv } from './observe.js';

const run = promisify(execFile);

/**
 * OCR engines behind one interface: (pngFile, {lang}) -> elements in IMAGE pixels
 * ({role:'text', name, x,y,w,h, words:[{text,x,y,w,h}]}). The caller maps them to screen pixels.
 * Engines: tesseract (any OS), windows (Windows 10+ built-in OCR through PowerShell, no install), paddle (python -m pip install paddleocr).
 */

export async function have(cmd) {
  try {
    await run(process.platform === 'win32' ? 'where' : 'which', [cmd]);
    return true;
  } catch {
    return false;
  }
}

// tesseract language codes -> BCP-47 for Windows OCR, and -> PaddleOCR codes.
const WIN_LANG = { eng: 'en-US', ara: 'ar-SA', fra: 'fr-FR', deu: 'de-DE', spa: 'es-ES', tur: 'tr-TR', rus: 'ru-RU' };
const PADDLE_LANG = { eng: 'en', ara: 'ar', fra: 'fr', deu: 'german', spa: 'es', tur: 'tr', rus: 'ru' };
const first = (lang) => String(lang || 'eng').split('+')[0];

export const WINDOWS_OCR_SCRIPT = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null=[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]
$asTask=([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op,$type){ $t=$asTask.MakeGenericMethod($type).Invoke($null,@($op)); [void]$t.Wait(-1); $t.Result }
$file=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:PA_FILE)) ([Windows.Storage.StorageFile])
$stream=Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$dec=Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bmp=Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$eng=$null
try{ $l=New-Object Windows.Globalization.Language($env:PA_LANG); if([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($l)){ $eng=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($l) } }catch{}
if($eng -eq $null){ $eng=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if($eng -eq $null){ throw 'No Windows OCR language pack installed (Settings > Time & Language > Language).' }
$res=Await ($eng.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
$out=@()
foreach($line in $res.Lines){
  $words=@(); foreach($w in $line.Words){ $r=$w.BoundingRect; $words+=@{ text=$w.Text; x=[int]$r.X; y=[int]$r.Y; w=[int]$r.Width; h=[int]$r.Height } }
  if($words.Count -eq 0){continue}
  $out+=@{ text=$line.Text; words=$words }
}
ConvertTo-Json -InputObject @($out) -Depth 5 -Compress
`;

export const PADDLE_SCRIPT = `
import json, os, sys
try:
    from paddleocr import PaddleOCR
except Exception:
    print(json.dumps({"error": "nopaddle"})); sys.exit(0)
f = os.environ["PA_FILE"]; lang = os.environ.get("PA_LANG", "en")
lines = []
try:
    ocr = PaddleOCR(lang=lang, use_angle_cls=False, show_log=False)
    res = ocr.ocr(f, cls=False)
    for page in res or []:
        for item in page or []:
            box, (text, conf) = item[0], item[1]
            xs = [p[0] for p in box]; ys = [p[1] for p in box]
            lines.append({"text": text, "conf": conf, "x": min(xs), "y": min(ys), "w": max(xs) - min(xs), "h": max(ys) - min(ys)})
except TypeError:
    # PaddleOCR 3.x API
    ocr = PaddleOCR(lang=lang)
    for r in ocr.predict(f):
        d = r.json.get("res", r.json) if hasattr(r, "json") else r
        for text, poly in zip(d.get("rec_texts", []), d.get("rec_polys", [])):
            xs = [p[0] for p in poly]; ys = [p[1] for p in poly]
            lines.append({"text": text, "x": min(xs), "y": min(ys), "w": max(xs) - min(xs), "h": max(ys) - min(ys)})
print(json.dumps({"lines": lines}))
`;

const pyExe = () => (process.platform === 'win32' ? 'python' : 'python3');

export function normalizeLines(lines) {
  return lines
    .filter((l) => l && String(l.text ?? '').trim())
    .map((l) => {
      const words = (l.words ?? []).map((w) => ({ text: w.text, x: Math.round(w.x), y: Math.round(w.y), w: Math.round(w.w), h: Math.round(w.h) }));
      let x = l.x, y = l.y, w = l.w, h = l.h;
      if (words.length) {
        x = Math.min(...words.map((q) => q.x)); y = Math.min(...words.map((q) => q.y));
        w = Math.max(...words.map((q) => q.x + q.w)) - x; h = Math.max(...words.map((q) => q.y + q.h)) - y;
      }
      return { role: 'text', name: String(l.text).trim(), x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), words };
    });
}

export const engines = {
  async tesseract(file, { lang = 'eng' } = {}) {
    if (!(await have('tesseract'))) throw new ToolError('OCR needs tesseract on PATH (install it, plus language data such as ara for Arabic).');
    const { stdout } = await run('tesseract', [file, 'stdout', '-l', lang, 'tsv'], { maxBuffer: 64 * 1024 * 1024 });
    return parseTesseractTsv(stdout, { scale: 1 });
  },
  async windows(file, { lang = 'eng' } = {}) {
    if (process.platform !== 'win32') throw new ToolError('The Windows OCR engine only exists on Windows 10 or newer.');
    try {
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_OCR_SCRIPT], {
        env: { ...process.env, PA_FILE: file, PA_LANG: WIN_LANG[first(lang)] ?? first(lang) },
        maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 60000,
      });
      return normalizeLines(JSON.parse(stdout.trim() || '[]'));
    } catch (err) {
      throw new ToolError(`Windows OCR failed (needs Windows 10+ and PowerShell 5): ${String(err.message).split('\n')[0]}`);
    }
  },
  async paddle(file, { lang = 'eng' } = {}) {
    let stdout;
    try {
      ({ stdout } = await run(pyExe(), ['-c', PADDLE_SCRIPT], { env: { ...process.env, PA_FILE: file, PA_LANG: PADDLE_LANG[first(lang)] ?? 'en' }, maxBuffer: 64 * 1024 * 1024, timeout: 180000 }));
    } catch (err) {
      throw new ToolError(`PaddleOCR could not run: ${String(err.message).split('\n')[0]}`);
    }
    const j = JSON.parse(stdout.trim() || '{}');
    if (j.error === 'nopaddle') throw new ToolError('PaddleOCR is not installed (python -m pip install paddlepaddle paddleocr).');
    return normalizeLines(j.lines ?? []);
  },
};

/** Which engine will `auto` use here? tesseract if installed, else Windows OCR on Windows, else PaddleOCR if importable. */
export async function pickEngine(preferred = 'auto') {
  if (preferred !== 'auto') {
    if (!engines[preferred]) throw new ToolError(`Unknown OCR engine "${preferred}" (use auto, tesseract, windows or paddle).`);
    return preferred;
  }
  if (await have('tesseract')) return 'tesseract';
  if (process.platform === 'win32') return 'windows';
  try {
    const { stdout } = await run(pyExe(), ['-c', 'import importlib.util as u;print(1 if u.find_spec("paddleocr") else 0)'], { timeout: 15000 });
    if (stdout.trim() === '1') return 'paddle';
  } catch { /* no python */ }
  return 'tesseract'; // will explain what to install
}

export async function ocrFile(file, { lang = 'eng', engine = 'auto' } = {}) {
  const name = await pickEngine(engine);
  return { engine: name, elements: await engines[name](file, { lang }) };
}

export async function withTempPng(png, fn) {
  const file = path.join(os.tmpdir(), `puter-ocr-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);
  try {
    await fs.writeFile(file, png);
    return await fn(file);
  } finally {
    await fs.rm(file, { force: true });
  }
}

export { spawn };
