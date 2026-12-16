import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentError, ErrorKind, classifyError } from '../utils/errors.js';
import { withRetry } from '../utils/retry.js';
import { formatResult } from '../tools/registry.js';
import { VerifyTracker, failureHint, resultHint } from './verify.js';
import { redactSecrets } from '../utils/redact.js';
import { compressToolResults, messageText, spillLargeResult } from './context-manager.js';
import { createProtocol, isToolsUnsupported, unknownToolHint } from './tool-protocol.js';
import { hashText, stableStringify } from './cache.js';
import { checkpointNote } from './planner.js';
import { checklistConfirm, coerceArgs, parseLooseJson, pingPong, slimDefs, usageHint } from './assist.js';
import { getPendingScreenshot, readScreenshotPart, appendScreenshotMessage, removeMessage, noteToolExecuted } from './screen-image.js';

const NUDGE =
  'You returned no text and no tool call. If the task is complete, reply with a short final summary; otherwise continue by calling the next tool.';
const STUCK_AFTER = 3; // identical failing calls in a row before we stop
const REPEAT_LIMIT = 4; // identical successful calls with identical results before we stop (loop guard)

// ---- Live notes: instructions the user sends while a run is already working ----
// Mechanism (chosen over interrupting the run or starting a second one): the
// web server queues the note here — one queue, because only one run can be
// active at a time — and this loop drains it at step boundaries, before the
// next model call, appending each note as a user message. A tool call already
// in flight is never cut off; the note lands in the very next model call,
// together with the latest tool results, so the model can act on it in
// context. A note that arrives while the model is composing its final answer
// holds the 'done' return until it has been injected and answered (see the
// no-tool-calls branch below). Notes left over when a run ends aborted /
// stuck / at the ceiling are dropped by the caller (web/server.js clears the
// queue when the run closes) so they can never leak into the next run.
const NOTE_PREFIX =
  'Additional instruction from the user, sent while you were working on the current task — do not restart the task, apply it to the work in progress and keep going:\n';

/**
 * History guard — the fix for `Error: each message must have a 'content' property`.
 *
 * Diagnosis (proven from the code, not guessed): the loop appends each provider
 * reply verbatim (`messages.push(reply.message)`) and hands the same array back
 * to the next provider call, and the Puter provider forwards it verbatim to
 * `puter.ai.chat(messages)` (providers/puter.js passes `messages` straight
 * through; the SDK itself does no validation — the check is server-side in the
 * ai-chat driver). Any reply that carries no `content` therefore poisons the
 * NEXT call and the whole run dies with that error. Such replies are a normal
 * shape, not a freak case:
 *   - a tool-call-only Chat Completions reply carries `content: null`
 *     (providers that coerce it — compatible.js `toReply`, puter.js
 *     `normalizeResponse` — hide it, but a raw/gateway reply can arrive
 *     without the key at all, and `protocol.parse` in native mode returns
 *     `reply.message` untouched);
 *   - the Anthropic provider stores its message content as an ARRAY of
 *     blocks (providers/anthropic.js), which a Chat Completions / Puter
 *     gateway cannot consume as `content`.
 * The loop is the single choke point every provider flows through, so the
 * guard lives here: before every model call, every history entry is coerced
 * in place to a string `content` (missing/null -> '', array blocks -> their
 * joined text, anything else -> String(...)) — EXCEPT an array that carries
 * image_url parts: those stay an array, so a screenshot attached by the
 * loop (core/screen-image.js) reaches a Chat Completions provider intact.
 * Tool pairing is untouched: `tool_calls` / `tool_call_id` are never added,
 * removed or reordered, so a tool-call message keeps its matching result
 * messages.
 */
