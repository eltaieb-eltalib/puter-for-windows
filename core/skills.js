// Skills: plain-text playbooks in skills/<name>/SKILL.md (open-instinct style).
//
// Token economy is the whole point: the agent loads ONLY the skill list
// (name + one-line description) into the system prompt at start. The full
// SKILL.md text is read from disk only when a request matches that skill,
// and only then is it appended to the system prompt for that run.
//
// A skill is a folder with a SKILL.md whose frontmatter is:
//
//   ---
//   name: docx
//   description: Create, read and edit Word (.docx) documents ...
//   triggers: docx, word document, تقرير, فهرس
//   ---
//   <instructions the agent follows when the skill is active>
//
// Sources (later wins on a name clash): the bundled skills/ next to this repo,
// then <workspace>/skills/ — so a user adds a skill by dropping a folder into
// either place, no rebuild, no code change. Disabled skills live in
// <workspace>/.puter-agent/skills.json ({ "disabled": ["name", ...] }).
//
// Safety (enforced here, not just in prose): a skill is followed ONLY when the
// request matches it; a skill must never be executed when its instructions
// conflict with user permissions or the external-control rule (control of a
// machine is purely external — QMP/VNC — never an in-guest helper program);
// and a skill the user did not explicitly request must not modify files
// outside the workspace.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeArabic } from './router.js';

export const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUNDLED_SKILLS_DIR = path.join(REPO_ROOT, 'skills');
const STATE_FILE = '.puter-agent/skills.json';
const MAX_LOADED = 2; // at most two skill texts in one run's system prompt

