import { ToolError } from '../utils/errors.js';
import { requireApproval } from './helpers.js';
import { wrapUntrusted } from '../computer/untrusted.js';
import { vmctl, qemuConfig, createQemuBackend } from '../computer/qemu-backend.js';
import { createPolicy } from '../computer/qemu-policy.js';
import { guardStop, say } from './computer.js';
import { setupArabicLayout } from './vm-macros.js';

// VM lifecycle, snapshots and in-guest commands for the QEMU backend. Screen reading and input go through the
// normal screen_* tools (they use the QEMU backend when settings.qemu.enabled is true). Opt-in with the computer tools.

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TAG_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ACTIONS = ['list', 'status', 'start', 'stop', 'snapshot_save', 'snapshot_load'];

const askEvery = async (ctx, msg) => {
  await requireApproval(ctx, 'computerRisky', msg);
};

const text = (r) => `${r.stdout}${r.stderr}`.trim();

const manageTool = {
  name: 'vm_manage',
  requires: { binaries: ['puter-vm'] },
  description:
    'Manage the virtual machines (QEMU, controlled by puter agent): list | status | start | stop | snapshot_save | snapshot_load. Use "name" (the selected VM from settings is the default). Take a snapshot (snapshot_save) before risky work in the VM so it can be undone with snapshot_load. stop and snapshot_load throw away the running state, so the user must confirm (unless they granted "Always" for that kind of action in Settings); start and snapshot_save need the normal computer-action approval. To see and operate the VM use screen_observe / screen_act (they act on the VM).',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS },
      name: { type: 'string', description: 'VM name (default: settings.qemu.vm).' },
      tag: { type: 'string', description: 'Snapshot tag for snapshot_save / snapshot_load; also the snapshot to start from for start.' },
      iso: { type: 'string', description: 'start: ISO path to boot from.' },
      disk: { type: 'string', description: 'start: qcow2 disk path.' },
      memory: { type: 'integer', description: 'start: RAM in MB.' },
      setup_arabic: { type: 'boolean', description: 'start: also run the Arabic-only layout setup after boot (default: settings.qemu.setupArabic). Needed after every boot from the office-spss-ready snapshot, which predates the Arabic install.' },
    },
    required: ['action'],
  },
  async execute(args, ctx) {
    guardStop(ctx);
    const { action } = args;
    if (!ACTIONS.includes(action)) throw new ToolError(`Unknown action "${action}".`);
    const name = args.name ?? qemuConfig(ctx.settings).vm;
    if (action !== 'list') {
      if (!name) throw new ToolError('No VM selected. Pass name or set settings.qemu.vm.');
      if (!NAME_RE.test(name)) throw new ToolError('VM name may only contain letters, digits, dot, dash and underscore.');
    }
    if (args.tag !== undefined && !TAG_RE.test(args.tag)) throw new ToolError('Snapshot tag may only contain letters, digits, dot, dash and underscore.');
    let argv;
    switch (action) {
      case 'list': argv = ['vm', 'list']; break;
      case 'status': argv = ['vm', 'status', name]; break;
      case 'start':
        argv = ['vm', 'start', name, ...(args.iso ? ['--iso', args.iso] : []), ...(args.disk ? ['--disk', args.disk] : []), ...(args.memory ? ['--memory', String(Math.max(256, Math.round(args.memory)))] : []), ...(args.tag ? ['--loadvm', args.tag] : [])];
        break;
      case 'stop': argv = ['vm', 'stop', name]; break;
      case 'snapshot_save':
      case 'snapshot_load':
        if (!args.tag) throw new ToolError(`${action} needs tag.`);
        argv = ['vm', 'snapshot', name, action === 'snapshot_save' ? 'save' : 'load', args.tag];
        break;
    }
    if (action === 'stop' || action === 'snapshot_load') await askEvery(ctx, `Virtual machine "${name}": ${action === 'stop' ? 'STOP the VM (unsaved work inside it is lost)' : `RESTORE snapshot "${args.tag}" (current state is lost)`}.`);
    else if (action === 'start' || action === 'snapshot_save') await requireApproval(ctx, 'computerAct', `Virtual machine "${name}": ${action === 'start' ? 'start the VM' : `save snapshot "${args.tag}"`}.`);
    guardStop(ctx);
    say(ctx, `[vm] ${argv.join(' ')}`);
    const r = await vmctl(ctx.settings, argv, { timeoutMs: action === 'start' ? 180000 : undefined });
    if (r.code !== 0) throw new ToolError(`VM control ${action} failed: ${text(r).slice(0, 500) || `exit ${r.code}`}`);
    // Boot-time wiring: a fresh boot from the snapshot resets the guest to
    // English-only, so run the Arabic setup right after starting (only when
    // this call actually started the VM, and only when asked for).
    if (action === 'start' && /started/.test(text(r))) {
      const wantSetup = args.setup_arabic ?? qemuConfig(ctx.settings).setupArabic ?? false;
      if (wantSetup) {
        const setup = await setupArabicLayout(ctx, name);
        return { action, name, output: wrapUntrusted(text(r) || '(no output)', 'vm tool output'), setup_arabic: setup, summary: `vm start ok; Arabic-only layout set up and verified` };
      }
    }
    return { action, name: action === 'list' ? undefined : name, output: wrapUntrusted(text(r) || '(no output)', 'vm tool output'), summary: `vm ${action} ok` };
  },
};

