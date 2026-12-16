// Durable named sessions: one folder per session under
// <workspace>/.puter-agent/sessions/<id>/, holding session.json (metadata + the
// conversation state needed to resume where the task left off).
// One session is active at a time; switching saves the current one first, then
// loads the requested one. Nothing secret is ever stored here beyond the
// conversation itself — the same content the legacy single session.json holds
// (messages, todos, ledger); no keys, tokens or passwords.
//
// Fork / branch: a session can be branched from any message index. The branch
// is a NEW session holding the conversation up to that point, linked to its
// parent (parentId + branchedFrom { messageIndex, checkpointId }). The parent
// is never touched by the fork. Files are shared across sessions (one
// workspace), so a branch does NOT rewind files on creation — the parent's
// newest checkpoint id is recorded as the branch baseline, and discarding a
// branch can rewind to it explicitly. Merge copies the branch's continuation
// back into the parent (only when the parent has not moved past the branch
// point — otherwise the merge is refused rather than dropping messages)
// and deletes the branch. Discard deletes the branch; with rewindFiles it
// also rewinds the workspace to the branch baseline checkpoint.

import fs from 'node:fs/promises';
import path from 'node:path';
import { rewindTo } from './checkpoint.js';

export const DEFAULT_SESSION_NAME = 'جلسة جديدة';
const MAX_NAME = 100;
const MAX_PREVIEW = 80;
const MAX_MESSAGES = 500;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function sessionsDir(workspace) {
  return path.join(workspace, '.puter-agent', 'sessions');
}

export function isValidSessionId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

export function newSessionId() {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** First user message, first line, trimmed — the session's name when none is given. */
export function deriveName(messages) {
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.role !== 'user' || typeof m.content !== 'string') continue;
    const first = m.content.split('\n')[0].trim();
    if (first) return first.length > 40 ? `${first.slice(0, 39)}…` : first;
  }
  return DEFAULT_SESSION_NAME;
}

const cleanName = (name) => {
  const n = String(name ?? '').trim();
  return n ? n.slice(0, MAX_NAME) : '';
};

/** Public metadata for lists: never includes the conversation itself. */
export function publicSession(rec) {
  const messages = Array.isArray(rec.messages) ? rec.messages : [];
  const lastUser = [...messages].reverse().find((m) => m?.role === 'user' && typeof m.content === 'string');
  return {
    id: rec.id,
    name: rec.name,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    archived: Boolean(rec.archived),
    messageCount: messages.length,
    preview: lastUser ? lastUser.content.split('\n')[0].slice(0, MAX_PREVIEW) : '',
    lastCheckpointId: rec.lastCheckpointId ?? null,
    parentId: rec.parentId ?? null,
    branchedFrom: rec.branchedFrom ?? null,
  };
}

function sessionFile(workspace, id) {
  return path.join(sessionsDir(workspace), id, 'session.json');
}

async function writeRecord(workspace, rec) {
  const dir = path.join(sessionsDir(workspace), rec.id);
  await fs.mkdir(dir, { recursive: true });
  // Write-then-rename so a crash mid-write never leaves a half-written session.
  const tmp = path.join(dir, `.session.json.tmp-${process.pid}`);
  await fs.writeFile(tmp, JSON.stringify(rec), 'utf8');
  await fs.rename(tmp, path.join(dir, 'session.json'));
  return rec;
}

/**
 * Create a session. `state` is the agent state to resume from (exportState shape,
 * or the legacy session.json shape: { model, mode, todos, messages, ledger }).
 * Returns the public metadata.
 */