export function ensureMessageContent(messages) {
  let fixed = 0;
  for (const m of messages ?? []) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.content === 'string') continue;
    if (Array.isArray(m.content)) {
      if (m.content.some((p) => p?.type === 'image_url')) {
        // Image input: keep the parts array, sanitized to text + image_url
        // only, so a gateway never sees a shape it cannot parse. Text-only
        // parts keep their text; anything else is dropped.
        const kept = m.content.filter((p) => p && typeof p === 'object' && (p.type === 'text' || p.type === 'image_url'));
        m.content = kept.map((p) => (p.type === 'text'
          ? { type: 'text', text: String(p.text ?? '') }
          : { type: 'image_url', image_url: { url: String(p.image_url?.url ?? '') } }));
        if (!m.content.some((p) => p.type === 'image_url' && p.image_url.url)) {
          m.content = m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
        }
      } else {
        m.content = m.content.map((p) => (typeof p === 'string' ? p : (p?.text ?? ''))).join('');
      }
    } else if (m.content == null) {
      m.content = '';
    } else {
      m.content = String(m.content);
    }
    fixed++;
  }
  return fixed;
}
// Live notes (see createLiveNotes below): a note queued while a run is working is
// injected at the next step boundary — never mid-tool-call, never by interrupting.
// The default export is ONE global queue: the web server only queues a note when
// exactly one run is going, because a note in the global queue could otherwise be
// injected into another session's loop. Parallel Telegram tasks (160) each get
// their OWN queue via createLiveNotes(), passed through Agent.run as the
// `liveNotes` option — the loop drains ctx.liveNotes when present, so guidance
// for one task can never leak into another task's loop.
export function createLiveNotes() {
  return {
    queue: [],
    max: 20, // a flood of notes cannot grow the context without bound
    maxChars: 4000,
    add(text) {
      const t = String(text ?? '').trim().slice(0, this.maxChars);
      if (!t || this.queue.length >= this.max) return false;
      this.queue.push(t);
      return true;
    },
    drain() {
      const notes = this.queue;
      this.queue = [];
      return notes;
    },
    clear() { this.queue = []; },
  };
}

export const liveNotes = createLiveNotes();

/** Normalise usage from OpenAI (chat + responses), Anthropic and Gemini into one shape. */
export function usageTotals(usage = {}) {
  usage = usage ?? {};
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount ?? 0) || 0;
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? 0) || 0;
  const cached =
    Number(
      usage.prompt_tokens_details?.cached_tokens ??
        usage.input_tokens_details?.cached_tokens ??
        usage.cached_tokens ??
        usage.cache_read_input_tokens ??
        usage.cachedContentTokenCount ??
        0,
    ) || 0;
  return { promptTokens: prompt, completionTokens: completion, cachedTokens: cached, totalTokens: Number(usage.total_tokens ?? usage.totalTokenCount ?? (prompt + completion)) || 0 };
}

/** Compatibility wrapper (older API): compress every old bulky result now, keeping the last `keep`. */
export function compressToolHistory(messages, { keep = 4, maxChars = 1200 } = {}) {
  return compressToolResults(messages, { keep, maxChars, triggerChars: 0 });
}

const callSignature = (call) => `${call.name}:${stableStringify(call.arguments ?? {})}`;

/**
 * One tolerant repair for a tool call whose arguments were not valid JSON
 * (weak models emit trailing commas, single quotes, fences). Returns
 * { args, fixes } when the raw text parses loosely against the tool schema,
 * else null — the caller then reports the parse error with the usage hint.
 */
function tryRepairArgs(call, registry) {
  const tool = registry.get?.(call.name);
  if (!tool) return null;
  const parsed = parseLooseJson(call.rawArguments ?? '');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { args, fixes } = coerceArgs(tool.parameters, parsed);
  if (!args || typeof args !== 'object') return null;
  return { args, fixes };
}

/**
 * Terminal tools (126): the final text for a turn that may end on a terminal tool, or null
 * to keep going. A turn ends terminally only when EVERY call in it succeeded on a tool that
 * declares itself terminal AND every result carries a usable `summary` — one mixed, failed
 * or summary-less call falls through to the model as before.
 */
function terminalSummaryOf(results, registry) {
  if (!results.length) return null;
  // Registries are an interface, not a class: the parallel coordinator runs
  // the loop behind a hand-rolled wrapper (restrictedRegistry) that only
  // implements part of ToolRegistry. Resolve `terminal` defensively — the
  // method when present, else the tool object itself — so a wrapper never
  // crashes the loop with "isTerminal is not a function".
  const isTerminal = (name) => (typeof registry.isTerminal === 'function'
    ? registry.isTerminal(name)
    : registry.get?.(name)?.terminal === true);
  const summaries = [];
  for (const r of results) {
    if (!r.ok || !isTerminal(r.name)) return null;
    const s = typeof r.summary === 'string' ? r.summary.trim() : '';
    if (!s) return null;
    summaries.push(s);
  }
  return summaries.join('\n');
}

