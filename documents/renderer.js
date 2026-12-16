import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../utils/errors.js';

// One place that knows how to turn a .docx into a PDF. Engines:
//   wordcraft   - the WordCraft command line (Word-2010-faithful layout). Embedded in vendor/wordcraft when built,
//                 or any binary/command you configure. Optional: everything works without it.
//   libreoffice - soffice --headless
//   word        - Microsoft Word through PowerShell (Windows only; handled by docx_export)
// "auto" picks WordCraft when it is available and falls back to LibreOffice if it is missing or fails.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXE = process.platform === 'win32' ? '.exe' : '';

export function run(cmd, args, { timeout = 120000, signal, cwd, env } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal, cwd, env: env ? { ...process.env, ...env } : process.env });
    let out = '', err = '';
    const t = setTimeout(() => p.kill(), timeout);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e.message) }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
export async function which(cmd) {
  const r = await run(process.platform === 'win32' ? 'where' : 'which', [cmd], { timeout: 5000 });
  return r.code === 0 ? r.out.split(/\r?\n/)[0].trim() : null;
}
const exists = (p) => fs.access(p).then(() => true, () => false);

/** Split a command line template into argv, honouring double quotes. */
export function splitCommand(line) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/**
 * Locate WordCraft. Order: PUTER_WORDCRAFT_CMD (full command with {input} and {output}), PUTER_WORDCRAFT_BIN (binary, used as
 * "<bin> convert {input} {output}"), settings.wordcraft.cmd / .bin, the embedded build under vendor/wordcraft, then PATH.
 * Returns { argv, source } where argv still contains the {input}/{output} placeholders, or null.
 */
export async function findWordcraft(settings = {}, env = process.env) {
  if (env.PUTER_WORDCRAFT === '0') return null;
  const cfg = settings?.wordcraft ?? {};
  const cmd = env.PUTER_WORDCRAFT_CMD || cfg.cmd;
  if (cmd) {
    const argv = splitCommand(cmd);
    if (!argv.some((a) => a.includes('{input}')) || !argv.some((a) => a.includes('{output}'))) throw new ToolError('PUTER_WORDCRAFT_CMD must contain {input} and {output}.');
    return { argv, source: 'PUTER_WORDCRAFT_CMD' };
  }
  const bins = [
    [env.PUTER_WORDCRAFT_BIN, 'PUTER_WORDCRAFT_BIN'], [cfg.bin, 'settings.wordcraft.bin'],
    [path.join(ROOT, 'vendor', 'wordcraft', 'bin', `${process.platform}-${process.arch}`, `wordcraft-cli${EXE}`), 'embedded (vendor/wordcraft/bin)'],
    [path.join(ROOT, 'vendor', 'wordcraft', 'target', 'release', `wordcraft-cli${EXE}`), 'embedded (vendor/wordcraft/target)'],
  ];
  for (const [p, source] of bins) if (p && (await exists(p))) return { argv: [p, 'convert', '{input}', '{output}'], source };
  const onPath = await which(`wordcraft-cli${EXE ? '' : ''}`);
  if (onPath) return { argv: [onPath, 'convert', '{input}', '{output}'], source: 'PATH' };
  return null;
}

/** Run WordCraft on one file. Returns { ok, ms, err }. */
export async function wordcraftConvert(wc, input, output, { timeout = 180000, signal } = {}) {
  const argv = wc.argv.map((a) => a.replaceAll('{input}', input).replaceAll('{output}', output));
  const t0 = Date.now();
  const r = await run(argv[0], argv.slice(1), { timeout, signal });
  const ok = r.code === 0 && (await exists(output)) && (await fs.stat(output)).size > 100;
  return { ok, ms: Date.now() - t0, err: ok ? '' : (r.err || r.out || `exit ${r.code}`).slice(0, 400) };
}

export async function libreofficePdf(input, output, { timeout = 150000, signal } = {}) {
  const soffice = (await which('soffice')) ?? (await which('libreoffice'));
  if (!soffice) return { ok: false, ms: 0, err: 'LibreOffice (soffice) not found' };
  const prof = await fs.mkdtemp(path.join(os.tmpdir(), 'lo-prof-'));
  const tmpOut = await fs.mkdtemp(path.join(os.tmpdir(), 'lo-out-'));
  const t0 = Date.now();
  try {
    const r = await run(soffice, ['--headless', '--norestore', `-env:UserInstallation=file://${prof.replace(/\\/g, '/')}`, '--convert-to', 'pdf', '--outdir', tmpOut, input], { timeout, signal });
    const produced = path.join(tmpOut, `${path.basename(input).replace(/\.[^.]+$/, '')}.pdf`);
    if (r.code !== 0 || !(await exists(produced))) return { ok: false, ms: Date.now() - t0, err: (r.err || r.out || `exit ${r.code}`).slice(0, 400) };
    await fs.copyFile(produced, output);
    return { ok: true, ms: Date.now() - t0, err: '' };
  } finally {
    await fs.rm(prof, { recursive: true, force: true });
    await fs.rm(tmpOut, { recursive: true, force: true });
  }
}

/**
 * docx -> pdf with the chosen engine. engine: auto | wordcraft | libreoffice.
 * Returns { engine, ms, fellBack?, note? }. Throws ToolError only when no engine can produce the PDF.
 */
export async function renderPdf(input, output, { engine = 'auto', settings, signal } = {}) {
  await fs.mkdir(path.dirname(output), { recursive: true });
  let note = '';
  if (engine === 'auto' || engine === 'wordcraft') {
    const wc = await findWordcraft(settings);
    if (wc) {
      const r = await wordcraftConvert(wc, input, output, { signal });
      if (r.ok) return { engine: 'wordcraft', ms: r.ms, via: wc.source };
      if (engine === 'wordcraft') throw new ToolError(`WordCraft failed (${wc.source}): ${r.err}`);
      note = `WordCraft failed (${r.err.split('\n')[0]}); used LibreOffice instead.`;
    } else if (engine === 'wordcraft') {
      throw new ToolError('WordCraft is not installed here. Build it with "node scripts/build-wordcraft.js" (needs Rust), or set PUTER_WORDCRAFT_BIN to a wordcraft-cli binary, or use engine "libreoffice".');
    }
  }
  const lo = await libreofficePdf(input, output, { signal });
  if (lo.ok) return { engine: 'libreoffice', ms: lo.ms, fellBack: !!note, note: note || undefined };
  throw new ToolError(`No renderer could produce the PDF. ${note} LibreOffice: ${lo.err}`.trim());
}

/** Which PDF renderers this machine has, as a short human sentence (never throws). */
export async function describeRenderers(settings) {
  const have = [];
  try { if (await findWordcraft(settings)) have.push('WordCraft'); } catch {}
  if ((await which('soffice')) ?? (await which('libreoffice'))) have.push('LibreOffice');
  const word = process.platform === 'win32';
  const list = have.length ? have.join(', ') : 'none';
  return `Renderers available here: ${list}${word ? ' (Microsoft Word via PowerShell is only used when asked: engine "word")' : ''}. Missing: ${['WordCraft', 'LibreOffice'].filter((x) => !have.includes(x)).join(', ') || 'nothing'}. Install LibreOffice from libreoffice.org, or build WordCraft with "node scripts/build-wordcraft.js".`;
}
