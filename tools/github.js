// GitHub integration (v4): issues, pull requests and repo info through the
// GitHub REST API — the agent can read a repo/PR, open an issue, and comment,
// from inside a run, without leaving the workspace.
//
// Auth is the user's own configured connection: GITHUB_TOKEN or GH_TOKEN from
// the environment (the same convention as every other provider key). No token
// is ever stored in code, written to a file, or included in a result; when no
// token is set the tools fail with a plain message telling the user to set one.
// Writes (create issue/comment, create/update PR) are approval-gated through
// the normal permission flow (action 'githubWrite') and can be answered Always
// like any other action. There is deliberately NO merge tool: nothing merges a
// pull request automatically — merging is always the user's explicit act.
import { execFile } from 'node:child_process';
import { ToolError } from '../utils/errors.js';
import { requireApproval } from './helpers.js';

const API = 'https://api.github.com';
const USER_AGENT = 'puter-agent';

/** The configured token (GITHUB_TOKEN wins over GH_TOKEN), or null. Value never logged. */
export function githubToken(env = process.env) {
  const t = env.GITHUB_TOKEN || env.GH_TOKEN;
  return typeof t === 'string' && t.trim() ? t.trim() : null;
}

/** Owner/repo segments must be plain GitHub names — no slashes, no '..', no URL. */
export function validateRepo(owner, repo) {
  const ok = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(s) && !s.includes('..');
  if (!ok(owner) || !ok(repo)) throw new ToolError(`Invalid repository "${owner}/${repo}": use a plain owner and repo name, not a URL.`);
}

export function validateNumber(n, what = 'number') {
  if (!Number.isInteger(n) || n <= 0) throw new ToolError(`Invalid ${what} "${n}": use a positive integer.`);
}

/**
 * One GitHub API call. fetchImpl is injectable (tests stub global fetch; the
 * production path uses the global fetch). Error bodies surface GitHub's own
 * message (e.g. "Not Found", "Bad credentials") instead of a bare status.
 */
export async function githubApi(path, { token, method = 'GET', body = null, fetchImpl = globalThis.fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': USER_AGENT,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    throw new ToolError(`GitHub ${method} ${path} failed: ${err.message} (is the network reachable?)`);
  }
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const msg = data?.message ?? `HTTP ${res.status}`;
    throw new ToolError(`GitHub ${method} ${path} failed (${res.status}): ${msg}`);
  }
  return data;
}

function requireToken() {
  const token = githubToken();
  if (!token) {
    throw new ToolError('No GitHub token is configured. Set GITHUB_TOKEN (or GH_TOKEN) in .env — the token itself is never stored in code. Create one at https://github.com/settings/tokens (it needs repo scope for private repos, public_repo for public ones).');
  }
  return token;
}

function gitOut(workspace, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', workspace, ...args], { timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(String(stdout).trim());
    });
  });
}