/**
 * The agent loop:
 *   Model -> (tool calls -> execute -> tool results -> Model)* -> final answer
 *
 * `messages` is mutated in place. Invariant: every assistant tool_call always gets a
 * matching result message before the next model call, even when a call fails, is denied
 * or is cancelled, so the history stays valid for the provider.
 *
 * Token/context economy built in:
 *   - read-only calls in one turn run in parallel (wall-clock), results stay in order
 *   - a call that returns exactly what an identical earlier call returned (still in context) is
 *     answered with a one-line "unchanged" note instead of the full output again
 *   - failed calls get a local diagnosis (no extra model call)
 *   - old tool outputs are compressed in batches so the prompt prefix stays cacheable
 *   - a terminal tool (registry `terminal: true`) ends the run on its `summary` as the final
 *     answer — no second model call to summarise a job the tool already finished
 *   - one checkpoint note when the soft step budget is spent; hard limit = maxTotalSteps
 *   - auto-continue: when the maxSteps segment budget is spent and the task is not
 *     done, the loop tells the model to keep going instead of stopping — only the
 *     safety ceiling (maxTotalSteps) stops it, so the user is never asked to type
 *     "continue" for an ordinary long task.
 *
 * Returns { content, stopReason: 'done' | 'max_steps' | 'stuck' | 'aborted' | 'timeout', steps, usage }.
 * 'max_steps' now means only the safety ceiling (maxTotalSteps) was reached.
 * 'timeout' means the wall-clock limit (maxRunMs, off by default) was reached.
 * Provider failures (after retries) are thrown as AgentError.
 */
