import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ToolError } from '../utils/errors.js';
import { createPolicy } from './qemu-policy.js';

// Backend that drives a virtual machine through an external VM control command (settings.qemu.command): QMP screenshots and input,
// the 17-action computer Tool API, snapshots. We do NOT reimplement
// QMP: every operation runs that command (settings.qemu.command; execFile, execFile, no shell, arguments never spliced into a script).
//   screenshot -> <command> vm screenshot NAME -o FILE        (the screen is then OCR'd to text by puter)
//   click/...  -> <command> vm do NAME left_click '{"coordinate":[x,y]}'
//   type       -> vm do NAME type '{"text":..}'; Arabic text is typed EXTERNALLY by the control command
//                 (positional QMP keys with the guest's Arabic keyboard layout). There is NO in-guest
//                 agent: <command> guest ... is rejected by external-only commands (see scripts/puter-vm.js).
// Coordinates are those of the image the command returns (it shrinks big screens to a 1568 px long edge; `do` uses the
// same frame), so puter reports that size as the "screen" and everything stays consistent.
// Coordinates are those of the image the command returns (it shrinks big screens to a 1568 px long edge; `do` uses the
// same frame), so puter reports that size as the "screen" and everything stays consistent.
// NOT exercised against a real VM by the test suite (see docs/COMPUTER-AGENT-STATUS.md): tests use a fake CLI.

const exec = (file, args, opts) => new Promise((resolve) => {
  execFile(file, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), spawnError: err && typeof err.code === 'string' ? err : null });
  });
});

export const splitCommand = (c) => (Array.isArray(c) ? c.map(String) : String(c ?? 'puter-vm').trim().split(/\s+/).filter(Boolean));
export const qemuConfig = (settings) => ({ enabled: false, command: 'puter-vm', vm: '', env: {}, timeoutMs: 120000, policy: {}, ...(settings?.qemu ?? {}) });

export function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new ToolError('The VM control command did not return a PNG screenshot.');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Run the VM control command. Returns {code, stdout, stderr}; throws ToolError when it cannot be started. */
export async function vmctl(settings, args, { timeoutMs } = {}) {
  const c = qemuConfig(settings);
  const [file, ...pre] = splitCommand(c.command);
  const env = { ...process.env, ...Object.fromEntries(Object.entries(c.env ?? {}).map(([k, v]) => [k, String(v)])) };
  const r = await exec(file, [...pre, ...args], { env, timeout: timeoutMs ?? c.timeoutMs });
  if (['ENOENT', 'EACCES'].includes(r.spawnError?.code)) throw new ToolError(`Cannot run "${c.command}". Install the VM control tool or set settings.qemu.command to its command line.`);
  return r;
}

export function createQemuBackend(settings, { vm } = {}) {
  const c = qemuConfig(settings);
  const policy = createPolicy(c.policy);
  const name = vm ?? c.vm;
  const needVm = () => {
    if (!name) throw new ToolError('No VM selected. Set settings.qemu.vm (or ask the user which VM; vm_manage action=list shows them).');
    return name;
  };
  const guard = (action, args) => {
    const d = policy.check(action, args);
    if (d.verdict === 'deny') throw new ToolError(`Blocked by policy: ${d.reason}.`);
  };
  const act = async (action, input = {}) => {
    const r = await vmctl(settings, ['vm', 'do', needVm(), action, JSON.stringify(input)]);
    const out = `${r.stdout}${r.stderr}`.trim();
    if (r.code !== 0) throw new ToolError(`VM control ${action} failed: ${out.slice(0, 400) || `exit ${r.code}`}`);
    return out;
  };
  const backend = {
    name: 'qemu',
    vm: name,
    policy: (action, args) => policy.check(action, args),
    async screenshot() {
      const file = path.join(os.tmpdir(), `puter-qemu-${process.pid}-${Date.now()}.png`);
      try {
        const r = await vmctl(settings, ['vm', 'screenshot', needVm(), '-o', file]);
        if (r.code !== 0) throw new ToolError(`VM control screenshot failed: ${`${r.stdout}${r.stderr}`.trim().slice(0, 400) || `exit ${r.code}`}`);
        const png = await fs.readFile(file);
        const { width, height } = pngSize(png);
        return { png, width, height, screenWidth: width, screenHeight: height };
      } finally {
        await fs.rm(file, { force: true });
      }
    },
    async move(x, y) { await act('mouse_move', { coordinate: [Math.round(x), Math.round(y)] }); },
    async click(x, y, { button = 'left', double = false } = {}) {
      const name_ = double ? 'double_click' : button === 'right' ? 'right_click' : button === 'middle' ? 'middle_click' : 'left_click';
      await act(name_, { coordinate: [Math.round(x), Math.round(y)] });
    },
    async drag(x1, y1, x2, y2) { await act('left_click_drag', { start_coordinate: [Math.round(x1), Math.round(y1)], coordinate: [Math.round(x2), Math.round(y2)] }); },
    async type(text) {
      guard('type', { text });
      // The control command types every script itself, externally (QMP keys +
      // the guest's keyboard layout for Arabic). No in-guest agent fallback:
      // external-only control forbids any program inside the guest.
      await act('type', { text });
    },
    async key(combo) { guard('key', { keys: combo }); await act('key', { text: String(combo) }); },
    async scroll(x, y, dx, dy) {
      const dir = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? 'up' : 'down') : (dx < 0 ? 'left' : 'right');
      await act('scroll', { scroll_direction: dir, scroll_amount: Math.max(1, Math.abs(Math.abs(dy) >= Math.abs(dx) ? dy : dx)), coordinate: [Math.round(x), Math.round(y)] });
    },
    async guest(method, params = {}) {
      const r = await vmctl(settings, ['guest', needVm(), method, JSON.stringify(params)]);
      if (r.code !== 0) throw new ToolError(`Guest agent ${method} failed: ${`${r.stdout}${r.stderr}`.trim().slice(0, 400) || `exit ${r.code}`}`);
      try { return JSON.parse(r.stdout); } catch { return r.stdout.trim(); }
    },
  };
  return backend;
}
