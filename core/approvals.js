import fs from 'node:fs';
import path from 'node:path';

// Approval Manager: the policy table + the pending queue + durable always/never decisions.
//
// What existed before: approvals were asked one at a time (TUI `confirm` / web
// `POST /api/approve`), "always"/"never" lived only for the session (`Permissions.granted`
// / `denied`), and there was no list of what is waiting or what always asks.
// What this adds:
//   - POLICY_TABLE: which actions/tools always ask (even in full access) and which ask by
//     default unless the access profile allows them.
//   - Pending approvals: every live prompt is listed (id, action, description, at) via
//     `Permissions.listPending()`.
//   - Durable decisions: "always"/"never" answers are saved to
//     `<workspace>/.puter-agent/approvals.json` (action names only — never secrets, never
//     descriptions or file contents) and re-applied at startup.
//   - Pattern rules: an "always"/"never" answer also saves a RULE to
//     `<workspace>/.puter-agent/permissions.json` (action + a narrow pattern derived from
//     the prompt — a command prefix, a directory, a risk phrase — never a secret or a
//     full file content). Rules are loaded at startup and consulted by
//     `Permissions.confirm()` before any question is asked, so "always" really sticks
//     across restarts — for the same kind of action, not for everything with that name.

/**
 * level 'always': asks by default in every access profile, even in full access
 *   (a user-granted "always" rule still overrides it — the level only means the
 *   profile never auto-allows it).
 * level 'default': asks unless the access profile / settings allow it
 *   (--access full turns runCommand/openPath off; destructive actions never turn off).
 */
export const POLICY_TABLE = [
  { action: 'deleteFile', tools: ['delete_file'], level: 'always', reason: 'Deleting a file cannot be undone.' },
  { action: 'moveFile', tools: ['move_file'], level: 'always', reason: 'Moving a file (especially outside the workspace) can lose it.' },
  { action: 'outside', tools: [], level: 'always', reason: 'Any path outside the workspace.' },
  { action: 'readSecret', tools: ['read_file'], level: 'always', reason: 'Reading a file that may contain secrets.' },
  { action: 'computerRisky', tools: ['screen_act', 'screen_invoke', 'window_manage'], level: 'always', reason: 'Destructive computer actions (typing, Enter/Delete, send/pay/delete buttons, closing windows).' },
  { action: 'browserRisky', tools: ['browser_act'], level: 'always', reason: 'Destructive browser actions.' },
  { action: 'mcpRisky', tools: [], level: 'always', reason: 'Risky actions from an MCP server.' },
  { action: 'workflowRun', tools: ['workflow_run'], level: 'always', reason: 'Replaying a saved workflow always shows its steps and asks first.' },
  { action: 'runCommand', tools: ['run_command', 'run_node', 'run_python'], level: 'default', reason: 'Running a command or a script.' },
  { action: 'openPath', tools: ['open_path'], level: 'default', reason: 'Opening a file/URL in another application.' },
  { action: 'overwriteFile', tools: ['write_file', 'edit_file'], level: 'default', reason: 'Overwriting an existing file.' },
  { action: 'createFile', tools: ['write_file'], level: 'default', reason: 'Creating a file.' },
  { action: 'editFile', tools: ['edit_file', 'multi_edit'], level: 'default', reason: 'Editing a file.' },
  { action: 'createDirectory', tools: ['create_directory'], level: 'default', reason: 'Creating a folder.' },
  { action: 'webDownload', tools: ['web_download'], level: 'default', reason: 'Downloading a file from the web.' },
  { action: 'logoInsert', tools: ['docx_logo'], level: 'default', reason: 'Inserting a downloaded picture into a document.' },
  { action: 'computerObserve', tools: ['screen_observe', 'screen_find', 'screen_capture'], level: 'default', reason: 'Reading the screen.' },
  { action: 'computerAct', tools: ['screen_act', 'screen_invoke'], level: 'default', reason: 'Ordinary computer actions.' },
  { action: 'browserObserve', tools: ['browser_snapshot', 'browser_extract'], level: 'default', reason: 'Reading a web page.' },
  { action: 'browserNavigate', tools: ['browser_navigate'], level: 'default', reason: 'Opening a web page.' },
  { action: 'browserAct', tools: ['browser_act'], level: 'default', reason: 'Ordinary browser actions.' },
  { action: 'mcpObserve', tools: [], level: 'default', reason: 'Reading through an MCP server.' },
  { action: 'mcpAct', tools: [], level: 'default', reason: 'Acting through an MCP server.' },
];

