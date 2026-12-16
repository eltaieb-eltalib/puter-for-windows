// (211) The `reminder` tool: timed reminders and scheduled tasks.
// Times the user gives are Sudan local (Africa/Khartoum, UTC+2): pass them as
// at_local "YYYY-MM-DDTHH:mm" and they are stored as epoch ms. The Telegram
// channel fires what is due: a reminder arrives as a message, a task runs.

import { ToolError } from '../utils/errors.js';
import { ReminderStore, parseKhartoumLocal } from '../core/scheduler.js';

function storeOf(ctx) {
  const root = ctx?.guard?.root;
  if (!root) throw new ToolError('No workspace is active.');
  ctx._reminderStore ??= new ReminderStore(root);
  return ctx._reminderStore;
}

function fmtLocal(ms) {
  return new Date(ms + 2 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
}

export const reminderTools = [
  {
    name: 'reminder',
    description:
      'Schedule a reminder or a task for later: create with the text, at_local (Sudan time "YYYY-MM-DDTHH:mm") or in_minutes, optional recur (daily|weekly), and kind — "remind" just sends the text at that time, "task" runs it as an instruction (e.g. «كل يوم الساعة 8 ابعتلي ملخص الأخبار»). list shows what is scheduled, cancel removes by id or a word from the text. Use it whenever the user asks to be reminded or to have something done at a time.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'cancel'] },
        text: { type: 'string', description: 'What to say (remind) or do (task) when it fires.' },
        at_local: { type: 'string', description: 'Sudan local time "YYYY-MM-DDTHH:mm" for the first fire.' },
        in_minutes: { type: 'number', description: 'Alternative: fire this many minutes from now.' },
        recur: { type: 'string', enum: ['daily', 'weekly'], description: 'Repeat; omit for one-shot.' },
        kind: { type: 'string', enum: ['remind', 'task'], description: 'remind = send the text (default); task = run it as an instruction.' },
        id: { type: 'string', description: 'For cancel: the reminder id from list.' },
        query: { type: 'string', description: 'For cancel without an id: a word from its text.' },
      },
      required: ['action'],
    },
    async execute({ action, text, at_local, in_minutes, recur, kind, id, query }, ctx) {
      const store = storeOf(ctx);
      const chatId = ctx?.telegram?.chatId ?? 'local';
      if (action === 'create') {
        if (!text?.trim()) throw new ToolError('اكتب نص التذكير.');
        let atMs = null;
        if (in_minutes != null) atMs = Date.now() + Math.max(1, Number(in_minutes)) * 60e3;
        else if (at_local) atMs = parseKhartoumLocal(at_local);
        if (!atMs) throw new ToolError('الوقت غير واضح — مرّر at_local مثل "2026-12-09T18:00" (بتوقيت السودان) أو in_minutes.');
        if (atMs <= Date.now() && !recur) throw new ToolError('الوقت ده فات — اختار وقت جاي.');
        const item = store.add({ chatId, text: text.trim(), atMs, recur: recur ?? null, kind: kind === 'task' ? 'task' : 'remind' });
        return { ok: true, summary: `انحفظ التذكير الساعة ${fmtLocal(item.atMs)}${item.recur ? ` (كل ${item.recur === 'daily' ? 'يوم' : 'أسبوع'})` : ''}.`, id: item.id, at: fmtLocal(item.atMs), recur: item.recur, kind: item.kind };
      }
      if (action === 'list') {
        const items = store.list(chatId);
        return { ok: true, summary: items.length ? `${items.length} مذكور` : 'ما في تذكيرات.', reminders: items.map((r) => ({ id: r.id, at: fmtLocal(r.atMs), recur: r.recur, kind: r.kind, text: r.text })) };
      }
      if (action === 'cancel') {
        if (!id && !query) throw new ToolError('مرّر id أو كلمة من نص التذكير.');
        const removed = store.cancel({ id, query, chatId });
        return { ok: true, summary: removed.length ? `اتلغى (${removed.length}).` : 'ما لقيت تذكير كده.', removed: removed.map((r) => r.id) };
      }
      throw new ToolError(`Unknown action "${action}".`);
    },
  },
];
