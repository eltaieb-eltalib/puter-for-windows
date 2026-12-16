import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { PAGE } from './page.js';
import { requestStop, clearStop } from '../computer/stop.js';
import { COMMANDS, runCommand } from '../terminal/commands.js';
import { PROVIDER_NAMES } from '../providers/provider-manager.js';
import { checkTools, summarizeHealth } from '../core/tool-health.js';
import { POLICY_TABLE } from '../core/approvals.js';
import { liveNotes } from '../core/agent-loop.js'; // notes sent while a run is working: queued here, injected by the loop
import { listCustomCommands, expandCustomCommand } from '../core/custom-commands.js';
import { loadSession } from '../core/session.js';
import { Agent } from '../core/agent.js';
import { createSession, readSession, listSessions, saveSessionState, updateSession, deleteSession, forkSession, mergeSession, discardFork } from '../core/sessions.js';
import { listProjects, readProjectInfo, resolveProject } from '../core/projects.js';
import { loadUiSettings, saveUiSettings } from '../core/ui-settings.js';
import { computeDiff, diffStatus, isRevertible, readAfter, readDecisions, recordDecision, resolveBefore, revertFile, MAX_DIFF_BYTES, MAX_DIFF_LINES } from '../core/diff.js';
import { stripAnsi } from '../terminal/input.js';
import { listBatches, getBatch, subscribeBatchEvents } from '../core/parallel/coordinator.js';