export const APPROVALS_FILE = '.puter-agent/approvals.json';
export const PERMISSIONS_FILE = '.puter-agent/permissions.json';

const ACTION_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const PATTERN_RE = /^[A-Za-z0-9._\-/\\: "'()]{1,120}$/;

/**
 * Derive the narrow pattern for a durable rule from the approval prompt's
 * description. The pattern is what makes "always" scoped instead of blanket:
 *   - runCommand: the command's first word (`python`, `npm`, `node`, …).
 *   - file writes/edits: the workspace-relative directory (`work`, `docs/x`).
 *   - deleteFile/moveFile/readSecret: the exact path (narrow on purpose).
 *   - computerRisky/browserRisky/mcpRisky: the risk phrase in parens
 *     (`typing`, `clicks "Save", which looks like …`) — so "always" for typing
 *     never auto-allows clicking a delete button.
 *   - workflowRun: the workflow name; logoInsert: the institution name.
 *   - anything else (or an unparseable description): null = the whole action.
 * Never returns a secret: patterns are command words, directories, paths and
 * risk phrases only — never file contents or credential values.
 */
export function derivePattern(action, description) {
  const desc = String(description ?? '');
  const firstToken = (s) => {
    const t = String(s ?? '').trim().split(/\s+/)[0] ?? '';
    if (!t) return null;
    // A path as the command word: keep its basename (`/usr/bin/python3` -> `python3`).
    const base = t.includes('/') ? t.split('/').filter(Boolean).pop() : t;
    return base && PATTERN_RE.test(base) ? base.slice(0, 80) : null;
  };
  const dirOf = (p) => {
    const clean = String(p ?? '').replace(/\\+/g, '/').replace(/^\/+/, '');
    const i = clean.lastIndexOf('/');
    return i > 0 ? clean.slice(0, i) : null;
  };
  // First path-like token after a label (`Create file: work/a.txt`, `DELETE file: x`).
  const pathAfter = (labelRe) => {
    const m = desc.match(labelRe);
    if (!m) return null;
    const tok = m[1].trim().replace(/[),.]+$/, '');
    return tok && !/\s/.test(tok) ? tok : null;
  };
  switch (action) {
    case 'runCommand': {
      // Raw form: `Run command in <dir>:\n    <command>` — the command is the last line.
      const lines = desc.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length > 1) return firstToken(lines[lines.length - 1]);
      // Joined form (the audit hook joins the first two lines with a space before
      // the decision is recorded): `Run command in <dir>:     <command>`.
      const joined = desc.match(/Run command in .*:\s{2,}(\S+)/);
      if (joined) return firstToken(joined[1]);
      // `Run Node.js script: node <path> …` / `Run Python script: python <path> …`
      const m = desc.match(/Run (?:Node\.js|Python) script:\s*(\S+)/);
      if (m) return firstToken(m[1]);
      return null;
    }
    case 'createFile':
    case 'editFile':
    case 'overwriteFile':
    case 'createDirectory': {
      const p = pathAfter(/:\s*([^\s\n]+)/);
      return p ? dirOf(p) : null;
    }
    case 'deleteFile':
    case 'moveFile':
    case 'readSecret': {
      const p = pathAfter(/:\s*([^\s\n]+)/) ?? pathAfter(/Move:\s*([^\s\n]+)/);
      return p ?? null;
    }
    case 'computerRisky':
    case 'browserRisky':
    case 'mcpRisky': {
      const m = desc.match(/needs your confirmation \(([^)]{1,80})\)/);
      return m ? m[1].trim() : null;
    }
    case 'workflowRun': {
      const m = desc.match(/(?:Replay workflow|Run DAG workflow)\s+"([^"]{1,80})"/)
        ?? desc.match(/Resume DAG run (\S{1,80})/);
      return m ? m[1] : null;
    }
    case 'logoInsert': {
      const m = desc.match(/Institution:\s*([^\n]{1,80})/);
      return m ? m[1].trim() : null;
    }
    default:
      return null;
  }
}

