import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../utils/errors.js';
import { resolvePath, requireApproval, display, recordChange } from './helpers.js';

// SaaS scaffold: create a WORKING Django project from a ready template.
// The template is files, not model-generated architecture: the tool copies
// templates/saas-django/, renames the project/app placeholders, generates a
// fresh SECRET_KEY, then proves the result with `manage.py check` + the
// template's smoke tests. A weak model never designs the project structure —
// it fills units into a structure that already works.

const TEMPLATE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'saas-django');

const PYTHON_NAME = /^[a-z][a-z0-9_]*$/;

/** A Django project/app name must be a lowercase Python identifier. */
export function validatePythonName(name, label) {
  if (typeof name !== 'string' || !PYTHON_NAME.test(name)) {
    throw new ToolError(`${label} must be a lowercase Python identifier (letters, digits, underscore, starting with a letter), got "${name}".`);
  }
}

/** "core" -> "CoreConfig", "my_app" -> "MyAppConfig". */
export function appConfigClassName(app) {
  return `${app.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')}Config`;
}

function replaceTokens(text, replacements) {
  let out = text;
  for (const [token, value] of Object.entries(replacements)) out = out.split(token).join(value);
  return out;
}

/**
 * Copy the scaffold template into targetDir, replacing __PROJECT__, __APP__,
 * __APP_CLASS__ and __SECRET_KEY__ in file contents AND in directory/file
 * names. Returns the list of created relative paths.
 */
export async function copyScaffoldTemplate(templateDir, targetDir, { project, app, secretKey }) {
  const replacements = {
    __PROJECT__: project,
    __APP_CLASS__: appConfigClassName(app),
    __APP__: app,
    __SECRET_KEY__: secretKey,
  };
  const created = [];
  async function walk(srcDir, destDir) {
    await fs.mkdir(destDir, { recursive: true });
    for (const entry of await fs.readdir(srcDir, { withFileTypes: true })) {
      const src = path.join(srcDir, entry.name);
      const destName = replaceTokens(entry.name, replacements);
      const dest = path.join(destDir, destName);
      if (entry.isDirectory()) await walk(src, dest);
      else {
        const text = await fs.readFile(src, 'utf8');
        await fs.writeFile(dest, replaceTokens(text, replacements), 'utf8');
        created.push(path.relative(targetDir, dest));
      }
    }
  }
  await walk(templateDir, targetDir);
  return created.sort();
}