export async function createSession(workspace, { name, state = {} } = {}) {
  const now = new Date().toISOString();
  const messages = Array.isArray(state.messages) ? state.messages.slice(-MAX_MESSAGES) : [];
  const rec = {
    version: 1,
    id: newSessionId(),
    name: cleanName(name) || deriveName(messages),
    createdAt: now,
    updatedAt: now,
    archived: false,
    model: typeof state.model === 'string' ? state.model : undefined,
    mode: typeof state.mode === 'string' ? state.mode : undefined,
    todos: Array.isArray(state.todos) ? state.todos : [],
    messages,
    ledger: state.ledger && typeof state.ledger === 'object' ? state.ledger : null,
    sessionUsage: state.sessionUsage && typeof state.sessionUsage === 'object' ? state.sessionUsage : null,
    costWarned: Array.isArray(state.costWarned) ? state.costWarned : [],
    lastCheckpointId: typeof state.lastCheckpointId === 'string' ? state.lastCheckpointId : null,
    parentId: typeof state.parentId === 'string' ? state.parentId : null,
    branchedFrom: state.branchedFrom && typeof state.branchedFrom === 'object'
      ? {
        messageIndex: Number(state.branchedFrom.messageIndex) || 0,
        checkpointId: state.branchedFrom.checkpointId ?? null,
        parentMessages: Number(state.branchedFrom.parentMessages) || 0,
      }
      : null,
  };
  await writeRecord(workspace, rec);
  return publicSession(rec);
}

/** Full record (metadata + state) or null when the id is invalid, missing or corrupt. */
export async function readSession(workspace, id) {
  if (!isValidSessionId(id)) return null;
  try {
    const rec = JSON.parse(await fs.readFile(sessionFile(workspace, id), 'utf8'));
    if (!rec || rec.id !== id || !Array.isArray(rec.messages)) return null;
    return rec;
  } catch {
    return null;
  }
}

/** All sessions, active first (newest activity first), archived kept separate. */
export async function listSessions(workspace) {
  let ids = [];
  try {
    ids = await fs.readdir(sessionsDir(workspace));
  } catch {
    return { active: [], archived: [] };
  }
  const out = { active: [], archived: [] };
  for (const id of ids.sort()) {
    const rec = await readSession(workspace, id);
    if (!rec) continue;
    (rec.archived ? out.archived : out.active).push(publicSession(rec));
  }
  const byUpdated = (a, b) => (a.updatedAt < b.updatedAt ? 1 : -1);
  out.active.sort(byUpdated);
  out.archived.sort(byUpdated);
  return out;
}

/**
 * Persist the agent's current state into a session (the save half of a switch, and
 * after each run). A still-unnamed session takes its name from the first user
 * message. Returns the public metadata, or null when the session does not exist.
 */
export async function saveSessionState(workspace, id, state = {}) {
  const rec = await readSession(workspace, id);
  if (!rec) return null;
  rec.updatedAt = new Date().toISOString();
  if (typeof state.model === 'string' && state.model) rec.model = state.model;
  if (typeof state.mode === 'string' && state.mode) rec.mode = state.mode;
  if (Array.isArray(state.todos)) rec.todos = state.todos;
  if (Array.isArray(state.messages)) rec.messages = state.messages.slice(-MAX_MESSAGES);
  if (state.ledger && typeof state.ledger === 'object') rec.ledger = state.ledger;
  if (state.sessionUsage && typeof state.sessionUsage === 'object') rec.sessionUsage = state.sessionUsage;
  if (Array.isArray(state.costWarned)) rec.costWarned = state.costWarned;
  if (typeof state.lastCheckpointId === 'string') rec.lastCheckpointId = state.lastCheckpointId;
  if (rec.name === DEFAULT_SESSION_NAME) rec.name = deriveName(rec.messages);
  await writeRecord(workspace, rec);
  return publicSession(rec);
}

/** Rename and/or (un)archive. Returns the updated metadata, or null when missing. */
export async function updateSession(workspace, id, { name, archived } = {}) {
  const rec = await readSession(workspace, id);
  if (!rec) return null;
  let changed = false;
  if (name !== undefined) {
    const n = cleanName(name);
    if (!n) return { error: 'Name must not be empty.' };
    if (n !== rec.name) { rec.name = n; changed = true; }
  }
  if (archived !== undefined) {
    if (typeof archived !== 'boolean') return { error: 'archived must be true or false.' };
    if (archived !== rec.archived) { rec.archived = archived; changed = true; }
  }
  if (!changed) return publicSession(rec);
  rec.updatedAt = new Date().toISOString();
  await writeRecord(workspace, rec);
  return publicSession(rec);
}

