// Batch file reading: one call instead of N read_file calls.
//
// The catalog had no multi-file read: exploring a project, answering "what
// do these files say", or checking several config files cost one tool call
// (and one model turn of latency) per file — the most common multi-step
// waste for weak models. `search_files` finds files but returns only
// matches; `project_overview` lists structure, not content.
//
// read_many composes the existing read_file tool through ctx.registry (the
// same pattern as tools/docx-macro.js and tools/workflow.js), so guard,
// secret approvals, caching and big-file chunking are all inherited —
// nothing is reimplemented here. Each file is capped at max_chars so one
// huge file cannot blow the result budget; a file that fails (missing,
// binary, denied) is reported per-file and does not fail the whole call.
import { ToolError } from '../utils/errors.js';

const MAX_FILES = 10;

const readManyTool = {
  name: 'read_many',
  readOnly: true,
  cache: 'workspace',
  description:
    'Read several text files in ONE call (max 10). For comparing files, reading the files a task names, or gathering context before editing. One file failing does not fail the others — each result says ok or its error.',
  parameters: {
    type: 'object',
    properties: {
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Workspace-relative file paths (1-10).',
      },
      max_chars: { type: 'integer', description: 'Max characters kept per file (default 8000, max 40000).' },
    },
    required: ['paths'],
  },
  async execute({ paths, max_chars = 8000 }, ctx) {
    if (!ctx?.registry) throw new ToolError('read_many needs the tool registry.');
    if (!Array.isArray(paths) || !paths.length) throw new ToolError('paths must be a non-empty array.');
    if (paths.length > MAX_FILES) {
      throw new ToolError(`At most ${MAX_FILES} files per call (got ${paths.length}). Split into two calls.`);
    }
    const cap = Math.min(Math.max(100, max_chars ?? 8000), 40000);
    const files = [];
    let okCount = 0;
    for (const p of paths) {
      if (typeof p !== 'string' || !p.trim()) {
        files.push({ path: String(p ?? ''), ok: false, error: 'path must be a non-empty string.' });
        continue;
      }
      // Sequential on purpose: secret-file approval prompts must be asked
      // one at a time, and read_file results stay in call order.
      const r = await ctx.registry.execute('read_file', { path: p }, ctx);
      if (!r.ok) {
        files.push({ path: p, ok: false, error: r.error });
        continue;
      }
      const result = r.result ?? {};
      const content = typeof result.content === 'string' ? result.content : '';
      const truncated = content.length > cap;
      okCount++;
      files.push({
        path: result.path ?? p,
        ok: true,
        total_lines: result.total_lines,
        chunked: result.chunked ?? false,
        truncated: Boolean(result.truncated) || truncated,
        content: truncated ? content.slice(0, cap) : content,
        ...(truncated && { note: `Content capped at ${cap} chars; use read_file with start_line/end_line for the rest.` }),
      });
    }
    return {
      files,
      ok_count: okCount,
      total: paths.length,
      summary: `${okCount}/${paths.length} file(s) read`,
    };
  },
};

export const readManyTools = [readManyTool];