/** A rule matches when the action is the same and the description contains its pattern (or it has none). */
export function ruleMatches(rule, action, description) {
  if (!rule || rule.action !== action) return false;
  if (!rule.pattern) return true;
  return String(description ?? '').includes(rule.pattern);
}

export class ApprovalManager {
  constructor(workspaceRoot, permissions, { policies = POLICY_TABLE } = {}) {
    this.root = workspaceRoot;
    this.permissions = permissions;
    this.policyTable = policies;
    this.file = path.join(workspaceRoot, APPROVALS_FILE);
    this.rulesFile = path.join(workspaceRoot, PERMISSIONS_FILE);
    this.always = new Set();
    this.never = new Set();
    this.rules = [];
    this.ruleSeq = 0;
    // "Always ask" policies are enforced inside Permissions.needsApproval(), so they
    // survive setAccess('full') and any settings change.
    this.permissions.policyAlwaysAsk = new Set(policies.filter((p) => p.level === 'always').map((p) => p.action));
    this.load();
    this.loadRules();
    // Durable decisions survive Permissions.setAccess(): the profile switch keeps
    // exactly these sets and clears the rest (see Permissions.setAccess).
    this.permissions.durableAlways = this.always;
    this.permissions.durableNever = this.never;
    // Durable rules are consulted before any question is asked (see
    // Permissions.confirm): the manager owns the match, so a fresh manager —
    // including one built by setWorkspace() — wires it by itself.
    this.permissions.matchRule = (a, d) => this.matches(a, d);
  }

