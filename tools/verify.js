import { ToolError } from '../utils/errors.js';
import { verifyFiles, checkTests } from '../core/verify-engine.js';
import { display, requireApproval, resolvePath } from './helpers.js';

const verifyTool = {
  name: 'verify_deliverables',
  description:
    'Independently verify deliverables before telling the user they are done: every listed file must exist, be non-empty and structurally valid (JavaScript parses, JSON parses, PDF/DOCX headers are real), and contain the expected text when given. Optionally also runs the project test suite (slow — ask first, it takes a while). Use it before finishing a task that produces files. Never claim success the checks do not support: report a failed check as a failure, not as done.',
  parameters: {
    type: 'object',
    properties: {
      files: {
        type: 'array',
        description: 'Deliverables to check: [{ path, contains? }] — contains is text that must be in the file.',
        items: {
          type: 'object',
          properties: { path: { type: 'string' }, contains: { type: 'string' } },
          required: ['path'],
        },
      },
      run_tests: { type: 'boolean', description: 'Also run the project test suite (npm test). Default false.' },
    },
    required: ['files'],
  },
  async execute({ files, run_tests = false }, ctx) {
    if (!Array.isArray(files) || !files.length) throw new ToolError('files must be a non-empty list of {path, contains?}.');
    for (const f of files) {
      if (typeof f?.path !== 'string' || !f.path.trim()) throw new ToolError('Every file needs a path.');
      await resolvePath(ctx, f.path, 'verify a file at');
    }
    if (run_tests) await requireApproval(ctx, 'runCommand', `Run the project test suite (npm test) to verify the deliverables in ${display(ctx, ctx.guard.root)}`);
    const verdict = await verifyFiles(ctx.guard.root, files);
    if (run_tests) {
      const t = await checkTests(ctx.guard.root);
      verdict.checks.push(t);
      if (!t.ok) verdict.failed += 1;
      verdict.total = verdict.checks.length;
      verdict.passed = verdict.failed === 0;
    }
    return {
      ...verdict,
      summary: verdict.passed
        ? `verified ${verdict.total} deliverable(s)`
        : `${verdict.failed}/${verdict.total} check(s) failed — do not report success`,
    };
  },
};

export const verifyTools = [verifyTool];