/** Parse a git remote URL into {owner, repo} when it points at github.com, else null. */
export function parseGithubRemote(url) {
  if (typeof url !== 'string') return null;
  const m = url.match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

/** Local git state of the workspace (best effort — nulls when it is not a git repo). */
export async function localGitState(workspace) {
  if (!workspace) return { remote: null, branch: null, github: null };
  const remote = await gitOut(workspace, ['remote', 'get-url', 'origin']);
  const branch = await gitOut(workspace, ['branch', '--show-current']);
  return { remote: remote || null, branch: branch || null, github: parseGithubRemote(remote) };
}

const repoInfoTool = {
  name: 'github_repo_info',
  description: 'Read a GitHub repository (description, default branch, open issue count, URL) and link it to this run: also reports the workspace\'s local git remote and branch when it is a git checkout. Read-only. Needs GITHUB_TOKEN (or GH_TOKEN) in .env.',
  parameters: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' } }, required: ['owner', 'repo'] },
  readOnly: true,
  async execute({ owner, repo }, ctx) {
    validateRepo(owner, repo);
    const token = requireToken();
    const d = await githubApi(`/repos/${owner}/${repo}`, { token });
    const local = await localGitState(ctx?.guard?.root);
    return {
      repository: d.full_name, description: d.description ?? null, private: d.private,
      defaultBranch: d.default_branch, openIssues: d.open_issues_count, url: d.html_url,
      local,
    };
  },
};

const issueCreateTool = {
  name: 'github_issue_create',
  description: 'Open a GitHub issue in owner/repo with a title, optional body and labels. Asks the user first (approval-gated). Needs GITHUB_TOKEN (or GH_TOKEN) in .env.',
  parameters: {
    type: 'object',
    properties: {
      owner: { type: 'string' }, repo: { type: 'string' },
      title: { type: 'string' }, body: { type: 'string' },
      labels: { type: 'array', items: { type: 'string' } },
    },
    required: ['owner', 'repo', 'title'],
  },
  async execute({ owner, repo, title, body, labels }, ctx) {
    validateRepo(owner, repo);
    if (typeof title !== 'string' || !title.trim()) throw new ToolError('An issue needs a non-empty title.');
    if (labels !== undefined && (!Array.isArray(labels) || labels.some((l) => typeof l !== 'string'))) {
      throw new ToolError('labels must be an array of strings.');
    }
    await requireApproval(ctx, 'githubWrite', `Open a GitHub issue in ${owner}/${repo}: "${title.trim()}"`);
    const token = requireToken();
    const d = await githubApi(`/repos/${owner}/${repo}/issues`, {
      token, method: 'POST',
      body: { title: title.trim(), ...(body ? { body } : {}), ...(labels?.length ? { labels } : {}) },
    });
    return { number: d.number, url: d.html_url, title: d.title, state: d.state };
  },
};

const issueCommentTool = {
  name: 'github_issue_comment',
  description: 'Comment on a GitHub issue (or pull request — GitHub treats PRs as issues for comments) by number. Asks the user first (approval-gated). Needs GITHUB_TOKEN (or GH_TOKEN) in .env.',
  parameters: {
    type: 'object',
    properties: {
      owner: { type: 'string' }, repo: { type: 'string' },
      number: { type: 'integer' }, body: { type: 'string' },
    },
    required: ['owner', 'repo', 'number', 'body'],
  },
  async execute({ owner, repo, number, body }, ctx) {
    validateRepo(owner, repo);
    validateNumber(number, 'issue number');
    if (typeof body !== 'string' || !body.trim()) throw new ToolError('A comment needs a non-empty body.');
    await requireApproval(ctx, 'githubWrite', `Comment on ${owner}/${repo}#${number}`);
    const token = requireToken();
    const d = await githubApi(`/repos/${owner}/${repo}/issues/${number}/comments`, { token, method: 'POST', body: { body } });
    return { id: d.id, url: d.html_url };
  },
};

const prReadTool = {
  name: 'github_pr_read',
  description: 'Read a GitHub pull request: title, state, merged/draft, head/base branches and sha, changed files (names, up to 30) and stats. Read-only. Needs GITHUB_TOKEN (or GH_TOKEN) in .env.',
  parameters: {
    type: 'object',
    properties: { owner: { type: 'string' }, repo: { type: 'string' }, number: { type: 'integer' } },
    required: ['owner', 'repo', 'number'],
  },
  readOnly: true,
  async execute({ owner, repo, number }) {
    validateRepo(owner, repo);
    validateNumber(number, 'pull request number');
    const token = requireToken();
    const d = await githubApi(`/repos/${owner}/${repo}/pulls/${number}`, { token });
    const files = await githubApi(`/repos/${owner}/${repo}/pulls/${number}/files?per_page=30`, { token });
    return {
      number: d.number, title: d.title, state: d.state, merged: d.merged, draft: d.draft,
      head: { ref: d.head?.ref, sha: d.head?.sha }, base: { ref: d.base?.ref, sha: d.base?.sha },
      additions: d.additions, deletions: d.deletions, changedFiles: d.changed_files,
      url: d.html_url, body: typeof d.body === 'string' ? d.body.slice(0, 2000) : null,
      files: (Array.isArray(files) ? files : []).map((f) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
    };
  },
};

/** v4-2 GitHub integration tools (read + write issues/PRs). */
export const githubTools = [repoInfoTool, issueCreateTool, issueCommentTool, prReadTool];

// ---------- v4-3 Pull Request Automation ----------
// No merge tool exists in this module on purpose: creating, reading and
// updating a PR are automated; merging one is always the user's explicit act.

/**
 * Describe a local branch range for a PR body: merge-base, commit subjects,
 * diff --stat. Returns null when the workspace is not a git checkout or the
 * branches share no history — the caller then requires an explicit body.
 */
export async function describeRange(workspace, base, head) {
  if (!workspace) return null;
  const baseSha = await gitOut(workspace, ['merge-base', base, head]);
  if (!baseSha) return null;
  const log = (await gitOut(workspace, ['log', '--format=%h %s', `${baseSha}..${head}`])) ?? '';
  const stat = (await gitOut(workspace, ['diff', '--stat', `${baseSha}...${head}`])) ?? '';
  const commits = log.split('\n').filter(Boolean).map((line) => {
    const [hash, ...rest] = line.split(' ');
    return { hash, subject: rest.join(' ') };
  });
  return { baseSha, commits, stat };
}

/** The PR body generated from the actual local changes (never invented). */
export function buildPrBody({ head, base, commits, stat }) {
  const lines = [
    '## Summary',
    `Proposed by puter-agent from local branch \`${head}\` into \`${base}\`.`,
    '',
    `## Commits (${commits.length})`,
  ];
  for (const c of commits.slice(0, 20)) lines.push(`- ${c.hash} ${c.subject}`);
  if (commits.length > 20) lines.push(`- …and ${commits.length - 20} more`);
  lines.push('', '## Changed files', '```', stat.slice(0, 2000) || '(no file changes)', '```');
  return lines.join('\n');
}

const prCreateTool = {
  name: 'github_pr_create',
  description: 'Open a GitHub pull request from a local branch into a base branch (default: the repo default branch). Title and body default to the actual local changes (first commit subject; commit list + diff --stat) — pass explicit title/body to override. Asks the user first (approval-gated). Needs GITHUB_TOKEN (or GH_TOKEN) in .env. Never merges.',
  parameters: {
    type: 'object',
    properties: {
      owner: { type: 'string' }, repo: { type: 'string' },
      head: { type: 'string' }, base: { type: 'string' },
      title: { type: 'string' }, body: { type: 'string' },
    },
    required: ['owner', 'repo', 'head'],
  },
  async execute({ owner, repo, head, base, title, body }, ctx) {
    validateRepo(owner, repo);
    if (typeof head !== 'string' || !head.trim()) throw new ToolError('head branch is required.');
    if (base !== undefined && (typeof base !== 'string' || !base.trim())) throw new ToolError('base must be a branch name.');
    await requireApproval(ctx, 'githubWrite', `Open a pull request in ${owner}/${repo}: ${head.trim()} -> ${base?.trim() ?? 'default branch'}`);
    const token = requireToken();
    const repoInfo = await githubApi(`/repos/${owner}/${repo}`, { token });
    const baseRef = (base ?? repoInfo.default_branch ?? 'main').trim();
    let finalTitle = title?.trim() || null;
    let finalBody = body ?? null;
    if (!finalTitle || !finalBody) {
      const range = await describeRange(ctx?.guard?.root, baseRef, head.trim());
      if (!range) throw new ToolError(`Cannot describe ${head.trim()} against ${baseRef} locally (not a git checkout, or the branches share no history). Pass an explicit title and body.`);
      if (!range.commits.length) throw new ToolError(`Nothing to propose: ${head.trim()} has no commits ahead of ${baseRef}.`);
      finalTitle = finalTitle || range.commits[0].subject;
      finalBody = finalBody ?? buildPrBody({ head: head.trim(), base: baseRef, commits: range.commits, stat: range.stat });
    }
    const d = await githubApi(`/repos/${owner}/${repo}/pulls`, {
      token, method: 'POST',
      body: { title: finalTitle, body: finalBody, head: head.trim(), base: baseRef },
    });
    return { number: d.number, url: d.html_url, title: d.title, state: d.state, head: d.head?.ref, base: d.base?.ref };
  },
};

const prStatusTool = {
  name: 'github_pr_status',
  description: 'Check a GitHub pull request: state, merged, mergeable, draft, head sha, and the check-runs summary (passed/failed/pending). Read-only. Needs GITHUB_TOKEN (or GH_TOKEN) in .env.',
  parameters: {
    type: 'object',
    properties: { owner: { type: 'string' }, repo: { type: 'string' }, number: { type: 'integer' } },
    required: ['owner', 'repo', 'number'],
  },
  readOnly: true,
  async execute({ owner, repo, number }) {
    validateRepo(owner, repo);
    validateNumber(number, 'pull request number');
    const token = requireToken();
    const d = await githubApi(`/repos/${owner}/${repo}/pulls/${number}`, { token });
    let checks = null;
    try {
      const runs = await githubApi(`/repos/${owner}/${repo}/commits/${d.head.sha}/check-runs?per_page=100`, { token });
      const list = Array.isArray(runs.check_runs) ? runs.check_runs : [];
      const failed = list.filter((r) => ['failure', 'cancelled', 'timed_out', 'action_required'].includes(r.conclusion));
      const passed = list.filter((r) => r.conclusion === 'success');
      const pending = list.filter((r) => r.status !== 'completed');
      checks = {
        total: list.length, passed: passed.length, failed: failed.length, pending: pending.length,
        runs: list.slice(0, 10).map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion ?? null })),
      };
    } catch {
      checks = null; // checks API unavailable — the PR status itself still answers
    }
    return {
      number: d.number, title: d.title, state: d.state, merged: d.merged,
      mergeable: d.mergeable ?? null, draft: d.draft, headSha: d.head?.sha,
      url: d.html_url, checks,
    };
  },
};