function runExec(exe, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    execFile(exe, args, { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        spawnFailed: err?.code === 'ENOENT',
        timedOut: !!err?.killed,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

/** First Python that actually runs, or null. Prefers python3 on POSIX, python on Windows. */
export async function findPython() {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const exe of candidates) {
    const probe = await runExec(exe, ['--version'], process.cwd(), 15000);
    if (probe.ok) return exe;
  }
  return null;
}

/**
 * Run `manage.py check` then `manage.py test` in a scaffolded project.
 * Returns { check, tests } with { ran, ok, output } each. Never throws for a
 * missing interpreter or a failing check — the caller reports it plainly.
 */
export async function checkDjangoProject(dir, pythonExe, timeoutMs = 120000) {
  const tail = (s) => String(s ?? '').trim().slice(-2000);
  if (!pythonExe) return { check: { ran: false, ok: false, output: 'No Python interpreter found (tried python3, python). Install Python 3.10+ and Django, then run: python manage.py check' }, tests: { ran: false, ok: false, output: '' } };
  const check = await runExec(pythonExe, ['manage.py', 'check'], dir, timeoutMs);
  if (check.spawnFailed) {
    return { check: { ran: false, ok: false, output: `No Python interpreter found at "${pythonExe}". Install Python 3.10+ and Django, then run: python manage.py check` }, tests: { ran: false, ok: false, output: '' } };
  }
  const checkOut = tail(`${check.stdout}\n${check.stderr}`);
  if (!check.ok) return { check: { ran: true, ok: false, output: checkOut }, tests: { ran: false, ok: false, output: '' } };
  // `manage.py check` already imports Django, so reaching here means Django
  // is installed; a failure below is a real test failure, not a missing dep.
  const tests = await runExec(pythonExe, ['manage.py', 'test'], dir, timeoutMs);
  return {
    check: { ran: true, ok: true, output: checkOut },
    tests: { ran: true, ok: tests.ok, output: tail(`${tests.stdout}\n${tests.stderr}`) },
  };
}

const scaffoldTool = {
  name: 'saas_scaffold',
  description:
    'ONE-CALL SaaS start — USE THIS for any "build a SaaS / web app / Django project" request instead of designing the project structure by hand. It copies a ready, working Django template (project + app + login/logout auth + home page + protected dashboard + SQLite + smoke tests) into a new directory, renames the project/app placeholders, generates a fresh SECRET_KEY, then PROVES it with `python manage.py check` and the template smoke tests (home page 200, login page 200, dashboard redirects anonymous users, logged-in user reaches the dashboard). The model never designs architecture — it fills feature units into a structure that already works (see the saas-builder skill). If Python or Django is missing it says so plainly instead of pretending success. After the scaffold, build ONE feature unit at a time (model + views + template + test per unit) and verify after each unit.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Project name (lowercase Python identifier, e.g. "notesapp"). Becomes the Django project package and the directory name when path is omitted.' },
      app: { type: 'string', description: 'App name inside the project (default "core").' },
      path: { type: 'string', description: 'Output directory (workspace-relative). Defaults to the project name.' },
      run_checks: { type: 'boolean', description: 'Run `manage.py check` + smoke tests after scaffolding (default true).' },
    },
    required: ['name'],
  },
  // NOT terminal: the scaffold is step 1 of a bigger job (units follow). A
  // terminal tool would end the run on its summary and the units would never
  // be built — the bench caught exactly that.
  async execute(a, ctx) {
    const project = a.name;
    const app = a.app ?? 'core';
    validatePythonName(project, 'Project name');
    validatePythonName(app, 'App name');
    const target = await resolvePath(ctx, a.path ?? project, 'create a SaaS project at');
    const existing = await fs.readdir(target).catch(() => null);
    if (existing !== null && existing.length > 0) {
      throw new ToolError(`Refusing to scaffold into non-empty directory: ${display(ctx, target)} (contains ${existing.length} entr${existing.length === 1 ? 'y' : 'ies'}). Pick an empty path.`);
    }
    await requireApproval(ctx, 'createFile', `Create SaaS project "${project}" at: ${display(ctx, target)}`);
    await fs.access(TEMPLATE_DIR).catch(() => { throw new ToolError(`Scaffold template is missing: ${TEMPLATE_DIR}`); });
    const secretKey = crypto.randomBytes(48).toString('base64');
    const files = await copyScaffoldTemplate(TEMPLATE_DIR, target, { project, app, secretKey });
    recordChange(ctx, 'project created', target);
    const result = {
      project, app, path: display(ctx, target), files,
      check: { ran: false, ok: false, output: '' },
      tests: { ran: false, ok: false, output: '' },
    };
    if (a.run_checks !== false) {
      const python = await findPython();
      const verified = await checkDjangoProject(target, python);
      result.check = verified.check;
      result.tests = verified.tests;
      if (!verified.check.ran) {
        result.summary = `Scaffolded "${project}" (${files.length} files) at ${display(ctx, target)}, but could not verify it: ${verified.check.output} Run the checks by hand after installing Python + Django.`;
        return result;
      }
      if (!verified.check.ok) {
        result.summary = `Scaffolded "${project}" but \`manage.py check\` FAILED — fix this before building units: ${verified.check.output}`;
        return result;
      }
      if (!verified.tests.ran) {
        result.summary = `Scaffolded "${project}" (${files.length} files); \`manage.py check\` passed, but the smoke tests could not run: ${verified.tests.output}`;
        return result;
      }
      if (!verified.tests.ok) {
        result.summary = `Scaffolded "${project}" but the smoke tests FAILED — fix this before building units: ${verified.tests.output}`;
        return result;
      }
      result.summary = `Scaffolded working SaaS "${project}" (${files.length} files) at ${display(ctx, target)}: \`manage.py check\` passed and all smoke tests passed. Next: build ONE feature unit at a time (model + views + template + test), verifying after each unit. Run it with: python manage.py migrate && python manage.py runserver`;
      return result;
    }
    result.summary = `Scaffolded "${project}" (${files.length} files) at ${display(ctx, target)} (checks skipped — run \`python manage.py check\` and \`python manage.py test\` before building units).`;
    return result;
  },
};

export const saasTools = [scaffoldTool];