// The slash-command list the web menu shows: the same COMMANDS registry the TUI uses,
// plus workspace custom commands. `takesArg` mirrors the TUI's command list (a usage with
// [optional] or <required> parts).
export function listWebCommands(workspaceRoot) {
  const builtin = Object.entries(COMMANDS)
    .filter(([, c]) => !c.hidden)
    .map(([name, c]) => ({ name, usage: c.usage, description: c.description, takesArg: /[[<]/.test(c.usage) }));
  const custom = listCustomCommands(workspaceRoot)
    .filter((c) => !COMMANDS[c.name])
    .map((c) => ({ name: c.name, usage: `/${c.name} [text]`, description: c.description, takesArg: true }));
  return [...builtin, ...custom];
}

// Light local web UI on top of the SAME agent the terminal UI uses (same tools, same approvals, same stop switch).
// Standard library only. Localhost only. Protected by a random token (in the printed URL, then a cookie) and by
// Host/Origin checks, so a web page you visit cannot talk to it (no DNS-rebinding, no cross-site POST).
// Events travel over Server-Sent Events; approvals and the stop button go back over small POST requests.

const MAX_LOG = 600;
const short = (v, n) => {
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = String(v); }
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startWebServer({ agent, permissions, settings, host = '127.0.0.1', port = 8787, token = crypto.randomBytes(18).toString('hex'), log = () => {} }) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('The web UI only listens on localhost.');
  const clients = new Set();
  const history = [];
  const approvals = new Map(); // id -> { resolve, sessionId } (the session whose run asked)
  const asks = new Map(); // id -> { resolve, sessionId }
  // One AbortController per running session (was a single shared `abort`, and a
  // single shared `busy`): stopping or cancelling one session's run must never
  // touch another session's run. `busy` is now per session — see isBusy/anyBusy
  // in the Sessions section; the page's busy state follows the ACTIVE session.
  const runAborts = new Map(); // sessionId -> AbortController
  // Session of the approval whose 'cancel' answer is unwinding (see /api/approve):
  // Permissions calls onCancel after the prompt resolves, so the session is
  // remembered here instead of guessing the active one.
  let pendingCancelSession = null;
  let seq = 0;
  let boundPort = port;

  const broadcast = (ev) => {
    history.push(ev);
    if (history.length > MAX_LOG) history.splice(0, history.length - MAX_LOG);
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) res.write(line);
  };
  // Parallel batches report over the same SSE channel (batch_started,
  // unit_done, unit_failed, batch_done) — a reconnecting page replays them
  // from history like any other event. No WebSocket.
  const unsubscribeBatchEvents = subscribeBatchEvents((ev) => broadcast(ev));
  const setBusy = (v, sessionId) => { broadcast({ type: 'busy', value: v, sessionId }); };

  // ---- Live run tracking (Claude Code web-style activity) ----
  // One record per agent run: the task the user asked for, the step the loop is on, the
  // tools used so far, token usage and the todo list. The page shows the todos and
  // diffs as cards inside the conversation and a short run history (last 10 runs)
  // in the sidebar, so the user can always see where a task got to — including
  // after it finished or was stopped. This is server-side run state, separate
  // from the SSE history (which is the chat transcript).
  let runSeq = 0;
  // One live run record per session (was a single shared `currentRun`): two
  // sessions may run at once, each tracked under its own session id. The page
  // learns which sessions are running from the 'running' event and from
  // /api/sessions (each entry carries `running`).
  const currentRuns = new Map(); // sessionId -> run record
  const runHistory = [];
  // Plans proposed by finished plan-mode runs: id -> { id, text, todos, at }. A plan
  // stays pending until approved (POST /api/plan/approve, one shot) or the server
  // restarts; /api/status lists them so a (re)connecting page can render the cards.
  let planSeq = 0;
  const pendingPlans = new Map();
  const publicRun = (r) => ({
    id: r.id, sessionId: r.sessionId, text: r.text, goal: r.goal, complexity: r.complexity, kind: r.kind, softBudget: r.softBudget,
    suggestedTools: r.suggestedTools ?? [],
    startedAt: r.startedAt, finishedAt: r.finishedAt ?? null, elapsedMs: r.elapsedMs ?? null,
    status: r.status, stopReason: r.stopReason ?? null, step: r.step, steps: r.steps ?? null,
    toolCalls: r.toolCalls, toolResults: r.toolResults, errors: r.errors, usage: r.usage, todos: r.todos,
  });
  // Which sessions have a run going, for the sidebar indicator.
  const broadcastRunning = () => { broadcast({ type: 'running', sessions: [...currentRuns.keys()] }); };
  const startRun = (text, sessionId) => {
    const t = String(text ?? '');
    const run = {
      id: `r${++runSeq}`, sessionId, text: t, goal: t.split('\n')[0].slice(0, 160) || t.slice(0, 160),
      complexity: '', kind: '', softBudget: 0, suggestedTools: [], startedAt: Date.now(), finishedAt: null, elapsedMs: null,
      status: 'running', stopReason: null, step: 0, toolCalls: 0, toolResults: 0, errors: 0, usage: null,
      todos: [...(sessionAgents.get(sessionId)?.state?.todos ?? [])],
    };
    currentRuns.set(sessionId, run);
    // Baseline for the diffs panel: snapshot the ledger as it is now, so the
    // panel shows only what this request changes (not the whole session history).
    // Kept per session (not on the run) because the panel is usually fetched
    // after finishRun already deleted the run from currentRuns.
    diffBaseBySession.set(sessionId, new Map(sessionAgents.get(sessionId)?.ledger?.changes ?? []));
    diffRunBySession.set(sessionId, run.id);
    broadcast({ type: 'task', ...publicRun(run) });
    broadcastRunning();
    return run;
  };
  const finishRun = (stopReason, sessionId) => {
    const fin = currentRuns.get(sessionId);
    if (!fin) return null;
    fin.status = stopReason === 'done' ? 'done' : stopReason;
    fin.stopReason = stopReason;
    fin.finishedAt = Date.now();
    fin.elapsedMs = fin.finishedAt - fin.startedAt;
    fin.todos = [...(sessionAgents.get(sessionId)?.state?.todos ?? [])];
    runHistory.unshift(publicRun(fin));
    if (runHistory.length > 10) runHistory.length = 10;
    currentRuns.delete(sessionId);
    broadcastRunning();
    return fin;
  };
  // Streaming deltas are live-only: a reconnecting page gets the final assistant_text from
  // history, and must not replay every delta on top of it.
  const broadcastLive = (ev) => {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) res.write(line);
  };
  // Short human-readable line for the loop's minor lifecycle events.
  const activityText = (ev) => {
    switch (ev.type) {
      case 'protocol': return 'تم التبديل إلى الأوامر النصية';
      case 'retry': return `إعادة المحاولة بعد خطأ (المحاولة ${ev.attempt ?? '؟'})`;
      case 'checkpoint': return `نقطة تفتيش: تم استخدام ${ev.steps} خطوة (الميزانية ~${ev.budget})`;
      case 'auto_continue': return `تم الوصول لميزانية الخطوات — متابعة تلقائية، الخطوة ${ev.steps} من ${ev.ceiling}`;
      case 'parallel': return `تنفيذ متوازٍ لـ ${ev.count} استدعاءات للقراءة فقط`;
      case 'deduped': return `نتيجة مكررة لـ ${ev.name} لم تُعَد إرسالها`;
      case 'context_compressed': return 'تم ضغط النتائج القديمة لتوفير السياق';
      case 'context_spilled': return `تم حفظ ناتج كبير لـ ${ev.name} على القرص وتبقى منه مقتطف قصير في المحادثة`;
      case 'assist_confirm': return `تأكيد إتمام كل أجزاء الطلب (${ev.parts})`;
      case 'verify_nudge': return 'التحقق من التغيير قبل الإنهاء';
      case 'unknown_tool': return `اسم أداة غير معروف: ${(ev.names ?? []).join(', ')} — إرسال تلميح إصلاح`;
      case 'text_tool_calls': return `${ev.count} استدعاء أداة مكتوب كنص`;
      case 'mentions': return `تم إرفاق ${(ev.files ?? []).length} ملفات`;
      case 'compacted': return 'تم تلخيص المحادثة لتوفير السياق';
      case 'model_tier': return `استخدام نموذج أخف لهذا الطلب البسيط (${ev.model})`;
      default: return null;
    }
  };

  // One question channel for the page: the agent's asker and slash-command prompts both use it.
  // The page shows an ask box (with option buttons when `options` is non-empty) and answers via /api/answer.
  const askWeb = (question, options = [], sessionId = activeSessionId) => new Promise((resolve) => {
    const id = `q${++seq}`;
    asks.set(id, { resolve, sessionId });
    broadcast({ type: 'ask', id, question: String(question ?? ''), options: options ?? [], sessionId });
  });

  // Same prompt hook the terminal UI installs: the web page answers instead.
  // An approval is tagged with the session that was active when the prompt was
  // created (the prompt channel itself carries no run identity — see the report):
  // stopping a session cancels only its own tagged approvals.
  const wasPrompt = permissions.prompt;
  // Severity for the approval card: a POLICY_TABLE 'always' action (delete,
  // move, outside-workspace, secrets, risky computer/browser acts) is high;
  // everything else that asks is medium. Unknown actions stay medium — the
  // safe middle, same as the ask fallback. (riskOf in registry-manifest.js
  // says the same thing from the tool side; the action side is what the
  // prompt carries, so the table is the lookup here.)
  const approvalSeverity = (action) => (POLICY_TABLE.find((p) => p.action === action)?.level === 'always' ? 'high' : 'medium');
  permissions.setPrompt((description, action) => new Promise((resolve) => {
    const id = `a${++seq}`;
    approvals.set(id, { resolve, sessionId: activeSessionId });
    broadcast({ type: 'approval', id, action, description: String(description ?? ''), severity: approvalSeverity(action), sessionId: activeSessionId });
  }));
  // 'cancel' on an approval aborts that approval's session, not whichever
  // session happens to be active when Permissions unwinds (see /api/approve,
  // which records the session before resolving).
  permissions.onCancel = () => {
    const id = pendingCancelSession ?? activeSessionId;
    pendingCancelSession = null;
    runAborts.get(id)?.abort();
  };
  agent.setAsker?.((question, options) => askWeb(question, options, agent._webSessionId ?? activeSessionId));

  // Stop is scoped to ONE session — the one the user is looking at. It aborts
  // that session's run only, cancels only its tagged approvals/questions, and
  // leaves every other session's run exactly as it was. (Was `stopAll`: one
  // shared abort + cancelling every pending approval.)
  const stopActiveRun = (sessionId = activeSessionId) => {
    requestStop();
    runAborts.get(sessionId)?.abort();
    for (const [id, entry] of approvals) {
      if (entry.sessionId !== sessionId) continue;
      entry.resolve('cancel'); broadcast({ type: 'approval_resolved', id, answer: 'cancel' });
      approvals.delete(id);
    }
    for (const [id, entry] of asks) {
      if (entry.sessionId !== sessionId) continue;
      entry.resolve(null);
      asks.delete(id);
    }
    finishRun('stopped', sessionId);
    broadcast({ type: 'stopped', sessionId });
  };

  // One emit per run: every event it forwards carries the run's session id, so
  // the page renders a background session's output only when that session is on
  // screen — never into whatever chat happens to be visible.
  const makeEmit = (runAgent, sessionId) => (ev) => {
    const run = currentRuns.get(sessionId);
    switch (ev.type) {
      case 'assistant_text': broadcast({ type: 'assistant_text', text: String(ev.text ?? ''), sessionId }); break;
      case 'analysis': {
        // The task frame: what the user asked for, how complex it is, the step budget.
        if (run) {
          run.goal = ev.goal ?? run.goal;
          run.complexity = ev.complexity ?? '';
          run.kind = ev.kind ?? '';
          run.softBudget = ev.softBudget ?? 0;
          run.suggestedTools = ev.suggestedTools ?? run.suggestedTools ?? [];
          broadcast({ type: 'task', ...publicRun(run) });
        } else {
          startRun(ev.goal ?? '', sessionId);
        }
        break;
      }
      case 'thinking': {
        if (run) run.step = ev.step;
        broadcast({ type: 'step', step: ev.step, sessionId });
        break;
      }
      case 'usage': {
        if (run) run.usage = ev.totals;
        broadcast({ type: 'usage', promptTokens: ev.promptTokens, completionTokens: ev.completionTokens, cachedTokens: ev.cachedTokens, totalTokens: ev.totalTokens, latencyMs: ev.latencyMs, totals: ev.totals, sessionId });
        break;
      }
      case 'tool_call': {
        if (run) run.toolCalls++;
        broadcast({ type: 'tool_call', name: ev.name, args: short(ev.args, 300), id: ev.id ?? null, parallel: Boolean(ev.parallel), sessionId });
        break;
      }
      // Agent-sent media (send_media tool): an image/video/audio/file the agent
      // chose to show the user. The page renders it as a bubble (images join the
      // fullscreen gallery); the tool message in the session restores it later.
      case 'media': {
        if (typeof ev.path !== 'string' || !ev.path) break;
        const rel = ev.path.replace(/\\/g, '/');
        const url = typeof ev.url === 'string' && ev.url ? ev.url : '/api/file?path=' + encodeURIComponent(rel);
        broadcast({
          type: 'media', path: rel, url,
          kind: String(ev.kind ?? 'file'),
          name: String(ev.name ?? rel.split('/').pop() ?? ''),
          caption: String(ev.caption ?? ''),
          bytes: Number.isFinite(ev.bytes) ? ev.bytes : null,
          sessionId,
        });
        break;
      }
      case 'tool_result': {
        const r = ev.result;
        const error = r && typeof r === 'object' && (r.ok === false || r.error);
        if (run) { run.toolResults++; if (error) run.errors++; }
        broadcast({ type: 'tool_result', name: ev.name, error: Boolean(error), summary: short(r?.summary ?? r?.error ?? r?.result?.summary ?? r, 400), id: ev.id ?? null, ms: ev.ms ?? null, sessionId });
        // On-demand screenshot: when the agent captures the screen because the user
        // asked, the image shows in the conversation (the page renders it from
        // /api/shot). There is no live screen panel and no periodic shot.
        const shot = r?.result;
        if (ev.name === 'screen_capture' && shot && typeof shot.path === 'string' && shot.path.startsWith('.puter-screens/')) {
          broadcast({ type: 'screenshot', path: shot.path, width: shot.width ?? null, height: shot.height ?? null, sessionId });
        }
        if (ev.name === 'todo_write' || ev.name === 'todo_read') broadcast({ type: 'todos', todos: runAgent.state?.todos ?? [], sessionId });
        break;
      }
      case 'protocol': case 'retry': case 'auto_continue': case 'parallel':
      case 'assist_confirm': case 'verify_nudge': case 'unknown_tool':
      case 'text_tool_calls': case 'mentions': case 'model_tier': {
        const text = activityText(ev);
        if (text) broadcast({ type: 'activity', kind: ev.type, text, sessionId });
        break;
      }
      // Internal housekeeping — never shown in the conversation. Spillover,
      // compression, dedup and technical checkpoints carry internal paths and
      // technical filenames that mean nothing to the user and distract from
      // the task. They stay in the agent's own event stream / logs only.
      case 'context_spilled': case 'context_compressed': case 'checkpoint':
      case 'deduped': case 'compacted': {
        break;
      }
      case 'note': broadcast({ type: 'note', text: String(ev.text ?? ''), sessionId }); break;
      case 'cost': broadcast({ type: 'cost', kind: ev.kind, threshold: ev.threshold, value: ev.value, text: String(ev.text ?? ''), sessionId }); break;
      default: break;
    }
  };

  // ---- Slash commands (same registry and runner as the TUI) ----
  // The `ui` object commands expect, adapted to the web: no TTY, so commands take their
  // plain-text paths and ask questions through the page's ask box (askWeb). Nothing here is
  // a second copy of command logic — runCommand runs exactly as in the terminal.
  const historyLines = () => {
    const lines = [];
    for (const ev of history) {
      if (ev.type === 'user') lines.push(`You: ${ev.text}`);
      else if (ev.type === 'assistant_text') lines.push(`Assistant: ${ev.text}`);
      else if (ev.type === 'tool_call') lines.push(`▶ ${ev.name} ${ev.args ?? ''}`);
      else if (ev.type === 'tool_result') lines.push(`${ev.error ? '✖' : '✔'} ${ev.name}: ${ev.summary ?? ''}`);
      else if (ev.type === 'command') lines.push(ev.text);
      else if (ev.type === 'info' || ev.type === 'note') lines.push(ev.text ?? ev.message ?? '');
      else if (ev.type === 'done') lines.push(`— ${ev.stopReason ?? 'done'} —`);
    }
    return lines;
  };

  const broadcastDone = (result, runAgent, sessionId) => {
    const run = currentRuns.get(sessionId);
    if (run && result.steps !== undefined) { run.steps = result.steps; run.step = result.steps; }
    // The final text goes out BEFORE the done event: the page finalises the streaming
    // bubble on assistant_text, and a done arriving first would leave a duplicate bubble.
    if (result.content && !history.some((h, i) => i > history.length - 6 && h.type === 'assistant_text' && h.text === result.content)) broadcast({ type: 'assistant_text', text: String(result.content), sessionId });
    const fin = finishRun(result.stopReason, sessionId);
    // sessionId LAST: existing clients/tests match `"type":"done","stopReason":"done"`
    // as an adjacent pair, so the run-scoped tag must not sit between them.
    broadcast({
      type: 'done', stopReason: result.stopReason, content: String(result.content ?? ''),
      steps: result.steps ?? fin?.step ?? 0, elapsedMs: fin?.elapsedMs ?? result.elapsedMs ?? null,
      toolCalls: fin?.toolCalls ?? 0, todos: fin?.todos ?? [],
      // Files the run created/edited (workspace-relative) — the page renders
      // a downloadable file card for any of them the diff card does not show.
      files: (result.changes ?? []).filter((c) => c?.action !== 'deleted').map((c) => c.path ?? c),
      sessionId,
    });
    // A finished plan-mode run proposes a plan: offer it as a card (Approve / Edit)
    // instead of plain text. The card stays pending until approved (one shot).
    if (runAgent.mode === 'plan' && result.stopReason === 'done' && String(result.content ?? '').trim()) {
      const plan = { id: `plan_${++planSeq}`, text: String(result.content), todos: [...(runAgent.state?.todos ?? [])], at: new Date().toISOString() };
      pendingPlans.set(plan.id, plan);
      broadcast({ type: 'plan', ...plan, sessionId });
    }
  };

  // Run an agent task from inside a command (/init, custom commands): same events as /api/send,
  // but the outer /api/command handler owns busy/abort. The run always belongs to
  // the session it started in — even if the user switches sessions while it runs,
  // its result is saved into that session (saveSessionAgent(sessionId)), never
  // into whichever session is active when it finishes.
  const runAgentInline = async (text, runAgent = activeAgent(), sessionId = activeSessionId) => {
    broadcast({ type: 'user', text, sessionId });
    startRun(text, sessionId);
    try {
      const result = await runAgent.run(text, {
        signal: runAborts.get(sessionId)?.signal, emit: makeEmit(runAgent, sessionId),
        onDelta: (delta, full) => broadcastLive({ type: 'assistant_delta', delta: String(delta ?? ''), text: String(full ?? ''), sessionId }),
      });
      // Persist before the done event: a listener reacting to it must see the
      // finished state on disk, not the pre-run snapshot.
      await saveSessionAgent(sessionId);
      broadcastDone(result, runAgent, sessionId);
      return result;
    } catch (err) {
      finishRun('error', sessionId);
      await saveSessionAgent(sessionId);
      throw err;
    }
  };

  // Commands print everything with console.log (ok/warn/fail/info/pages). Capture it during a
  // command run and send it to the page as command events, keeping a copy on the terminal too.
  // Tagged with the session the command ran in, like any other run event.
  const captureConsole = (sessionId = activeSessionId) => {
    const origLog = console.log;
    console.log = (...args) => {
      origLog(...args);
      const text = stripAnsi(args.map((a) => (typeof a === 'string' ? a : String(a ?? ''))).join(' '));
      if (text.trim()) broadcast({ type: 'command', text, sessionId });
    };
    return () => { console.log = origLog; };
  };

  const webUi = {
    agent,
    settings,
    provider: agent.provider,
    models: [],
    input: { isTTY: false },
    ui: { preview: 'smart', previewLines: 14, rtl: 'auto' },
    rl: {
      question: (prompt) => askWeb(String(prompt ?? ''), []).then((a) => (a ?? '')),
      // The web UI has no process to quit: /exit and /quit just say so.
      close: () => { broadcast({ type: 'info', text: 'الخروج غير متاح من واجهة الويب — أوقف العملية بـ Ctrl+C من الطرفية.' }); },
    },
    getModels: async ({ refresh = false } = {}) => {
      if (webUi.models.length && !refresh) return webUi.models;
      try {
        webUi.models = await webUi.provider.listModels();
      } catch (err) {
        console.log(`Could not load the model list: ${err?.message ?? err}`);
        webUi.models = [];
      }
      return webUi.models;
    },
    thinkingLabel: () => {
      const p = webUi.provider;
      if (p && 'thinkingLevel' in p) return ` (thinking: ${p.thinkingLevel ?? 'off'})`;
      if (p && 'reasoningLevel' in p) return ` (reasoning: ${p.reasoningLevel}, ${p.reasoningMode})`;
      return '';
    },
    confirm: async (description) => {
      const answer = await askWeb(`${description}\nاكتب "yes" للتأكيد.`, ['yes', 'no']);
      return String(answer ?? '').trim().toLowerCase() === 'yes';
    },
    printTodos: (todos = []) => {
      for (const t of todos) console.log(`      ${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◐' : '○'} ${t.content}`);
    },
    transcript: {
      lines: () => historyLines(),
      get size() { return history.length; },
      add: () => {},
      clear: () => { history.length = 0; broadcast({ type: 'clear', sessionId: activeSessionId }); },
    },
    lastPreviewLines: () => null, // the web UI has no file-preview state, so /last reports nothing yet
    runOnce: (text) => runAgentInline(text),
  };

  // Switch provider/model through the SAME /connect slash command the terminal
  // uses (same provider switch, same model pick, same config/connect.json save).
  // Shared by /api/connect (the header selector) and /api/settings (the default
  // model): there is exactly one provider-switching path.
  // Selecting opencode from the UI list: bring the local bridge up automatically
  // (the bridge also starts the local opencode service when needed). Once the
  // port answers, /connect talks to it like any other provider.
  const OPENCODE_BRIDGE_PORT = 28900;
  let opencodeBridge = null;
  const portOpen = (port) => new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
  });
  const ensureOpencodeBridge = async () => {
    if (await portOpen(OPENCODE_BRIDGE_PORT)) return true;
    if (!opencodeBridge || opencodeBridge.exitCode !== null) {
      const script = path.join(agent.guard.root, 'scripts', 'opencode-bridge.mjs');
      opencodeBridge = spawn(process.execPath, [script], { detached: true, stdio: 'ignore', windowsHide: true });
      opencodeBridge.unref();
      log('opencode: starting local bridge on port ' + OPENCODE_BRIDGE_PORT);
    }
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (await portOpen(OPENCODE_BRIDGE_PORT)) return true;
    }
    return false;
  };

  const switchProviderModel = async (target, modelArg) => {
    if (target === 'opencode' && !(await ensureOpencodeBridge())) {
      return { ok: false, status: 502, error: 'The local opencode bridge could not start on port ' + OPENCODE_BRIDGE_PORT + '.', provider: 'opencode' };
    }
    // Slash commands run against the ACTIVE session's agent (webUi.agent is
    // re-pointed here because /connect writes ui.agent.provider / ui.agent.model).
    const runAgent = activeAgent();
    webUi.agent = runAgent;
    const beforeModel = runAgent.model;
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => {
      origLog(...args);
      const text = stripAnsi(args.map((a) => (typeof a === 'string' ? a : String(a ?? ''))).join(' '));
      if (text.trim()) lines.push(text);
    };
    try {
      await runCommand(webUi, '/connect ' + target + (modelArg ? ' ' + modelArg : ''));
    } finally {
      console.log = origLog;
    }
    const nowProvider = webUi.provider.name ?? 'puter';
    const nowModel = runAgent.model;
    if (nowProvider !== target) {
      return { ok: false, status: 502, error: lines.filter(Boolean).join('\n') || `Could not switch to ${target}.`, provider: nowProvider, model: nowModel };
    }
    if (modelArg && nowModel !== modelArg && nowModel === beforeModel) {
      return { ok: false, status: 400, error: lines.filter(Boolean).join('\n') || `No model matches "${modelArg}".`, provider: nowProvider, model: nowModel };
    }
    broadcast({ type: 'model', provider: nowProvider, model: nowModel });
    // The provider switch is global (one provider object): every session's
    // agent follows it for its NEXT run. A run already in flight keeps the
    // provider object it started with (runAgentLoop captured it), so switching
    // the model mid-run never disturbs a running session.
    for (const a of sessionAgents.values()) a.provider = webUi.provider;
    await saveActiveSession(); // the model is part of the session state
    return { ok: true, provider: nowProvider, model: nowModel, models: await webUi.getModels(), output: lines.join('\n') };
  };

  // What the Settings window shows: current mode/model, the saved defaults, and
  // every durable permission rule (action + pattern + kind) with the legacy sets.
  const settingsPayload = () => {
    const ui = loadUiSettings(agent.guard.root);
    const sum = agent.approvals ? agent.approvals.summary() : { rules: [], always: [], never: [] };
    const a = activeAgent();
    return {
      mode: a.mode, model: a.model, provider: webUi.provider.name ?? 'puter',
      defaultMode: ui.defaultMode, defaultModel: ui.defaultModel,
      autoSaveWorkflows: ui.autoSaveWorkflows, autoSaveMemory: ui.autoSaveMemory,
      sandboxMode: ui.sandboxMode, sandboxAllowNet: ui.sandboxAllowNet,
      permissions: { rules: sum.rules ?? [], always: sum.always ?? [], never: sum.never ?? [] },
    };
  };

  async function readJson(req, maxLength = 1_000_000) {
    // Collect raw buffers: decoding chunk by chunk can split a multi-byte
    // character (Arabic text, base64 padding) across chunks and corrupt it.
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += b.length;
      if (size > maxLength) throw new Error('الجسم كبير جداً');
      chunks.push(b);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    return body ? JSON.parse(body) : {};
  }
  // ---- File upload (POST /api/upload): multipart/form-data, binary-safe ----
  // Files land in the current workspace (flat, no subdirectories): the name is
  // reduced to its basename, so "../x" can never escape the workspace; a name
  // that already exists is uniquified (name-1, name-2, ...). 10 MB per file,
  // 10 files max. The page sends the returned paths with the next message, so
  // the agent sees them in the task context.
  const MAX_UPLOAD_FILE = 10 * 1024 * 1024;
  const MAX_UPLOAD_FILES = 10;
  async function readRaw(req, limit) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limit) throw new Error('الجسم كبير جداً');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  function parseMultipart(body, boundary) {
    const first = Buffer.from('--' + boundary);
    if (!body.subarray(0, first.length).equals(first)) return [];
    const sep = Buffer.from('\r\n--' + boundary);
    const parts = [];
    let pos = first.length;
    while (true) {
      if (body[pos] === 13 && body[pos + 1] === 10) pos += 2; // CRLF after the boundary line
      const headEnd = body.indexOf(Buffer.from('\r\n\r\n'), pos);
      if (headEnd === -1) break;
      const head = body.subarray(pos, headEnd).toString('latin1');
      const next = body.indexOf(sep, headEnd + 4);
      if (next === -1) break;
      parts.push({ head, content: body.subarray(headEnd + 4, next) });
      pos = next + sep.length;
      if (body[pos] === 45 && body[pos + 1] === 45) break; // closing --boundary--
    }
    return parts;
  }
  // ---- Filenames in multipart headers ----
  // Browsers send a non-ASCII filename as raw UTF-8 bytes in the header
  // (or as RFC 5987 `filename*=UTF-8''...`). The header above is read as
  // latin1, so raw UTF-8 arrives mojibake ("التحليل" -> "Ø§Ù...") and that
  // wrong name was saved on disk and sent to the agent. Decode it back:
  // RFC 5987 first, then re-interpret the latin1 string as UTF-8 (up to
  // twice, for a name that was already double-encoded). A genuinely latin1
  // name is untouched: its bytes are not valid UTF-8, so the decode yields
  // U+FFFD and we keep the original.
  function decodeFilename(raw) {
    const m = raw.match(/^UTF-8''(.*)$/i);
    if (m) {
      try { return decodeURIComponent(m[1]); } catch { return raw; }
    }
    let s = raw;
    for (let i = 0; i < 2; i++) {
      // Only a string of latin1-range characters can be a latin1 decoding of
      // UTF-8 bytes. Once it holds real text (any char above U+00FF) stop:
      // re-encoding that as latin1 would truncate it (ا -> ', ل -> D).
      if ([...s].some((ch) => ch.codePointAt(0) > 0xFF)) break;
      const fixed = Buffer.from(s, 'latin1').toString('utf8');
      if (fixed === s || fixed.includes('\uFFFD')) break;
      s = fixed;
    }
    return s;
  }
  async function uniqueName(dir, name) {
    const ext = path.extname(name), stem = path.basename(name, ext);
    let candidate = name, n = 1;
    while (true) {
      try { await fs.access(path.join(dir, candidate)); candidate = `${stem}-${n++}${ext}`; }
      catch { return candidate; }
    }
  }
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const cookieOf = (req) => Object.fromEntries(String(req.headers.cookie ?? '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)]; }));
  const tokenOk = (given) => { const a = Buffer.from(String(given ?? '')); const b = Buffer.from(token); return a.length === b.length && crypto.timingSafeEqual(a, b); };
  const hostOk = (req) => { const h = String(req.headers.host ?? ''); return [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`].includes(h); };

  // Tool health, checked once at startup (the same checkTools /health runs live).
  const startupHealth = (() => {
    const tools = checkTools(agent.registry);
    return { checkedAt: new Date().toISOString(), ...summarizeHealth(tools), tools };
  })();

  // ---- Sessions: one active at a time, durable under .puter-agent/sessions/<id>/ ----
  // Switching saves the current conversation first, then loads the requested one, so
  // a task resumes where it left off (messages, ledger, todos, last checkpoint).
  // Sessions belong to a project: `workspace` is the current project folder, and
  // switching projects re-points the agent at the new folder (see /api/projects/switch).
  //
  // INDEPENDENT RUNS: every session owns its own Agent — its own conversation,
  // ledger, token usage and busy flag — so creating a session or switching
  // sessions never touches another session's run. The old design had ONE shared
  // agent plus one global `busy`: creating/switching while a run was going was
  // refused with 409, and removing that guard would have corrupted the run
  // (activate called agent.importState() over the running loop's messages, and
  // create called agent.reset()). The passed-in `agent` stays the primary one:
  // it serves the session that was active at startup, and the per-session
  // agents are built lazily with the same provider/registry/settings/guard/
  // permissions. They share the ApprovalManager (decisions are recorded once —
  // see agentFor) and the provider object (see switchProviderModel).
  let workspace = agent.guard.root;
  let activeSessionId = null;
  let activeSessionName = '';
  const sessionAgents = new Map(); // sessionId -> Agent (primary agent included once registered)
  // Diffs panel scope: the ledger snapshot at the start of the session's latest
  // request, and that run's id. Lets the panel show only this request's files.
  const diffBaseBySession = new Map(); // sessionId -> Map(path -> action)
  const diffRunBySession = new Map(); // sessionId -> run id
  const registerSessionAgent = (id, a) => {
    a._webSessionId = id;
    a.setAsker?.((question, options) => askWeb(question, options, id));
    sessionAgents.set(id, a);
    return a;
  };
  const agentFor = (id, rec) => {
    let a = sessionAgents.get(id);
    if (a) return a;
    // The constructor wraps permissions.onDecision (audit + its own ApprovalManager):
    // undo the wrap so a decision is recorded exactly once, by the primary
    // agent's manager, and point this agent at that shared manager.
    const prevOnDecision = permissions.onDecision;
    a = new Agent({ provider: agent.provider, registry: agent.registry, settings, guard: agent.guard, permissions, model: rec?.model ?? agent.model, mode: rec?.mode ?? 'ask', computerBackend: agent.computerBackend });
    permissions.onDecision = prevOnDecision;
    a.approvals = agent.approvals;
    if (rec) a.importState(rec);
    return registerSessionAgent(id, a);
  };
  const activeAgent = () => sessionAgents.get(activeSessionId) ?? agent;
  const isBusy = (id) => sessionAgents.get(id)?.busy ?? false;
  // Busy the way the old single `busy` flag meant it: an agent run in flight
  // OR a /api/send, /api/command or /api/plan/approve handler for this session
  // still running. /api/command holds it for its whole duration — a bare `/`
  // waits on the menu ask with NO agent run going, so checking agent.busy
  // alone would let a second command slip in while the menu waits.
  const isSessionBusy = (id) => isBusy(id) || runAborts.has(id);
  const anyBusy = () => [...sessionAgents.values()].some((a) => a.busy) || runAborts.size > 0;
  // The chat log a (re)connecting page renders for the active session: user and
  // assistant text only (tool calls are not replayed as bubbles). A user
  // message carrying image parts (content array) keeps its text AND its
  // images, so sent pictures are still there after switching sessions or
  // reloading the page.
  // The stored user text is what the MODEL saw: the typed message plus
  // @-mention file blocks and the advisory task frame / checklist / memory
  // notes. Cut those appended blocks off for display, so a replayed bubble
  // shows only what the user typed.
  const displayUserText = (text) => {
    let t = String(text ?? '');
    for (const marker of ['\n\n[Attached by @-mention]\n', '\n\n[task frame: ', '\n[parts of this request: ', '\n[Already done before: ', '\n[From memory, by meaning / ']) {
      const i = t.indexOf(marker);
      if (i !== -1) t = t.slice(0, i);
    }
    return t.trim();
  };
  const messageImages = (content) => Array.isArray(content)
    ? content.filter((p) => p?.type === 'image_url' && typeof p.image_url?.url === 'string').map((p) => p.image_url.url)
    : [];
  // A send_media tool message -> the media bubble the page rendered live. The
  // stored tool result is the small JSON object returned by tools/send-media.js.
  const mediaFromToolResult = (call, content) => {
    let parsed = null;
    try { parsed = JSON.parse(String(content ?? '')); } catch { return null; }
    if (!parsed || parsed.ok === false) return null;
    const r = parsed.result ?? parsed;
    if (!r || typeof r !== 'object') return null;
    const args = call?.args ?? {};
    const rel = typeof r.path === 'string' && r.path ? r.path : (typeof args.path === 'string' ? args.path : '');
    if (!rel) return null;
    return {
      role: 'media',
      path: rel,
      url: typeof r.url === 'string' && r.url ? r.url : '/api/file?path=' + encodeURIComponent(rel),
      kind: typeof r.kind === 'string' && r.kind ? r.kind : 'file',
      name: typeof r.name === 'string' && r.name ? r.name : rel.split('/').pop() || rel,
      caption: typeof r.caption === 'string' ? r.caption : (typeof args.caption === 'string' ? args.caption : ''),
    };
  };
  const mapSessionMessages = (messages) => {
    const calls = new Map(); // tool_call_id -> { name, args } (Chat Completions + Responses history)
    const out = [];
    for (const m of messages ?? []) {
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'assistant') {
        for (const c of m.tool_calls ?? []) {
          let args = {};
          try { args = JSON.parse(c.function?.arguments ?? '{}'); } catch { /* keep {} */ }
          calls.set(c.id, { name: c.function?.name ?? c.name, args });
        }
        if (Array.isArray(m.openaiResponseOutput)) {
          for (const item of m.openaiResponseOutput) {
            if (item?.type !== 'function_call' || !item.call_id) continue;
            let args = {};
            try { args = JSON.parse(item.arguments ?? '{}'); } catch { /* keep {} */ }
            calls.set(item.call_id, { name: item.name ?? item.function?.name, args });
          }
        }
      }
      if (m.role === 'tool') {
        const call = calls.get(m.tool_call_id);
        if (call?.name === 'send_media') {
          const media = mediaFromToolResult(call, m.content);
          if (media) { out.push(media); continue; }
        }
        if (typeof m.content === 'string' && m.content.trim()) out.push({ role: m.role, content: m.content });
        continue;
      }
      if (typeof m.content === 'string') {
        if (!m.content.trim()) continue;
        out.push({ role: m.role, content: m.role === 'user' ? displayUserText(m.content) : m.content });
        continue;
      }
      if (m.role !== 'user') continue;
      const text = Array.isArray(m.content) ? displayUserText(m.content.filter((p) => p?.type === 'text').map((p) => String(p.text ?? '')).join('\n')) : '';
      const images = messageImages(m.content);
      if (!text && !images.length) continue;
      out.push(images.length ? { role: 'user', content: text, images } : { role: 'user', content: text });
    }
    return out;
  };
  const sessionMessages = (a) => mapSessionMessages(a.messages.slice(1));
  // Markdown transcript for the sidebar's export button (Claude Code web's
  // "share" equivalent, kept local): text plus attached images as data URLs.
  const markdownOfMessages = (messages) => {
    const out = [];
    for (const m of messages ?? []) {
      if (m.role === 'media') {
        const url = String(m.url ?? '');
        if (!url) continue;
        const caption = String(m.caption ?? '').trim();
        const name = String(m.name ?? '').replace(/[\[\]\r\n]/g, ' ').trim() || 'مرفق';
        out.push(`## الوكيل\n\n${caption ? caption + '\n\n' : ''}${m.kind === 'image' ? `![${name}](${url})` : `[${name}](${url})`}`);
        continue;
      }
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const text = String(m.content ?? '').trim();
      const imgs = Array.isArray(m.images) ? m.images : [];
      if (!text && !imgs.length) continue;
      out.push(`## ${m.role === 'user' ? 'المستخدم' : 'الوكيل'}\n\n${text}`);
      for (const url of imgs) out.push(`![صورة مرفقة](${url})`);
    }
    return out.join('\n\n');
  };
  const sessionEvent = (id, name, a) => ({ type: 'session', id, name, running: a.busy, messages: sessionMessages(a) });
  // Persist ONE session's agent state. A busy agent is skipped: its run saves
  // its own session when it finishes (see /api/send, runAgentInline), so a
  // switch mid-run never snapshots a half-finished conversation over the run.
  const saveSessionAgent = async (id) => {
    const a = sessionAgents.get(id);
    if (!id || !a || a.busy) return null;
    try {
      const meta = await saveSessionState(workspace, id, a.exportState());
      if (meta && id === activeSessionId) activeSessionName = meta.name;
      return meta;
    } catch {
      return null;
    }
  };
  const saveActiveSession = () => saveSessionAgent(activeSessionId);
  const activateSessionRecord = async (rec) => {
    // The agent is imported from disk ONLY when it is first built (agentFor):
    // a cached agent's in-memory state is always at least as new as the disk
    // record (its run saves it when it finishes), so importing here would
    // overwrite a just-finished run's results with the stale pre-run snapshot.
    const a = agentFor(rec.id, rec);
    a.sessionId = rec.id;
    activeSessionId = rec.id;
    activeSessionName = rec.name;
    webUi.agent = a;
    // The foreground session's mode governs the shared approval profile.
    a.applyModePermissions();
    broadcast(sessionEvent(rec.id, rec.name, a));
  };
  // On startup, resume the most recently used active session. With none yet, migrate
  // the legacy single session.json once (so an existing conversation is not lost),
  // otherwise start with a fresh empty session. Runs again after a project switch,
  // with the new project's folder, so each project keeps its own sessions.
  const initSessions = async (ws) => {
    const { active } = await listSessions(ws);
    if (active.length) {
      const rec = await readSession(ws, active[0].id);
      if (rec) {
        // The startup session runs on the primary (passed-in) agent: no second
        // agent is built for it. Later sessions get their own agent on demand.
        registerSessionAgent(rec.id, agent);
        agent.importState(rec);
        agent.sessionId = rec.id;
        activeSessionId = rec.id;
        activeSessionName = rec.name;
        webUi.agent = agent;
        broadcast(sessionEvent(rec.id, rec.name, agent));
        return;
      }
    }
    const legacy = await loadSession(ws).catch(() => null);
    const meta = await createSession(ws, { state: legacy ?? {} });
    if (legacy) agent.importState(legacy);
    agent.sessionId = meta.id;
    activeSessionId = meta.id;
    activeSessionName = meta.name;
    registerSessionAgent(meta.id, agent);
  };
  await initSessions(workspace);

  // ---- Projects: the allowed workspace folders, the current one, switching ----
  // The allowlist comes from settings.projects (roots and/or base); the current
  // workspace is always allowed. Validation happens before anything changes, so
  // a bad path answers 400 and leaves the agent exactly where it was.
  const currentProjectInfo = () => readProjectInfo(workspace, { withAgentsMd: true });
  const switchProject = async (target) => {
    const checked = resolveProject(settings, workspace, target);
    if (!checked.ok) return { ok: false, error: checked.error };
    if (checked.path === workspace) return { ok: true, project: currentProjectInfo() };
    await saveActiveSession(); // saves into the OLD project's folder (workspace still points there)
    agent.setWorkspace(checked.path); // re-points guard, hooks, audit, history, approvals; resets the conversation
    // Sessions (and their agents) belong to the old project: drop the cached
    // agents and live-run records so the new project's sessions start clean.
    // The project switch itself is refused while ANY session runs (see the route).
    sessionAgents.clear();
    currentRuns.clear();
    runAborts.clear();
    workspace = checked.path;
    await initSessions(workspace); // resumes/creates the new project's session (broadcasts a session event)
    const project = currentProjectInfo();
    broadcast({ type: 'project', project });
    return { ok: true, project };
  };

  // ---- Session diffs: before/after for files the agent changed ----
  // The changed files come from the session ledger (what the agent's tools did)
  // plus this session's run history; the "before" comes from git or the newest
  // checkpoint (see core/diff.js). Every path is resolved through the guard, so
  // a ".." or a symlink can never smuggle in a file outside the workspace.
  const toPosixRel = (p) => p.split(path.sep).join('/');
  const resolveWorkspaceRel = (input) => {
    try {
      const r = agent.guard.resolve(input);
      if (!r.inside) return { ok: false, error: 'المسار خارج مساحة العمل.' };
      const rel = toPosixRel(path.relative(agent.guard.root, r.real));
      if (!rel || rel === '.') return { ok: false, error: 'ليس مسار ملف.' };
      return { ok: true, rel };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  };
  const changedFilesOfSession = async () => {
    const seen = new Map(); // rel -> last ledger action (or null when only in run history)
    const addPath = (p, action) => {
      const r = resolveWorkspaceRel(p);
      if (!r.ok) return;
      if (!seen.has(r.rel)) seen.set(r.rel, action ?? null);
      else if (action && !seen.get(r.rel)) seen.set(r.rel, action);
    };
    // Only what the current request changed: the ledger minus the snapshot
    // taken when this run started (a path counts when it is new or its
    // action changed since then), plus this run's own history entry.
    const base = activeSessionId ? diffBaseBySession.get(activeSessionId) : null;
    for (const [p, action] of activeAgent().ledger?.changes ?? []) {
      if (base && base.get(p) === action) continue;
      addPath(p, action);
    }
    const runId = activeSessionId ? diffRunBySession.get(activeSessionId) : null;
    if (activeAgent().runHistory && activeSessionId && runId) {
      const runs = await activeAgent().runHistory.list(200, { sessionId: activeSessionId }).catch(() => []);
      for (const r of runs) if (r.id === runId) for (const f of r.filesChanged ?? []) addPath(f, null);
    }
    return [...seen.entries()].map(([rel, action]) => ({ rel, action }));
  };
  // Full detail for one file, or null when the path is a directory, not a file.
  const diffDetail = async (rel) => {
    const before = await resolveBefore(workspace, rel);
    const after = await readAfter(workspace, rel);
    if (after.isDirectory) return null;
    const decisions = await readDecisions(workspace);
    const decision = decisions[activeSessionId ?? 'default']?.[rel]?.decision ?? null;
    const status = diffStatus(before, after);
    const binary = (before.before ?? '').includes('\0') || after.binary;
    const tooLarge = (before.before?.length ?? 0) + (after.content?.length ?? 0) > MAX_DIFF_BYTES;
    let lines = [];
    let added = null;
    let removed = null;
    let truncated = false;
    if (before.before !== null && !binary && !tooLarge) {
      const d = computeDiff(before.before, after.exists ? after.content : '');
      added = d.added;
      removed = d.removed;
      lines = d.lines;
      if (lines.length > MAX_DIFF_LINES) {
        lines = lines.slice(0, MAX_DIFF_LINES);
        truncated = true;
      }
    }
    return {
      file: rel, source: before.source, checkpointId: before.checkpointId ?? null,
      status, decision, revertible: isRevertible(before, after),
      binary, tooLarge, truncated, added, removed, lines,
      note: before.source === 'none'
        ? 'لا يوجد نسخة "قبل" لهذا الملف — لا يمكن مراجعة التغيير أو التراجع عنه.'
        : null,
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostOk(req)) { res.writeHead(403); res.end('مضيف ممنوع'); return; }
      const url = new URL(req.url, `http://${req.headers.host}`);
      // Entry: ?token=... sets an HttpOnly cookie and redirects to a clean URL.
      if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
        if (!tokenOk(url.searchParams.get('token'))) { res.writeHead(403); res.end('رمز غير صالح'); return; }
        res.writeHead(302, { 'set-cookie': `puter_token=${token}; HttpOnly; SameSite=Strict; Path=/`, location: '/' });
        res.end();
        return;
      }
      if (!tokenOk(cookieOf(req).puter_token) && !tokenOk(req.headers['x-puter-token'])) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('افتح الرابط الكامل الذي ظهر في الطرفية (يحتوي على ?token=...).');
        return;
      }
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && !hostOk({ headers: { host: new URL(origin).host } })) { json(res, 403, { error: 'مصدر غير مسموح' }); return; }
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'" });
        res.end(PAGE);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': ok\n\n');
        for (const ev of history) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'busy', value: isSessionBusy(activeSessionId), sessionId: activeSessionId })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'running', sessions: [...currentRuns.keys()] })}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/shot') {
        // Serves ONLY a screenshot the agent saved under <workspace>/.puter-screens/
        // (screen_capture writes there). The path must stay inside that folder and
        // end in .png — anything else (traversal, other files, other extensions) is 404.
        const rel = url.searchParams.get('path') ?? '';
        const clean = rel.replace(/\\/g, '/');
        if (!clean.startsWith('.puter-screens/') || !clean.endsWith('.png') || clean.includes('..')) { json(res, 404, { error: 'غير موجود' }); return; }
        const file = path.join(workspace, '.puter-screens', clean.slice('.puter-screens/'.length));
        if (path.dirname(file) !== path.join(workspace, '.puter-screens')) { json(res, 404, { error: 'غير موجود' }); return; }
        let png;
        try { png = await fs.readFile(file); } catch { json(res, 404, { error: 'غير موجود' }); return; }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(png);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/file') {
        // Download a file the agent created or edited, for the chat's file
        // cards and diff download buttons. Workspace-relative only: the
        // guard resolves the path, so ".." or a symlink can never smuggle
        // in a file outside the workspace (same check as /api/diff).
        const r = resolveWorkspaceRel(url.searchParams.get('path') ?? '');
        if (!r.ok) { json(res, 400, { error: r.error }); return; }
        const file = path.join(workspace, r.rel);
        let st;
        try { st = await fs.stat(file); } catch { json(res, 404, { error: 'غير موجود' }); return; }
        if (!st.isFile()) { json(res, 404, { error: 'ليس ملفاً.' }); return; }
        if (st.size > 50 * 1024 * 1024) { json(res, 413, { error: 'الملف كبير جداً للتنزيل.' }); return; }
        const base = path.basename(r.rel);
        const ascii = base.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'file';
        const ext = path.extname(r.rel).toLowerCase();
        const types = { '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.json': 'application/json', '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.heic': 'image/heic', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.weba': 'audio/webm', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg', '.mkv': 'video/x-matroska' };
        const type = types[ext] ?? 'application/octet-stream';
        // Images and media are also shown inline (chat thumbnails, video/audio
        // players); everything else downloads. An explicit download link still
        // downloads because it carries the download attribute. SVG stays
        // attachment: opened as a document it could run script, while <img>
        // thumbnails render it fine regardless of the disposition.
        const inline = (type.startsWith('image/') && ext !== '.svg') || type.startsWith('audio/') || type.startsWith('video/');
        let data;
        try { data = await fs.readFile(file); } catch { json(res, 404, { error: 'غير موجود' }); return; }
        res.writeHead(200, {
          'content-type': type,
          'content-length': data.length,
          // RFC 5987 for non-ASCII names (Arabic filenames download with the
          // right name); the plain filename is the ASCII fallback.
          'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`,
          'cache-control': 'no-store',
        });
        res.end(data);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/files') {
        // Workspace browser (the Files tab in the review rail): one directory
        // at a time, directories first. Paths resolve through the guard, so a
        // ".." or a symlink can never leave the workspace. Internal/heavy
        // folders are hidden; an empty path lists the project root.
        const raw = String(url.searchParams.get('path') ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        let rel = '', dir = workspace;
        if (raw) {
          const r = resolveWorkspaceRel(raw);
          if (!r.ok) { json(res, 400, { error: r.error }); return; }
          rel = r.rel; dir = path.join(workspace, r.rel);
        }
        let st;
        try { st = await fs.stat(dir); } catch { json(res, 404, { error: 'غير موجود' }); return; }
        if (!st.isDirectory()) { json(res, 400, { error: 'ليس مجلداً.' }); return; }
        let dirents;
        try { dirents = await fs.readdir(dir, { withFileTypes: true }); } catch { json(res, 500, { error: 'تعذّر قراءة المجلد.' }); return; }
        const HIDDEN = new Set(['.git', 'node_modules', '.puter-agent', '.puter-screens']);
        const entries = [];
        for (const e of dirents) {
          if (HIDDEN.has(e.name)) continue;
          let size = null, mtime = null;
          try { const s = await fs.stat(path.join(dir, e.name)); size = s.size; mtime = s.mtime.toISOString(); } catch { /* raced with a delete */ }
          entries.push({ name: e.name, path: rel ? `${rel}/${e.name}` : e.name, dir: e.isDirectory(), size, mtime });
        }
        entries.sort((a, b) => a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.dir ? -1 : 1);
        json(res, 200, { path: rel, entries: entries.slice(0, 500), truncated: entries.length > 500 });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        const ct = String(req.headers['content-type'] ?? '');
        const bm = ct.match(/multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
        if (!bm) { json(res, 400, { error: 'صيغة الرفع غير صحيحة (المتوقع multipart/form-data).' }); return; }
        let body;
        try { body = await readRaw(req, (MAX_UPLOAD_FILE + 1024) * MAX_UPLOAD_FILES); }
        catch { json(res, 413, { error: 'الرفع كبير جداً (10 ميغابايت لكل ملف، 10 ملفات كحد أقصى).' }); return; }
        const parts = parseMultipart(body, (bm[1] ?? bm[2]).trim());
        const files = [];
        for (const part of parts) {
          const fm = part.head.match(/filename\*?=(?:"([^"]*)"|([^;\r\n]*))/i);
          const raw = (fm?.[1] ?? fm?.[2] ?? '').trim();
          if (!raw) continue; // a plain form field, not a file
          const name = path.basename(decodeFilename(raw).replace(/\\/g, '/'));
          if (!name || name === '.' || name === '..' || name.includes('\0')) { json(res, 400, { error: 'اسم ملف غير صالح.' }); return; }
          if (part.content.length > MAX_UPLOAD_FILE) { json(res, 413, { error: `"${name}" is over the 10 MB limit.` }); return; }
          if (files.length >= MAX_UPLOAD_FILES) { json(res, 413, { error: 'ملفات كثيرة جداً (الحد 10).' }); return; }
          const finalName = await uniqueName(workspace, name);
          await fs.writeFile(path.join(workspace, finalName), part.content);
          files.push({ name: finalName, path: finalName, bytes: part.content.length });
        }
        if (!files.length) { json(res, 400, { error: 'لا توجد ملفات في الرفع.' }); return; }
        json(res, 200, { ok: true, files });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/send') {
        // Images ride along as data URLs: allow up to 4 × ~6 MB of base64 text
        // on this route only (other routes keep the 1 MB limit).
        const { text, images } = await readJson(req, 32 * 1024 * 1024);
        if (typeof text !== 'string' || !text.trim()) { json(res, 400, { error: 'الرسالة فارغة.' }); return; }
        // The run starts in the ACTIVE session's agent and stays there even if
        // the user switches sessions while it runs (see the finally: it saves
        // sessionId, not "the active session"). Another session may already be
        // running — that never blocks this one.
        const runAgent = activeAgent();
        const sessionId = activeSessionId;
        if (runAgent.busy) {
          // Images cannot be injected into a running loop: the model calls are
          // already built. Refuse instead of silently queueing the text and
          // dropping the pictures — the client restores the whole message
          // (text + attachment chips) with a Retry button.
          const hasImages = Array.isArray(images) && images.some((p) => p && p.type === 'image_url' && typeof p.image_url?.url === 'string');
          if (hasImages) { json(res, 409, { error: 'لا يمكن إرسال صور أثناء تشغيل المهمة. انتظر حتى تنتهي ثم أعد إرسال الرسالة.' }); return; }
          // Note while running: queue it for the running loop (liveNotes in
          // core/agent-loop.js) instead of refusing with 409 — the loop
          // injects it at the next step boundary without stopping the run.
          // The user bubble is broadcast so the note shows in the log at once.
          // liveNotes is ONE global queue, so a note is only queued when this
          // is the only run going: queued while two sessions run, it could be
          // injected into the other session's loop instead.
          if (currentRuns.size !== 1) { json(res, 409, { error: 'جلسة أخرى ما زالت تعمل. انتظر حتى تنتهي، ثم أرسل الملاحظة.' }); return; }
          if (!liveNotes.add(text.trim())) { json(res, 409, { error: 'ملاحظات كثيرة في الانتظار للمهمة الجارية. انتظر حتى تنتهي.' }); return; }
          broadcast({ type: 'user', text: text.trim(), sessionId });
          json(res, 202, { ok: true, queued: true });
          return;
        }
        // A command for this session (e.g. a bare `/` waiting on the menu ask)
        // is still in flight with no run going: refuse rather than starting a
        // run underneath it.
        if (runAborts.has(sessionId)) { json(res, 409, { error: 'الوكيل ما زال يعمل. انتظر حتى ينتهي.' }); return; }
        liveNotes.clear(); // a new run starts clean: drop stale notes from a previous run
        clearStop(); // a new message from the user is a new instruction (the stop FILE, if present, still blocks)
        const abort = new AbortController();
        runAborts.set(sessionId, abort);
        setBusy(true, sessionId);
        // Image parts attached to this message (data-URL image_url parts only).
        const IMAGE_MIME = /^data:image\/(?:png|jpe?g|gif|webp);base64,/;
        const imageParts = (Array.isArray(images) ? images : [])
          .filter((p) => p && p.type === 'image_url' && typeof p.image_url?.url === 'string' && IMAGE_MIME.test(p.image_url.url))
          .slice(0, 4);
        const imageUrls = imageParts.map((p) => p.image_url.url);
        broadcast({ type: 'user', text, sessionId, images: imageUrls });
        startRun(text, sessionId);
        json(res, 202, { ok: true });
        try {
          const result = await runAgent.run(text, {
            signal: abort.signal, emit: makeEmit(runAgent, sessionId), images: imageParts,
            onDelta: (delta, full) => broadcastLive({ type: 'assistant_delta', delta: String(delta ?? ''), text: String(full ?? ''), sessionId }),
          });
          // Persist before the done event, like runAgentInline: a listener
          // reacting to it must see the finished state on disk, not the
          // pre-run snapshot.
          await saveSessionAgent(sessionId);
          broadcastDone(result, runAgent, sessionId);
        } catch (err) {
          finishRun(abort?.signal?.aborted ? 'cancelled' : 'error', sessionId);
          // Persist before the cancelled/error notice, for the same reason:
          // once the run's terminal signal is out, its state must be durable.
          await saveSessionAgent(sessionId);
          broadcast({ type: abort.signal.aborted ? 'info' : 'error', text: 'أُلغيت', message: String(err?.message ?? err), sessionId });
        } finally {
          // No save here on purpose: each path above saves exactly once
          // before its terminal signal, so busy:false (the last event) means
          // the run is fully settled — nothing can still be writing when a
          // listener reacts to it. (A save in finally raced test cleanup
          // with ENOTEMPTY: the 'stopped' event fires before the run
          // unwinds, and runningSessions clears in finishRun too.)
          runAborts.delete(sessionId);
          setBusy(false, sessionId);
          setBusy(false, sessionId);
          liveNotes.clear(); // notes for the finished run must not leak into the next one
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/models') {
        json(res, 200, {
          provider: webUi.provider.name ?? 'puter',
          model: activeAgent().model,
          providers: PROVIDER_NAMES,
          models: await webUi.getModels(),
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/connect') {
        // The model selector in the header. This is NOT a second provider-switching
        // path: it runs the SAME /connect slash command the terminal uses (same
        // provider switch, same model pick, same config/connect.json save) through
        // runCommand with the same webUi — the page is only a different way of
        // typing "/connect <provider> <model>". The command's console output is
        // captured (not broadcast as chat lines) and returned on failure.
        const { provider, model } = await readJson(req).catch(() => ({}));
        const target = typeof provider === 'string' ? provider.toLowerCase() : '';
        if (!PROVIDER_NAMES.includes(target)) { json(res, 400, { error: `مزود غير معروف "${provider ?? ''}". المتاح: ${PROVIDER_NAMES.join(', ')}` }); return; }
        // Switching the model is per active session: a run in another session
        // never blocks it (its agent keeps its own model; see switchProviderModel).
        if (isSessionBusy(activeSessionId)) { json(res, 409, { error: 'الوكيل ما زال يعمل. انتظر حتى ينتهي.' }); return; }
        const switched = await switchProviderModel(target, typeof model === 'string' ? model.trim() : '');
        if (!switched.ok) { json(res, switched.status, { error: switched.error, provider: switched.provider, model: switched.model }); return; }
        json(res, 200, { ok: true, provider: switched.provider, model: switched.model, models: switched.models, output: switched.output });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/mode') {
        const { mode } = await readJson(req).catch(() => ({}));
        try {
          activeAgent().setMode(mode);
        } catch (err) {
          json(res, 400, { error: String(err?.message ?? err) });
          return;
        }
        broadcast({ type: 'mode', mode: activeAgent().mode });
        await saveActiveSession(); // the mode is part of the session state, so it is restored with it
        json(res, 200, { ok: true, mode: activeAgent().mode });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/plan/approve') {
        const { id, text, mode } = await readJson(req).catch(() => ({}));
        const plan = pendingPlans.get(id);
        if (!plan) { json(res, 404, { error: 'لا توجد خطة معلقة كهذه.' }); return; }
        // The plan executes in the ACTIVE session: a run in another session
        // never blocks it.
        const runAgent = activeAgent();
        const sessionId = activeSessionId;
        if (isSessionBusy(sessionId)) { json(res, 409, { error: 'الوكيل ما زال يعمل. انتظر حتى ينتهي.' }); return; }
        const approvedText = typeof text === 'string' && text.trim() ? text.trim() : plan.text;
        const execMode = mode === 'auto' ? 'auto' : 'ask';
        pendingPlans.delete(id); // one shot: an approved plan cannot be approved twice
        broadcast({ type: 'plan_resolved', id });
        runAgent.setMode(execMode); // approval switches out of plan mode and executes the plan
        broadcast({ type: 'mode', mode: runAgent.mode });
        clearStop();
        const abort = new AbortController();
        runAborts.set(sessionId, abort);
        setBusy(true, sessionId);
        json(res, 202, { ok: true, mode: runAgent.mode });
        try {
          await runAgentInline(`Execute this approved plan:\n\n${approvedText}`, runAgent, sessionId);
        } catch (err) {
          finishRun('error', sessionId);
          broadcast({ type: 'error', message: String(err?.message ?? err), sessionId });
        } finally {
          runAborts.delete(sessionId);
          await saveSessionAgent(sessionId);
          setBusy(false, sessionId);
          liveNotes.clear(); // same leak guard as /api/send: notes queued during this run end here
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/approve') {
        const { id, answer } = await readJson(req);
        const entry = approvals.get(id);
        if (!entry) { json(res, 404, { error: 'لا يوجد طلب موافقة معلق كهذا.' }); return; }
        if (!['once', 'always', 'no', 'never', 'cancel'].includes(answer)) { json(res, 400, { error: 'إجابة غير صالحة.' }); return; }
        approvals.delete(id);
        broadcast({ type: 'approval_resolved', id, answer });
        if (answer === 'cancel') {
          // Abort exactly the run this approval belongs to (its tagged
          // session), and remember it so Permissions' onCancel — which fires
          // right after the prompt resolves — aborts the same run, not
          // whichever session is active by then.
          pendingCancelSession = entry.sessionId;
          runAborts.get(entry.sessionId)?.abort();
        }
        entry.resolve(answer);
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/answer') {
        const { id, answer } = await readJson(req);
        const entry = asks.get(id);
        if (!entry) { json(res, 404, { error: 'لا يوجد سؤال كهذا.' }); return; }
        asks.delete(id);
        entry.resolve(String(answer ?? ''));
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const a = activeAgent();
        const cur = currentRuns.get(activeSessionId);
        json(res, 200, {
          busy: isSessionBusy(activeSessionId), model: a.model, provider: webUi.provider.name ?? 'puter', mode: a.mode,
          plans: [...pendingPlans.values()],
          project: (() => { const { agentsMd: _ignored, ...info } = currentProjectInfo(); return info; })(),
          session: activeSessionId ? { id: activeSessionId, name: activeSessionName } : null,
          current: cur ? publicRun(cur) : null,
          runningSessions: [...currentRuns.keys()],
          last: runHistory[0] ?? null, runs: runHistory, todos: a.state?.todos ?? [],
          cost: a.sessionCost ? a.sessionCost() : null,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/batch') {
        json(res, 200, { batches: await listBatches(workspace) });
        return;
      }
      {
        const batchMatch = req.method === 'GET' ? url.pathname.match(/^\/api\/batch\/([A-Za-z0-9_.-]+)$/) : null;
        if (batchMatch) {
          const batch = await getBatch(workspace, batchMatch[1]);
          if (!batch) { json(res, 404, { error: 'لا توجد دفعة كهذه.' }); return; }
          json(res, 200, { batch });
          return;
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/projects') {
        json(res, 200, { current: workspace, projects: listProjects(settings, workspace) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/projects/current') {
        json(res, 200, { project: currentProjectInfo() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/projects/switch') {
        // A project switch re-points the guard every session agent shares, so
        // it waits until NO session has a run going (unlike session switches,
        // which never wait).
        if (anyBusy()) { json(res, 409, { error: 'الوكيل ما زال يعمل. انتظر حتى ينتهي.' }); return; }
        const { path: target } = await readJson(req).catch(() => ({}));
        const result = await switchProject(target);
        if (!result.ok) { json(res, 400, { error: result.error }); return; }
        json(res, 200, { project: result.project });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/history') {
        const n = Math.min(200, Math.max(1, Number(url.searchParams.get('n')) || 20));
        const sessionId = url.searchParams.get('session') || undefined;
        const runs = agent.runHistory ? await agent.runHistory.list(n, { sessionId }) : [];
        json(res, 200, { runs });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/diffs') {
        const files = await changedFilesOfSession();
        const items = [];
        for (const { rel, action } of files) {
          const detail = await diffDetail(rel);
          if (!detail) continue; // a directory, not a file
          const { lines: _lines, ...summary } = detail;
          items.push({ ...summary, action });
        }
        json(res, 200, { files: items });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/diff') {
        const file = url.searchParams.get('file');
        if (!file) { json(res, 400, { error: 'المعامل ?file=... مفقود.' }); return; }
        const r = resolveWorkspaceRel(file);
        if (!r.ok) { json(res, 400, { error: r.error }); return; }
        const detail = await diffDetail(r.rel);
        if (!detail) { json(res, 404, { error: 'ليس ملفاً.' }); return; }
        json(res, 200, detail);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/diff/revert') {
        const { file } = await readJson(req).catch(() => ({}));
        const r = resolveWorkspaceRel(file);
        if (!r.ok) { json(res, 400, { error: r.error }); return; }
        // Reverting touches the active session's files: only that session's run blocks it.
        if (isSessionBusy(activeSessionId)) { json(res, 409, { error: 'الوكيل ما زال يعمل. انتظر حتى ينتهي.' }); return; }
        const result = await revertFile(workspace, r.rel);
        if (!result.ok) { json(res, 409, { error: result.error }); return; }
        await recordDecision(workspace, activeSessionId, r.rel, 'reverted');
        json(res, 200, { ok: true, file: r.rel, ...result });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/diff/accept') {
        const { file } = await readJson(req).catch(() => ({}));
        const r = resolveWorkspaceRel(file);
        if (!r.ok) { json(res, 400, { error: r.error }); return; }
        await recordDecision(workspace, activeSessionId, r.rel, 'accepted');
        json(res, 200, { ok: true, file: r.rel, decision: 'accepted' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        const { active, archived } = await listSessions(workspace);
        // `running` drives the sidebar dot: which sessions have a run going
        // right now, including ones the user is not looking at.
        const withRunning = (list) => list.map((s) => ({ ...s, running: isBusy(s.id) }));
        json(res, 200, { active: withRunning(active), archived: withRunning(archived), activeId: activeSessionId, runningSessions: [...currentRuns.keys()] });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions') {
        // Creating a session NEVER waits for a run and never cancels one: the
        // new session gets its own fresh agent, and the old session's agent —
        // running or not — is untouched. (Was: 409 while busy, plus
        // agent.reset() on the one shared agent, which wiped the running run's
        // conversation.)
        const { name } = await readJson(req).catch(() => ({}));
        if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 100)) { json(res, 400, { error: 'الاسم يجب أن يكون من 1 إلى 100 حرف.' }); return; }
        await saveActiveSession(); // skipped while the active agent is busy — its run saves its own session when it finishes
        const meta = await createSession(workspace, { name });
        const a = agentFor(meta.id);
        a.sessionId = meta.id;
        activeSessionId = meta.id;
        activeSessionName = meta.name;
        webUi.agent = a;
        a.applyModePermissions();
        broadcast(sessionEvent(meta.id, meta.name, a));
        json(res, 201, { session: meta, activeId: meta.id });
        return;
      }
      const exportMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
      if (exportMatch && req.method === 'GET') {
        // Download the conversation as Markdown. The active session is taken
        // from its live agent (fresher than disk); any other from its saved
        // record. Images travel inline as data URLs, so the file is complete.
        const id = decodeURIComponent(exportMatch[1]);
        let name = '', messages;
        if (id === activeSessionId) {
          name = activeSessionName;
          messages = sessionMessages(activeAgent());
        } else {
          const rec = await readSession(workspace, id);
          if (!rec) { json(res, 404, { error: 'لا توجد هذه الجلسة.' }); return; }
          name = rec.name;
          messages = mapSessionMessages(rec.messages);
        }
        const title = name || 'جلسة';
        const md = [
          `# ${title}`,
          '',
          `> puter agent · ${new Date().toISOString()}`,
          '',
          '---',
          '',
          markdownOfMessages(messages),
          '',
        ].join('\n');
        const file = title.replace(/[\\/:*?"<>|\u0000-\u001F]+/g, '-').trim().slice(0, 80) + '.md';
        const ascii = 'session-' + id.replace(/[^A-Za-z0-9_-]/g, '_') + '.md';
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file)}`,
          'cache-control': 'no-store',
        });
        res.end(md);
        return;
      }
      const forkMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(fork|merge|discard)$/);
      if (forkMatch && req.method === 'POST') {
        const id = decodeURIComponent(forkMatch[1]);
        const action = forkMatch[2];
        const body = await readJson(req).catch(() => ({}));
        if (action === 'fork') {
          if (isSessionBusy(id)) { json(res, 409, { error: 'هذه الجلسة فيها تشغيل جارٍ. انتظر حتى ينتهي، ثم انسخها.' }); return; }
          if (id === activeSessionId) await saveActiveSession();
          if (body.atMessage !== undefined && (!Number.isInteger(body.atMessage) || body.atMessage < 0)) { json(res, 400, { error: 'يجب أن يكون atMessage عدداً صحيحاً غير سالب.' }); return; }
          if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100)) { json(res, 400, { error: 'الاسم يجب أن يكون من 1 إلى 100 حرف.' }); return; }
          const child = await forkSession(workspace, id, { atMessage: body.atMessage, name: body.name });
          if (!child) { json(res, 404, { error: 'لا توجد هذه الجلسة.' }); return; }
          const rec = await readSession(workspace, child.id);
          if (rec) await activateSessionRecord(rec);
          json(res, 201, { session: child, activeId: child.id });
          return;
        }
        if (action === 'merge') {
          const childId = body.childId;
          if (typeof childId !== 'string' || !childId) { json(res, 400, { error: 'childId مطلوب.' }); return; }
          if (isSessionBusy(id) || isSessionBusy(childId)) { json(res, 409, { error: 'تشغيل جارٍ في الأصل أو الفرع. انتظر حتى ينتهي، ثم ادمج.' }); return; }
          const merged = await mergeSession(workspace, id, childId);
          if (!merged) { json(res, 404, { error: 'لا توجد هذه الجلسة.' }); return; }
          if (merged.error) { json(res, 400, { error: merged.error }); return; }
          if (childId === activeSessionId) {
            const rec = await readSession(workspace, id);
            if (rec) await activateSessionRecord(rec);
          }
          json(res, 200, { session: merged, activeId: activeSessionId });
          return;
        }
        // discard
        if (isSessionBusy(id)) { json(res, 409, { error: 'هذه الجلسة فيها تشغيل جارٍ. انتظر حتى ينتهي، ثم تجاهلها.' }); return; }
        const wasActive = id === activeSessionId;
        const result = await discardFork(workspace, id, { rewindFiles: body.rewindFiles === true });
        if (!result) { json(res, 404, { error: 'لا توجد هذه الجلسة.' }); return; }
        if (result.error) { json(res, 400, { error: result.error }); return; }
        sessionAgents.delete(id);
        if (wasActive) {
          const parentRec = result.parentId ? await readSession(workspace, result.parentId) : null;
          if (parentRec) await activateSessionRecord(parentRec);
          else {
            const { active } = await listSessions(workspace);
            if (active.length) {
              const rec = await readSession(workspace, active[0].id);
              if (rec) await activateSessionRecord(rec);
            } else {
              const meta = await createSession(workspace, {});
              const a = agentFor(meta.id);
              a.sessionId = meta.id;
              activeSessionId = meta.id;
              activeSessionName = meta.name;
              webUi.agent = a;
              broadcast(sessionEvent(meta.id, meta.name, a));
            }
          }
        }
        json(res, 200, { ...result, activeId: activeSessionId });
        return;
      }
      const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)(\/activate)?$/);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1]);
        const isActivate = Boolean(sessionMatch[2]);
        if (req.method === 'GET' && !isActivate) {
          const rec = await readSession(workspace, id);
          if (!rec) { json(res, 404, { error: 'لا توجد هذه الجلسة.' }); return; }
          const { messages, ledger, sessionUsage, costWarned, ...rest } = rec;
          json(res, 200, { session: { ...rest, messageCount: messages.length, todos: rec.todos ?? [] } });
          return;
        }
        if (req.method === 'PATCH' && !isActivate) {
          const body = await readJson(req).catch(() => ({}));
          if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100)) { json(res, 400, { error: 'الاسم يجب أن يكون من 1 إلى 100 حرف.' }); return; }
          if (body.archived !== undefined && typeof body.archived !== 'boolean') { json(res, 400, { error: 'يجب أن يكون archived إما true أو false.' }); return; }
          const meta = await updateSession(workspace, id, { name: body.name, archived: body.archived });
          if (!meta) { json(res, 404, { error: 'لا توجد هذه الجلسة.' }); return; }
          if (meta.error) { json(res, 400, { error: meta.error }); return; }
          if (id === activeSessionId) activeSessionName = meta.name;
          json(res, 200, { session: meta });
          return;
        }
        if (req.method === 'DELETE' && !isActivate) {
          // Drain any body: an unread request body is parsed as the next request
          // and Node answers it with a bare 400 (see the DELETE-with-body test).
          await readJson(req).catch(() => ({}));
          // Deleting a session whose run is in progress would orphan that run
          // and lose its results — refused for ANY session, not just the active one.
          if (isSessionBusy(id)) { json(res, 409, { error: 'هذه الجلسة فيها تشغيل جارٍ. انتظر حتى ينتهي، ثم احذفها.' }); return; }
          const ok = await deleteSession(workspace, id);
          if (!ok) { json(res, 404, { error: 'لا توجد هذه الجلسة.' }); return; }
          sessionAgents.delete(id); // its agent (idle — see the guard above) is gone with it
          if (id === activeSessionId) {
            // The active session is gone: fall back to the most recent remaining one,
            // or start fresh when none is left, so there is always an active session.
            const { active } = await listSessions(workspace);
            if (active.length) {
              const rec = await readSession(workspace, active[0].id);
              if (rec) await activateSessionRecord(rec);
            } else {
              // A new session is a new task: its own fresh agent, empty context.
              const meta = await createSession(workspace, {});
              const a = agentFor(meta.id);
              a.sessionId = meta.id;
              activeSessionId = meta.id;
              activeSessionName = meta.name;
              webUi.agent = a;
              broadcast(sessionEvent(meta.id, meta.name, a));
            }
          }
          json(res, 200, { ok: true, activeId: activeSessionId });
          return;
        }
        if (req.method === 'POST' && isActivate) {
          await readJson(req).catch(() => ({})); // drain: see DELETE above
          // Switching NEVER waits for a run and never cancels one: the session
          // being left keeps its own agent (and its run), and the session being
          // entered keeps its own agent too. (Was: 409 while busy, and
          // activateSessionRecord imported the target state over the one shared
          // agent — wiping the running run's conversation mid-flight.)
          if (id === activeSessionId) { json(res, 200, { session: { id, name: activeSessionName }, messages: sessionMessages(activeAgent()), running: activeAgent().busy, activeId: id }); return; }
          const rec = await readSession(workspace, id);
          if (!rec) { json(res, 404, { error: 'لا توجد هذه الجلسة.' }); return; }
          await saveActiveSession();
          await activateSessionRecord(rec);
          json(res, 200, { session: { id: rec.id, name: rec.name }, messages: sessionMessages(activeAgent()), running: activeAgent().busy, activeId: rec.id });
          return;
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/approvals') {
        json(res, 200, agent.approvals ? agent.approvals.summary() : { pending: [], policies: [], always: [], never: [] });
        return;
      }
      // ---- Settings window (gear in the sidebar) ----
      // GET: current mode/model, the saved defaults, and every durable permission
      // rule. POST: save a default (applies immediately, no restart) — defaultMode
      // switches the mode at once, defaultModel switches provider/model through
      // the same /connect path as the header selector. DELETE: forget one rule, or
      // all of them (clear-all). Ids are server-generated rule ids, never paths.
      if (req.method === 'GET' && url.pathname === '/api/settings') {
        json(res, 200, settingsPayload());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readJson(req).catch(() => ({}));
        const hasMode = Object.prototype.hasOwnProperty.call(body, 'defaultMode');
        const hasModel = Object.prototype.hasOwnProperty.call(body, 'defaultModel');
        const hasSandbox = Object.prototype.hasOwnProperty.call(body, 'sandboxMode');
        const hasSandboxNet = Object.prototype.hasOwnProperty.call(body, 'sandboxAllowNet');
        const hasWorkflows = Object.prototype.hasOwnProperty.call(body, 'autoSaveWorkflows');
        const hasMemory = Object.prototype.hasOwnProperty.call(body, 'autoSaveMemory');
        if (!hasMode && !hasModel && !hasSandbox && !hasSandboxNet && !hasWorkflows && !hasMemory) { json(res, 400, { error: 'المتوقع { defaultMode?, defaultModel?, provider?, sandboxMode?, sandboxAllowNet?, autoSaveWorkflows?, autoSaveMemory? }.' }); return; }
        // Settings apply to the ACTIVE session: a run in another session never blocks them.
        if (isSessionBusy(activeSessionId)) { json(res, 409, { error: 'الوكيل ما زال يعمل. انتظر حتى ينتهي.' }); return; }
        let saved;
        try {
          saved = saveUiSettings(agent.guard.root, {
            ...(hasMode ? { defaultMode: body.defaultMode } : {}),
            ...(hasModel ? { defaultModel: body.defaultModel } : {}),
            ...(hasSandbox ? { sandboxMode: body.sandboxMode } : {}),
            ...(hasSandboxNet ? { sandboxAllowNet: body.sandboxAllowNet } : {}),
            ...(hasWorkflows ? { autoSaveWorkflows: body.autoSaveWorkflows } : {}),
            ...(hasMemory ? { autoSaveMemory: body.autoSaveMemory } : {}),
          });
        } catch (err) {
          json(res, 400, { error: err.message });
          return;
        }
        if (hasMode && saved.defaultMode) {
          try {
            activeAgent().setMode(saved.defaultMode);
          } catch (err) {
            json(res, 400, { error: String(err?.message ?? err) });
            return;
          }
          broadcast({ type: 'mode', mode: activeAgent().mode });
        }
        if (hasModel && saved.defaultModel) {
          const target = typeof body.provider === 'string' && body.provider ? body.provider.toLowerCase() : (webUi.provider.name ?? 'puter');
          if (!PROVIDER_NAMES.includes(target)) { json(res, 400, { error: `مزود غير معروف "${body.provider}".` }); return; }
          const switched = await switchProviderModel(target, saved.defaultModel);
          if (!switched.ok) { json(res, switched.status, { error: switched.error, provider: switched.provider, model: switched.model }); return; }
        }
        await saveActiveSession();
        json(res, 200, { ok: true, ...settingsPayload() });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/api/settings/permissions') {
        agent.approvals?.revokeAll();
        json(res, 200, { ok: true, ...settingsPayload() });
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/settings/permissions/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/settings/permissions/'.length));
        if (!id || id.includes('/') || !agent.approvals?.revokeRule(id)) { json(res, 404, { error: 'لا توجد قاعدة محفوظة كهذه.' }); return; }
        json(res, 200, { ok: true, ...settingsPayload() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        json(res, 200, startupHealth);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/skills') {
        json(res, 200, { skills: activeAgent().listSkills ? activeAgent().listSkills() : [] });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/skills') {
        const { name, enabled } = await readJson(req).catch(() => ({}));
        if (typeof name !== 'string' || !name.trim() || typeof enabled !== 'boolean') { json(res, 400, { error: 'المتوقع { name, enabled: true|false }.' }); return; }
        try {
          json(res, 200, { skill: activeAgent().setSkillEnabled(name.trim(), enabled) });
        } catch (err) {
          json(res, 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/commands') {
        json(res, 200, { commands: listWebCommands(agent.guard.root) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/command') {
        const { line } = await readJson(req);
        if (typeof line !== 'string' || !line.trim().startsWith('/')) { json(res, 400, { error: 'يُتوقع سطر يبدأ بـ /command.' }); return; }
        // A command runs in the ACTIVE session: a run in another session never blocks it.
        const runAgent = activeAgent();
        const sessionId = activeSessionId;
        if (isSessionBusy(sessionId)) { json(res, 409, { error: 'الوكيل ما زال يعمل. انتظر حتى ينتهي.' }); return; }
        clearStop();
        const abort = new AbortController();
        runAborts.set(sessionId, abort);
        setBusy(true, sessionId);
        const text = line.trim();
        broadcast({ type: 'user', text, sessionId });
        json(res, 202, { ok: true });
        const restore = captureConsole(sessionId);
        webUi.agent = runAgent;
        webUi.runOnce = (t) => runAgentInline(t, runAgent, sessionId);
        try {
          // Same dispatch as the terminal UI: a bare / is /menu; a known command runs through
          // runCommand; an unknown name that matches a workspace custom command runs its
          // expanded prompt as an agent task.
          const name = text.slice(1).split(/\s/)[0]?.toLowerCase();
          const custom = text === '/' || COMMANDS[name] ? null : expandCustomCommand(agent.guard.root, text);
          if (custom) await runAgentInline(custom, runAgent, sessionId);
          else await runCommand(webUi, text === '/' ? '/menu' : text);
        } catch (err) {
          finishRun('error', sessionId);
          broadcast({ type: 'error', message: String(err?.message ?? err), sessionId });
        } finally {
          restore();
          runAborts.delete(sessionId);
          await saveSessionAgent(sessionId); // e.g. /compact rewrote the conversation
          setBusy(false, sessionId);
          liveNotes.clear(); // same leak guard as /api/send: notes queued during this run end here
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/stop') {
        await readJson(req).catch(() => ({})); // drain any body (same reason as DELETE)
        // Stops the ACTIVE session's run only — other sessions keep running.
        stopActiveRun();
        json(res, 200, { ok: true });
        return;
      }
      json(res, 404, { error: 'غير موجود' });
    } catch (err) {
      log(`[web] ${err.message}`);
      if (!res.headersSent) json(res, 500, { error: String(err.message ?? err) });
      else res.end();
    }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  boundPort = server.address().port;
  const base = `http://${host === '::1' ? '[::1]' : host}:${boundPort}`;
  return {
    url: `${base}/?token=${token}`,
    port: boundPort,
    token,
    broadcast,
    close: async () => {
      unsubscribeBatchEvents();
      await saveActiveSession();
      permissions.prompt = wasPrompt;
      for (const res of clients) res.end();
      await new Promise((r) => server.close(r));
      await sleepFor(0);
    },
  };
}