const prUpdateTool = {
  name: 'github_pr_update',
  description: 'Update a GitHub pull request title and/or body. With regenerateBody:true the body is rebuilt from the actual local changes of the PR head against its base (this replaces any hand-written body — say so when using it). Use after new pushes to refresh the description. Asks the user first (approval-gated). Needs GITHUB_TOKEN (or GH_TOKEN) in .env. Never merges.',
  parameters: {
    type: 'object',
    properties: {
      owner: { type: 'string' }, repo: { type: 'string' }, number: { type: 'integer' },
      title: { type: 'string' }, body: { type: 'string' }, regenerateBody: { type: 'boolean' },
    },
    required: ['owner', 'repo', 'number'],
  },
  async execute({ owner, repo, number, title, body, regenerateBody }, ctx) {
    validateRepo(owner, repo);
    validateNumber(number, 'pull request number');
    if (!title?.trim() && body === undefined && !regenerateBody) {
      throw new ToolError('Nothing to update: pass a new title, a new body, or regenerateBody: true.');
    }
    await requireApproval(ctx, 'githubWrite', `Update pull request ${owner}/${repo}#${number}`);
    const token = requireToken();
    const patch = {};
    if (title?.trim()) patch.title = title.trim();
    if (body !== undefined) patch.body = body;
    if (regenerateBody) {
      const pr = await githubApi(`/repos/${owner}/${repo}/pulls/${number}`, { token });
      const range = await describeRange(ctx?.guard?.root, pr.base.ref, pr.head.ref);
      if (!range) throw new ToolError(`Cannot describe ${pr.head.ref} against ${pr.base.ref} locally (not a git checkout, or the branches share no history). Pass an explicit body instead.`);
      if (!range.commits.length) throw new ToolError(`Nothing to describe: ${pr.head.ref} has no commits ahead of ${pr.base.ref}.`);
      patch.body = buildPrBody({ head: pr.head.ref, base: pr.base.ref, commits: range.commits, stat: range.stat });
    }
    const d = await githubApi(`/repos/${owner}/${repo}/pulls/${number}`, { token, method: 'PATCH', body: patch });
    return { number: d.number, url: d.html_url, title: d.title, state: d.state };
  },
};

/** v4-3 Pull Request Automation tools (create/status/update — never merge). */
export const githubPrTools = [prCreateTool, prStatusTool, prUpdateTool];