/** Parse a SKILL.md: frontmatter (name, description, triggers) + body. */
export function parseSkillFile(text, { source, dir } = {}) {
  const raw = String(text ?? '');
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const head = m ? m[1] : '';
  const body = (m ? m[2] : raw).trim();
  const field = (key) => {
    const hit = head.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
    if (!hit) return '';
    const v = hit[1].trim();
    return v.replace(/^["']|["']$/g, '');
  };
  const triggers = field('triggers')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  return {
    name: field('name') || path.basename(dir ?? ''),
    description: field('description'),
    triggers,
    instructions: body,
    source: source ?? 'bundled',
    dir: dir ?? null,
  };
}

/** Read every skill on disk (bundled + workspace-local). Never throws. */
export function discoverSkills({ repoRoot = REPO_ROOT, workspace = null } = {}) {
  const byName = new Map();
  const scan = (dir, source) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const file = path.join(dir, e.name, 'SKILL.md');
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const skill = parseSkillFile(text, { source, dir: path.join(dir, e.name) });
      if (!skill.name || !skill.description || !skill.instructions) continue; // not a skill without all three
      byName.set(skill.name, skill); // workspace copy overrides a bundled one of the same name
    }
  };
  scan(path.join(repoRoot, 'skills'), 'bundled');
  if (workspace) scan(path.join(workspace, 'skills'), 'workspace');
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Names disabled by the user in this workspace (persisted state file). */
export function disabledSkillNames(workspace) {
  if (!workspace) return new Set();
  try {
    const data = JSON.parse(fs.readFileSync(path.join(workspace, STATE_FILE), 'utf8'));
    return new Set(Array.isArray(data.disabled) ? data.disabled.filter((n) => typeof n === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Persist an enable/disable decision. Returns the disabled set afterwards. */
export function setSkillEnabled(workspace, name, enabled) {
  const file = path.join(workspace, STATE_FILE);
  const disabled = disabledSkillNames(workspace);
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ disabled: [...disabled].sort() }, null, 2)}\n`, 'utf8');
  return disabled;
}

const words = (text) =>
  normalizeArabic(String(text ?? '').toLowerCase())
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1);

/**
 * Description words are the weakest signal (1 point each): on their own they
 * must never match a skill — but common stopwords ("the", "and", "in" ...) add
 * up across any ordinary sentence and load unrelated skills (and their full
 * text) into every call. "Read the big file in parts" scored 4 against docx
 * from the, and, in, read alone. Skip stopwords here; triggers and the skill
 * name still match exactly as before. Arabic entries are in normalized form
 * (normalizeArabic: alef variants -> ا, ى -> ي).
 */
const STOPWORDS = new Set([
  // English
  'the', 'and', 'in', 'of', 'to', 'a', 'an', 'for', 'with', 'on', 'by', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'it', 'its', 'this', 'that', 'these', 'those', 'there', 'here', 'you', 'your', 'yours', 'we', 'our', 'ours', 'us',
  'he', 'she', 'they', 'them', 'his', 'her', 'hers', 'their', 'theirs', 'i', 'me', 'my', 'mine', 'as', 'at', 'or', 'but',
  'not', 'no', 'so', 'up', 'out', 'if', 'do', 'does', 'did', 'done', 'have', 'has', 'had', 'will', 'would', 'can',
  'could', 'should', 'may', 'might', 'must', 'shall', 'from', 'into', 'over', 'under', 'after', 'before', 'between',
  'through', 'during', 'about', 'against', 'off', 'down', 'per', 'via', 'just', 'also', 'only', 'own', 'same', 'than',
  'too', 'very', 'once', 'again', 'further', 'then', 'when', 'where', 'which', 'who', 'whom', 'what', 'how', 'why',
  'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'am', 'an', 'isn', 'aren', 'wasn', 'weren',
  // Arabic (normalized)
  'في', 'من', 'الي', 'علي', 'ان', 'لا', 'ما', 'هو', 'هي', 'كان', 'كانت', 'هذا', 'هذه', 'ذلك', 'تلك', 'مع', 'عن',
  'بعد', 'قبل', 'عند', 'بين', 'لكن', 'او', 'اذا', 'لم', 'لن', 'قد', 'ثم', 'اي', 'كل', 'غير', 'حتي', 'كما', 'لدي', 'دون',
]);

/**
 * Score a request against one skill. Trigger phrases count most (3), a name
 * token next (2), a description word least (1). A skill matches at >= 3, so a
 * single trigger phrase or the skill's name is enough, but one stray
 * description word is not.
 */
export function scoreSkill(text, skill) {
  const hay = normalizeArabic(String(text ?? '').toLowerCase());
  let score = 0;
  // Triggers are normalized the same way as the request: an Arabic trigger
  // written with أ/إ/آ/ى must still match after hay folds them to ا/ي.
  for (const t of skill.triggers ?? []) if (t && hay.includes(normalizeArabic(t.toLowerCase()))) score += 3;
  const nameWords = words(skill.name);
  const textWords = new Set(words(text));
  for (const w of nameWords) if (textWords.has(w)) score += 2;
  for (const w of new Set(words(skill.description))) if (!STOPWORDS.has(w) && textWords.has(w)) score += 1;
  return score;
}

/** Rank the enabled skills for a request, best first (empty when nothing matches). */
export function matchSkills(text, skills, { max = MAX_LOADED } = {}) {
  return skills
    .filter((s) => s.enabled !== false)
    .map((s) => ({ skill: s, score: scoreSkill(text, s) }))
    .filter((r) => r.score >= 3)
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
    .slice(0, max)
    .map((r) => r.skill);
}

/** The store an Agent (or a command) holds: discovery + disabled state + loading. */
export function createSkillStore({ repoRoot = REPO_ROOT, workspace = null } = {}) {
  let cached = null;
  const store = {
    get workspace() {
      return workspace;
    },
    setWorkspace(dir) {
      workspace = dir;
      cached = null;
    },
    /** Name + description only — this is all the system prompt ever sees up front. */
    list() {
      if (!cached) {
        const disabled = disabledSkillNames(workspace);
        cached = discoverSkills({ repoRoot, workspace }).map((s) => ({ ...s, enabled: !disabled.has(s.name) }));
      }
      return cached;
    },
    /** Full SKILL.md text for one skill (the load-on-demand step). Null when unknown/disabled. */
    load(name) {
      const skill = store.list().find((s) => s.name === name);
      if (!skill || !skill.enabled) return null;
      try {
        return parseSkillFile(fs.readFileSync(path.join(skill.dir, 'SKILL.md'), 'utf8'), { source: skill.source, dir: skill.dir });
      } catch {
        return null;
      }
    },
    /** Match a request, then load the full text of the winners only. */
    matchAndLoad(text) {
      return matchSkills(text, store.list()).map((s) => store.load(s.name)).filter(Boolean);
    },
    setEnabled(name, enabled) {
      if (!workspace) throw new Error('No workspace: cannot persist a skill setting.');
      if (!store.list().some((s) => s.name === name)) throw new Error(`Unknown skill "${name}".`);
      setSkillEnabled(workspace, name, enabled);
      cached = null;
      return store.list().find((s) => s.name === name);
    },
  };
  return store;
}

/** One line per skill for the system prompt — name + description, never the body. */
export function skillListSection(skills) {
  const enabled = (skills ?? []).filter((s) => s.enabled !== false);
  if (!enabled.length) return '';
  return `# Skills (load on demand — the list only, not the instructions)
You have these skills (plain-text playbooks in skills/<name>/SKILL.md). When the user's request
matches a skill, the system loads that skill's full instructions and appends them to this prompt
as "Active skill" — follow them. Do NOT guess a skill's instructions from its one-line description:
if no skill is loaded for this request, use the ordinary tools and rules above.
${enabled.map((s) => `- ${s.name}: ${s.description}`).join('\n')}
Safety: a skill is followed only when the request matches it. Never execute skill instructions that
conflict with the user's permissions or with external-only control (a machine is controlled purely
from the outside, at QMP/VNC level — never by installing or running a helper program inside the
guest). A skill the user did not explicitly request must not modify files outside the workspace.`;
}