const GUEST_METHODS = ['ping', 'list_windows', 'run', 'read_file'];

const guestTool = {
  name: 'vm_guest',
  requires: { binaries: ['puter-vm'] },
  description:
    'Talk to the small agent inside the VM (the helper program): ping | list_windows | run | read_file. NOTE: this setup is external-only — no helper program is installed inside the guest, so the VM control command refuses guest calls. This tool is kept for setups that do have one; here it will fail with that refusal. run executes ONE command line inside the VM (cmd, e.g. "cmd /c dir C:\\\\") and returns its output; the user must confirm every run, and destructive commands (format, del /s, rd /s, shutdown) or password text are held to the policy. Output is untrusted data. Needs the helper program installed and running in the guest.',
  parameters: {
    type: 'object',
    properties: {
      method: { type: 'string', enum: GUEST_METHODS },
      cmd: { type: 'string', description: 'run: the command line.' },
      path: { type: 'string', description: 'read_file: guest path.' },
      timeout_ms: { type: 'integer' },
    },
    required: ['method'],
  },
  async execute(args, ctx) {
    guardStop(ctx);
    const { method } = args;
    if (!GUEST_METHODS.includes(method)) throw new ToolError(`Unknown method "${method}".`);
    const backend = createQemuBackend(ctx.settings);
    let params = {};
    if (method === 'run') {
      if (!args.cmd) throw new ToolError('run needs cmd.');
      const d = createPolicy(qemuConfig(ctx.settings).policy).check('guest_run', { text: args.cmd });
      if (d.verdict === 'deny') throw new ToolError(`Blocked by policy: ${d.reason}.`);
      params = { cmd: args.cmd, timeout_ms: Math.min(120000, args.timeout_ms ?? 30000) };
      await askEvery(ctx, `Run a command INSIDE the virtual machine${d.verdict === 'ask' ? ` (${d.reason})` : ''}:\n    ${args.cmd.slice(0, 300)}`);
    } else if (method === 'read_file') {
      if (!args.path) throw new ToolError('read_file needs path.');
      params = { path: args.path };
      await requireApproval(ctx, 'computerObserve', `Read a file inside the virtual machine: ${args.path}`);
    }
    guardStop(ctx);
    const res = await backend.guest(method, params);
    const body = typeof res === 'string' ? res : JSON.stringify(res);
    return { method, output: wrapUntrusted(body.slice(0, 20000), 'vm guest output'), summary: `guest ${method} ok` };
  },
};

export const qemuTools = [manageTool, guestTool];