/** Delete a session and its folder. Returns false when the id is invalid or missing. */
export async function deleteSession(workspace, id) {
  if (!isValidSessionId(id)) return false;
  const dir = path.join(sessionsDir(workspace), id);
  try {
    await fs.stat(dir);
  } catch {
    return false;
  }
  try {
    await fs.rm(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fork a session into a new branch: the child holds the parent's conversation
 * up to message `atMessage` (default: all of it) and nothing after. The parent
 * is untouched. Returns the child's public metadata, or null when the parent
 * does not exist. Files are NOT rewound — the parent's newest checkpoint id
 * is recorded as the branch baseline for a later discard.
 */
export async function forkSession(workspace, id, { atMessage, name } = {}) {
  const parent = await readSession(workspace, id);
  if (!parent) return null;
  const at = Math.max(0, Math.min(Number.isInteger(atMessage) ? atMessage : parent.messages.length, parent.messages.length));
  return createSession(workspace, {
    name: cleanName(name) || `فرع من ${parent.name}`,
    state: {
      model: parent.model,
      mode: parent.mode,
      todos: parent.todos,
      messages: parent.messages.slice(0, at),
      ledger: parent.ledger,
      sessionUsage: parent.sessionUsage,
      costWarned: parent.costWarned,
      lastCheckpointId: parent.lastCheckpointId,
      parentId: parent.id,
      branchedFrom: { messageIndex: at, checkpointId: parent.lastCheckpointId ?? null, parentMessages: parent.messages.length },
    },
  });
}

/**
 * Merge a branch back into its parent: the parent's conversation after the
 * branch point is replaced by the branch's continuation, then the branch is
 * deleted. Refused (returns { error }) when the ids are wrong, the child is
 * not a branch of this parent, or the parent has moved past the branch point
 * (merging would silently drop its newer messages — switch to the branch
 * instead). Returns the parent's public metadata on success.
 */
export async function mergeSession(workspace, parentId, childId) {
  const parent = await readSession(workspace, parentId);
  const child = await readSession(workspace, childId);
  if (!parent || !child) return null;
  if (child.parentId !== parentId) return { error: 'That session is not a branch of this one.' };
  const at = child.branchedFrom?.messageIndex ?? 0;
  // The parent's tail after the branch point is the abandoned path — merging
  // replaces it. Only two things refuse a merge: the parent ADDED messages
  // after the fork (merging would drop them), or the shared prefix below the
  // branch point changed (the parent was edited or rewound).
  const parentCount = child.branchedFrom?.parentMessages;
  if (typeof parentCount === 'number' && parent.messages.length !== parentCount) {
    return { error: 'The parent moved past the branch point; merging would drop its newer messages. Switch to the branch instead.' };
  }
  if (JSON.stringify(parent.messages.slice(0, at)) !== JSON.stringify(child.messages.slice(0, at))) {
    return { error: 'The parent conversation changed below the branch point; merging would lose that change.' };
  }
  parent.messages = [...child.messages];
  parent.updatedAt = new Date().toISOString();
  await writeRecord(workspace, parent);
  await deleteSession(workspace, childId);
  return publicSession(parent);
}

/**
 * Discard a branch: deletes the branch session. With rewindFiles, the
 * workspace is also rewound to the branch baseline checkpoint (the parent's
 * newest checkpoint when the branch was made) — the same rewind /rewind
 * performs, reported in the result. Returns null when the child is missing,
 * { error } when it is not a branch.
 */
export async function discardFork(workspace, childId, { rewindFiles = false } = {}) {
  const child = await readSession(workspace, childId);
  if (!child) return null;
  if (!child.parentId) return { error: 'That session is not a branch.' };
  let undone = [];
  const baseline = child.branchedFrom?.checkpointId ?? null;
  if (rewindFiles && baseline) undone = (await rewindTo(workspace, baseline)) ?? [];
  await deleteSession(workspace, childId);
  return { discarded: childId, parentId: child.parentId, restoredTo: rewindFiles ? baseline : null, undone: undone.length };
}