export async function runAgentLoop({
  provider,
  model,
  messages,
  registry,
  ctx,
  maxSteps = 40,
  maxTotalSteps = 300, // safety ceiling against runaway loops; only this stops the run
  maxRunMs = 0, // wall-clock limit for the whole run (0 = off; settings.loop.maxRunMs)
  hardCapChars = 120000, // history chars that trigger a hard context squeeze mid-run
  toolRetryDelayMs = 250, // pause before the one automatic retry of a transient tool failure
  retry = {},
  maxResultChars = 20000,
  verify = false, // true: after code changes, make the model run something before it may finish
  verifyNudges = 2,
  signal,
  emit = () => {},
  toolNames = null,
  context = {},
  protocol: protocolName = 'native',
  analysis = null, // from planner.analyzeRequest: enables the soft-budget checkpoint
  ledger = null,
  maxTokens = undefined, // output-token cap per model call (providers that support it)
  assist = {}, // { checklist: string[] (confirm each part before finishing), weakModel: bool } - see core/assist.js
}) {
  const recentCalls = [];
  let pingPongStrikes = 0; // alternating-call warnings this run (second strike stops it)
  let confirmed = false;
  // Per-run notes queue (160): a ctx.liveNotes queue drains here instead of the
  // global liveNotes, so parallel runs never cross-inject each other's notes.
  // No ctx.liveNotes (web server, terminal) → the global queue, unchanged.
  const notesQueue = ctx?.liveNotes ?? liveNotes;
  const fullDefs = registry.definitions({ readOnly: ctx?.mode === 'plan', include: toolNames });
  const defs = assist?.weakModel ? slimDefs(fullDefs) : fullDefs;
  let protocol = createProtocol(protocolName === 'auto' ? 'native' : protocolName, { weakModel: assist?.weakModel === true });
  const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, modelCalls: 0, toolCalls: 0, cachedToolCalls: 0, dedupedResults: 0, latencyMs: 0 };
  const failures = new Map();
  const seen = new Map(); // signature -> { hash, msg, count }
  let steps = 0;
  let nudges = 0;
  let unknownNudges = 0;
  let checkpointSent = false;
  const tracker = verify && ctx?.mode !== 'plan' ? new VerifyTracker({ maxNudges: verifyNudges }) : null;
  const compression = {
    keep: context.keepRecentToolResults ?? 4,
    maxChars: context.compressedToolResultChars ?? 500,
    triggerChars: context.compressTriggerChars ?? 8000,
  };
  // Spillover: one result over resultCapChars (default 4,000) is saved to disk and only a
  // head+tail excerpt with a pointer enters the context. Without it a 10k-char dump is
  // re-sent on every later step (~6.7k tokens per step for Arabic). 0 or negative disables it.
  const spillCap = context.resultCapChars ?? 4000;
  const spillTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  let spillSeq = 0;
  const loopStartedAt = Date.now();

  // One automatic retry for a TRANSIENT failure of a READ-ONLY tool
  // (timeout / network / rate limit / server error): the call never ran to
  // completion, so retrying it is safe. Write tools are never auto-retried —
  // a timeout may have happened mid-write, so the failure goes to the model
  // with a diagnosis instead of risking a double execution.
  const executeTool = async (name, args) => {
    let result = await registry.execute(name, args, ctx);
    if (!result.ok) {
      const tool = registry.get?.(name);
      const err = classifyError(result.error);
      if (tool?.readOnly && err.retryable) {
        emit({ type: 'tool_retry', name, kind: err.kind });
        if (toolRetryDelayMs > 0) await new Promise((r) => setTimeout(r, toolRetryDelayMs));
        result = await registry.execute(name, args, ctx);
      }
    }
    return result;
  };

  const injectNotes = (notes) => {
    for (const note of notes) messages.push({ role: 'user', content: NOTE_PREFIX + note });
    emit({ type: 'note', text: `Note received while working / ملاحظة أثناء التشغيل: ${notes.length > 1 ? `${notes.length} notes` : notes[0]}` });
  };

  for (;;) {
    if (signal?.aborted) return { content: '', stopReason: 'aborted', steps, usage };
    if (steps >= maxTotalSteps) return { content: '', stopReason: 'max_steps', steps, usage };
    if (maxRunMs > 0 && Date.now() - loopStartedAt > maxRunMs) return { content: '', stopReason: 'timeout', steps, usage };
    // Live notes (see liveNotes above): inject at this step boundary, before
    // the next model call — never mid-tool-call, never by interrupting.
    const notes = notesQueue.drain();
    if (notes.length) injectNotes(notes);
    if (steps > 0 && steps % maxSteps === 0) {
      // Auto-continue: the segment budget (maxSteps) is spent but the task is not done.
      // Keep going on our own — never stop mid-task and ask the user to type "continue".
      // Only the safety ceiling above ends the run.
      emit({ type: 'auto_continue', steps, budget: maxSteps, ceiling: maxTotalSteps });
      messages.push({
        role: 'user',
        content: `Continue: you have used ${steps} steps and the task is not finished yet. Keep working on the goal directly — do not repeat earlier calls, and finish with a short summary as soon as the goal is reached. (This continuation is automatic; the safety limit is ${maxTotalSteps} steps.)`,
      });
    }
    steps++;
    emit({ type: 'thinking', step: steps });

    // Context pressure: the history grew past the hard cap mid-run
    // (compaction only runs between runs). Squeeze old tool results hard
    // now, before the model call, so the prompt does not explode in tokens.
    const totalChars = messages.reduce((n, m) => n + messageText(m).length, 0);
    if (totalChars > hardCapChars) {
      const squeezed = compressToolResults(messages, { keep: 2, maxChars: 300, triggerChars: 0 });
      if (squeezed) emit({ type: 'context_pressure', chars: totalChars, compressed: squeezed });
    }

    let reply;
    const started = Date.now();
    // Screenshot vision input: a screen_capture in an earlier step left a
    // current PNG. It rides as its own user message at the END of the
    // history for THIS call and is removed right after, so the image never
    // lingers in the stored history or the session file — but it is sent
    // again on the next call while it is current, so the model can still
    // look at it after a failed screen_observe instead of giving up. Only
    // for providers that declare Chat Completions image input
    // (provider.supportsImageInput, e.g. SubQ Savant); other providers
    // never see it.
    let shotMessage = null;
    try {
      reply = await withRetry(
        async () => {
          // History guard: never send a message without a string `content`
          // to any provider (see ensureMessageContent above). Runs on every
          // attempt, so a bad reply that slipped into history mid-run is
          // repaired before the retry too.
          const fixed = ensureMessageContent(messages);
          if (fixed) emit({ type: 'history_repaired', fixed });
          if (!shotMessage && provider?.supportsImageInput) {
            const currentShot = getPendingScreenshot();
            if (currentShot && ctx?.guard?.root) {
              const part = await readScreenshotPart(ctx.guard.root, currentShot).catch(() => null);
              if (part) shotMessage = appendScreenshotMessage(messages, part);
              else emit({ type: 'screenshot_skipped', reason: 'current screenshot unreadable or over the size cap' });
            }
          }
          const req = protocol.request(messages, defs);
          try {
            return await provider.chat({ model, messages: req.messages, tools: req.tools, responseFormat: req.responseFormat, signal, onDelta: ctx?.onDelta, maxTokens });
          } catch (err) {
            // Model/endpoint without native tools: switch this run to prompt-mode tools and retry at once.
            if (protocol.name === 'native' && defs.length && protocolName === 'auto' && isToolsUnsupported(err)) {
              protocol = createProtocol('prompt');
              emit({ type: 'protocol', name: 'prompt' });
              const again = protocol.request(messages, defs);
              return provider.chat({ model, messages: again.messages, tools: again.tools, signal, onDelta: ctx?.onDelta, maxTokens });
            }
            throw err;
          }
        },
        { ...retry, signal, onRetry: (info) => emit({ type: 'retry', ...info }) },
      );
    } catch (err) {
      if (classifyError(err).kind === ErrorKind.ABORTED) return { content: '', stopReason: 'aborted', steps, usage };
      throw err;
    } finally {
      if (shotMessage) removeMessage(messages, shotMessage);
    }
    const latencyMs = Date.now() - started;

    usage.modelCalls++;
    usage.latencyMs += latencyMs;
    const turnUsage = usageTotals(reply.usage);
    usage.promptTokens += turnUsage.promptTokens;
    usage.completionTokens += turnUsage.completionTokens;
    usage.cachedTokens += turnUsage.cachedTokens;
    usage.totalTokens += turnUsage.totalTokens;
    emit({ type: 'usage', ...turnUsage, latencyMs, totals: { ...usage } });

    reply = protocol.parse(reply, registry);
    if (reply.textCalls) emit({ type: 'text_tool_calls', count: reply.textCalls });

    messages.push(reply.message);

    // The model named a tool that does not exist (e.g. {"tool":"write_file"}): do NOT end the
    // run with the raw JSON as the final answer. Send the repair hint and let it try again.
    // Bounded (2 nudges) so a model that keeps inventing names still terminates.
    if (reply.toolCalls.length === 0 && reply.unknownTools?.length) {
      if (unknownNudges < 2) {
        unknownNudges++;
        emit({ type: 'unknown_tool', names: reply.unknownTools.map((u) => u.name) });
        messages.push({ role: 'user', content: unknownToolHint(reply.unknownTools, registry) });
        continue;
      }
      return { content: reply.content, stopReason: 'done', steps, usage };
    }

    if (reply.toolCalls.length === 0) {
      if (!String(reply.content ?? '').trim() && nudges < 1) {
        nudges++;
        messages.push({ role: 'user', content: NUDGE });
        continue;
      }
      if (assist.checklist?.length && !confirmed && assist.weakModel) {
        confirmed = true;
        emit({ type: 'assist_confirm', parts: assist.checklist.length });
        messages.push({ role: 'user', content: checklistConfirm(assist.checklist) });
        continue;
      }
      const reminder = tracker?.nudge();
      if (reminder) {
        emit({ type: 'verify_nudge' });
        messages.push({ role: 'user', content: reminder });
        continue;
      }
      // A note that arrived while the final answer was being composed: do not
      // end the run on it — inject it and let the model answer it first.
      const lateNotes = notesQueue.drain();
      if (lateNotes.length) { injectNotes(lateNotes); continue; }
      return { content: reply.content, stopReason: 'done', steps, usage };
    }

    if (String(reply.content ?? '').trim()) emit({ type: 'assistant_text', text: reply.content });

    // Read-only calls of this turn start together (hooks force sequential execution so a
    // PreToolUse hook always sees calls in order). Results are still recorded in order.
    const early = new Map();
    const parallelOk = !ctx?.hooks?.active && context.parallelTools !== false;
    const parallel = parallelOk ? reply.toolCalls.filter((c) => !c.parseError && registry.isParallelSafe(c.name)) : [];
    if (parallel.length > 1) {
      emit({ type: 'parallel', count: parallel.length });
      for (const c of parallel) {
        emit({ type: 'tool_call', name: c.name, args: c.arguments, id: c.id, parallel: true });
        const t0 = Date.now();
        early.set(c.id, executeTool(c.name, c.arguments).then((result) => ({ result, ms: Date.now() - t0 })));
      }
    }

    let stuck = false;
    const turnResults = []; // { name, ok, summary } — for the terminal-tool check below
    for (const call of reply.toolCalls) {
      if (signal?.aborted) {
        messages.push(protocol.resultMessage(call, JSON.stringify({ ok: false, error: 'Cancelled by the user before this tool ran.' })));
        continue;
      }

      usage.toolCalls++;
      // A screen_act changed the screen: the current screenshot is stale.
      noteToolExecuted(call.name);
      let result;
      let ms = 0;
      if (!early.has(call.id)) emit({ type: 'tool_call', name: call.name, args: call.arguments, id: call.id });
      if (call.parseError) {
        // Bad JSON arguments from a weak model: one tolerant repair against
        // the tool schema before giving up (see tryRepairArgs). A repair
        // that parses is executed at once; otherwise the parse error is
        // reported together with the tool's usage line, so the model can
        // fix the call itself next turn.
        const repaired = tryRepairArgs(call, registry);
        if (repaired) {
          emit({ type: 'tool_args_repaired', name: call.name, fixes: repaired.fixes });
          result = await executeTool(call.name, repaired.args);
        } else {
          const tool = registry.get?.(call.name);
          result = { ok: false, error: `${call.parseError}${tool ? ` ${usageHint(tool)}` : ''}` };
        }
      } else if (early.has(call.id)) ({ result, ms } = await early.get(call.id));
      else {
        const t0 = Date.now();
        const gate = await ctx?.hooks?.pre(call.name, call.arguments);
        if (gate?.blocked) {
          result = { ok: false, error: `Blocked by a PreToolUse hook: ${gate.message}. Do not retry it unchanged.` };
        } else {
          result = await executeTool(call.name, call.arguments);
          const note = await ctx?.hooks?.post(call.name, call.arguments, result);
          if (note) result = result.ok ? { ...result, result: { ...result.result, hook_output: note } } : { ...result, hook_output: note };
        }
        ms = Date.now() - t0;
      }
      if (result.cached) usage.cachedToolCalls++;
      emit({ type: 'tool_result', name: call.name, args: call.arguments, result, id: call.id, ms });

      if (ctx?.taskLog && ctx.taskLog.length < 500) ctx.taskLog.push({ name: call.name, args: call.arguments, ok: !!result.ok, summary: result.result?.summary ?? result.error });
      tracker?.observe(call.name, call.arguments, result);
      ledger?.observe(call.name, call.arguments, result);

      const signature = callSignature(call);
      recentCalls.push(signature);
      if (recentCalls.length > 12) recentCalls.shift();
      let count = 0;
      if (result.ok) failures.delete(signature);
      else {
        count = (failures.get(signature) ?? 0) + 1;
        failures.set(signature, count);
        if (count >= STUCK_AFTER) stuck = true;
      }

      // Hints travel with the result: weak results, local failure diagnosis, and a push to change
      // approach before we give up.
      let hint = resultHint(call.name, result) ?? failureHint(call.name, call.arguments, result);
      if (!result.ok && count === STUCK_AFTER - 1) {
        hint = 'This exact call has failed twice. Do NOT repeat it: change the arguments, read the error carefully, or use a different tool/approach.';
      }
      if (!checkpointSent && analysis && steps >= analysis.softBudget && steps < maxSteps) {
        checkpointSent = true;
        hint = hint ? `${hint} ${checkpointNote(steps, analysis)}` : checkpointNote(steps, analysis);
        emit({ type: 'checkpoint', steps, budget: analysis.softBudget });
      }
      if (assist.weakModel && pingPong(recentCalls)) {
        pingPongStrikes++;
        if (pingPongStrikes === 1) {
          hint = `${hint ? `${hint} ` : ''}You are alternating between the same two calls without progress. Stop, re-read the results above, and try a different approach (or ask the user).`;
          emit({ type: 'assist_pingpong' });
        } else {
          // Second strike: the warning did not change anything — stop the
          // run instead of burning steps on the same back-and-forth.
          stuck = true;
          hint = `${hint ? `${hint} ` : ''}You kept alternating between the same two calls after the warning. Stopping here — re-read the results above and try a different approach, or ask the user.`;
          emit({ type: 'assist_pingpong_stuck' });
        }
      }
      // Record the outcome for the terminal-tool check after the turn (126).
      // One push here covers every path below (dedup included — the dedup
      // branch `continue`s before the end of this loop body).
      turnResults.push({ name: call.name, ok: result.ok, summary: result.result?.summary });
      const shown = hint ? (result.ok ? { ...result, result: { ...result.result, hint } } : { ...result, hint }) : result;
      let content = redactSecrets(formatResult(shown, maxResultChars));

      // Large plain result (no hint attached — hints are the part the model must see in full):
      // spill the whole text to disk and keep only a head+tail excerpt with a pointer.
      // The model re-reads the saved file in parts with read_file when it needs a section.
      if (!hint && spillCap > 0 && content.length > spillCap) {
        const spill = await spillLargeResult(content, { workspace: ctx?.guard?.root, tag: spillTag, seq: ++spillSeq, capChars: spillCap });
        if (spill.spilled) {
          usage.spilledResults = (usage.spilledResults ?? 0) + 1;
          emit({ type: 'context_spilled', name: call.name, path: spill.path });
        }
        content = spill.content;
      }

      // Same call, same output, and the earlier output is still in context: do not send it twice.
      if (result.ok && !hint) {
        const digest = hashText(content);
        const prev = seen.get(signature);
        if (prev && prev.hash === digest && prev.msg.content === prev.full) {
          prev.count++;
          usage.dedupedResults++;
          content = JSON.stringify({ ok: true, result: { unchanged: true, summary: `Same result as your identical earlier ${call.name} call (still above in this conversation). Nothing changed; use that output instead of calling again.` } });
          if (prev.count >= REPEAT_LIMIT) stuck = true;
          emit({ type: 'deduped', name: call.name });
          messages.push(protocol.resultMessage(call, content));
          continue;
        }
        const msg = protocol.resultMessage(call, content);
        messages.push(msg);
        seen.set(signature, { hash: digest, msg, full: content, count: 1 });
        continue;
      }
      messages.push(protocol.resultMessage(call, content));
    }

    if (compressToolResults(messages, compression)) emit({ type: 'context_compressed' });
    if (signal?.aborted) return { content: '', stopReason: 'aborted', steps, usage };
    if (stuck) return { content: '', stopReason: 'stuck', steps, usage };

    // Terminal tools (126): a turn whose every call succeeded on a terminal tool completes
    // the job — the tool's summary IS the final answer, so no second model call is spent
    // summarising it. Guards, in the same spirit as the no-tool-calls branch above: a live
    // note that arrived mid-turn is answered first; a pending verify reminder or an
    // unconfirmed checklist is never skipped. Otherwise the loop just iterates again.
    const terminalSummary = terminalSummaryOf(turnResults, registry);
    if (terminalSummary !== null && !tracker?.hasPending() && !(assist.checklist?.length && !confirmed && assist.weakModel)) {
      const lateNotes = notesQueue.drain();
      if (lateNotes.length) {
        injectNotes(lateNotes);
      } else {
        emit({ type: 'terminal_tool', tools: turnResults.map((r) => r.name) });
        return { content: terminalSummary, stopReason: 'done', steps, usage };
      }
    }
  }
}

export { AgentError };