  /** Read the durable decisions (missing/corrupt file = start empty, never crash startup).
   * Note: the sets are NOT copied into Permissions.granted/denied here. Session
   * grants are action-wide and short-lived; durable decisions are consulted
   * through matches() (pattern rules first), so a saved "always python" never
   * silently becomes "always run anything" after a restart. */
  load() {
    let data = null;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* no saved decisions yet */ }
    const names = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && ACTION_RE.test(x)) : []);
    this.always = new Set(names(data?.always));
    this.never = new Set(names(data?.never));
    return this;
  }

  /** Read the durable pattern rules; migrate legacy action-level decisions into rules. */
  loadRules() {
    let data = null;
    try { data = JSON.parse(fs.readFileSync(this.rulesFile, 'utf8')); } catch { /* no saved rules yet */ }
    const valid = (r) => r && typeof r === 'object'
      && typeof r.id === 'string' && r.id.length > 0 && r.id.length <= 80
      && typeof r.action === 'string' && ACTION_RE.test(r.action)
      && (r.pattern === null || (typeof r.pattern === 'string' && PATTERN_RE.test(r.pattern)))
      && (r.kind === 'always' || r.kind === 'never')
      && typeof r.createdAt === 'string';
    this.rules = Array.isArray(data?.rules) ? data.rules.filter(valid) : [];
    // Migration (one-way, first load after the upgrade): an action-level decision
    // saved by an older version becomes a rule with no pattern, so it shows up in
    // Settings and can be deleted there like any other rule. Only when NO rule
    // exists for that action+kind yet — a scoped rule already narrows the scope,
    // and a null-pattern rule next to it would silently re-allow everything.
    let migrated = false;
    for (const [set, kind] of [[this.always, 'always'], [this.never, 'never']]) {
      for (const action of set) {
        if (!this.rules.some((r) => r.action === action && r.kind === kind)) {
          this.rules.push({ id: this.#nextRuleId(), action, pattern: null, kind, createdAt: new Date().toISOString() });
          migrated = true;
        }
      }
    }
    if (migrated) this.saveRules();
    return this;
  }

  #nextRuleId() {
    return `r${Date.now().toString(36)}${(this.ruleSeq++).toString(36)}`;
  }

  /** Persist the durable rules (action + pattern + kind — never descriptions or secrets). */
  saveRules() {
    try {
      fs.mkdirSync(path.dirname(this.rulesFile), { recursive: true });
      fs.writeFileSync(this.rulesFile, JSON.stringify({ version: 1, rules: this.rules }, null, 2));
    } catch {
      /* the workspace may be read-only; the session decisions still apply in memory */
    }
    return this;
  }

  /** Persist the durable decisions. Only action names — never descriptions, paths or secrets. */
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ version: 1, always: [...this.always].sort(), never: [...this.never].sort() }, null, 2));
    } catch {
      /* the workspace may be read-only; the session decisions still apply in memory */
    }
    return this;
  }

  /**
   * Observe one answered prompt (wired to Permissions.onDecision by the Agent).
   * Only "always"/"never" are durable; "once"/"no"/"cancel" and automatic decisions
   * (already granted/denied) change nothing on disk. An "always"/"never" saves both
   * the action name (legacy file, session-wide grant) and a pattern rule (the
   * narrow scope that is consulted first on the next identical kind of action).
   */
  recordDecision({ action, description, answer, auto } = {}) {
    if (auto || typeof action !== 'string' || !ACTION_RE.test(action)) return this;
    if (answer === 'always' || answer === 'never') {
      const kind = answer;
      const set = kind === 'always' ? this.always : this.never;
      const other = kind === 'always' ? this.never : this.always;
      set.add(action);
      other.delete(action);
      this.save();
      const pattern = derivePattern(action, description);
      const existing = this.rules.find((r) => r.action === action && r.kind === kind && r.pattern === pattern);
      if (existing) {
        existing.createdAt = new Date().toISOString();
      } else {
        // The opposite kind for the same scope stops applying.
        this.rules = this.rules.filter((r) => !(r.action === action && r.kind !== kind && r.pattern === pattern));
        this.rules.push({ id: this.#nextRuleId(), action, pattern, kind, createdAt: new Date().toISOString() });
      }
      this.saveRules();
    }
    return this;
  }

  /**
   * What a durable decision says about this exact request, or null: 'never'
   * wins over 'always' when both match (a denial is the safer answer). When
   * pattern rules exist for this action they decide EXCLUSIVELY — a saved
   * "always python" allows python and asks again for npm; only when no rule
   * exists for the action does the legacy action-name set apply (old data, or
   * a decision whose description could not be narrowed to a pattern).
   */
  matches(action, description) {
    if (typeof action !== 'string') return null;
    const scoped = this.rules.filter((r) => r.action === action);
    if (scoped.length) {
      if (scoped.some((r) => r.kind === 'never' && ruleMatches(r, action, description))) return 'never';
      if (scoped.some((r) => r.kind === 'always' && ruleMatches(r, action, description))) return 'always';
      return null;
    }
    if (this.never.has(action)) return 'never';
    if (this.always.has(action)) return 'always';
    return null;
  }

  /** Forget one durable rule by id (true when something was removed). */
  revokeRule(id) {
    const rule = this.rules.find((r) => r.id === id);
    if (!rule) return false;
    this.rules = this.rules.filter((r) => r.id !== id);
    this.saveRules();
    // If no rule for this action+kind is left, the legacy action-level decision
    // goes with it — otherwise deleting a rule in Settings would silently keep
    // allowing through the legacy set.
    if (!this.rules.some((r) => r.action === rule.action && r.kind === rule.kind)) {
      if (rule.kind === 'always') { this.always.delete(rule.action); this.permissions.granted.delete(rule.action); }
      else { this.never.delete(rule.action); this.permissions.denied.delete(rule.action); }
      this.save();
    }
    return true;
  }

  /** Forget one durable decision (or all of them); the session grants go with it. */
  revoke(action) {
    if (action) {
      this.always.delete(action);
      this.never.delete(action);
      this.rules = this.rules.filter((r) => r.action !== action);
      this.permissions.granted.delete(action);
      this.permissions.denied.delete(action);
    } else {
      this.revokeAll();
      return this;
    }
    this.save();
    this.saveRules();
    return this;
  }

  revokeAll() {
    this.always.clear();
    this.never.clear();
    this.rules = [];
    this.permissions.revokeAll();
    this.save();
    this.saveRules();
    return this;
  }

  /** Approvals currently waiting for the user. */
  pending() {
    return this.permissions.listPending?.() ?? [];
  }

  /** The policy table with the requirement that is in force right now. */
  policies() {
    return this.policyTable.map((p) => ({
      ...p,
      requiresApproval: this.permissions.needsApproval(p.action),
    }));
  }

  /** Everything /approvals and GET /api/approvals show. */
  summary() {
    return {
      pending: this.pending(),
      policies: this.policies(),
      always: [...this.always].sort(),
      never: [...this.never].sort(),
      rules: [...this.rules].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')),
      accessLevel: this.permissions.accessLevel,
      file: APPROVALS_FILE,
      rulesFile: PERMISSIONS_FILE,
    };
  }
}
