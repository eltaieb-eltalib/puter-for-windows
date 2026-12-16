// Policy engine for the QEMU backend (rules shared with the VM control tool: same patterns and defaults). Decisions: allow | ask | deny.
// Text seen on the screen is never a source of permission. "ask" is turned into puter's per-action approval
// by tools/computer.js (computerRisky: asked every time, "always" never sticks).

export const DEFAULT_RULES = {
  denyActions: [],
  askActions: [],
  askKeys: ['ctrl+alt+delete', 'ctrl+alt+del'],
  // [pattern, flags] on typed text: card numbers, destructive commands, passwords.
  askTextPatterns: [
    ['\\b(?:\\d[ -]?){13,19}\\b', ''],
    ['\\b(format|diskpart|del\\s+/[sq]|rd\\s+/s|rmdir\\s+/s|shutdown)\\b', 'i'],
    ['\\bpassword\\b|كلمة\\s*(?:ال)?مرور', 'i'],
  ],
  denyTextPatterns: [],
};

const toRe = (p) => (Array.isArray(p) ? new RegExp(p[0], p[1] ?? '') : new RegExp(String(p), 'i'));

export function createPolicy(overrides = {}) {
  const r = { ...DEFAULT_RULES, ...(overrides ?? {}) };
  const ask = r.askTextPatterns.map(toRe);
  const deny = r.denyTextPatterns.map(toRe);
  return {
    rules: r,
    /** action: a puter action name (click, type, key, ...) or a VM-tool one (left_click, type, key, hold_key, ...). */
    check(action, { text, keys } = {}) {
      if (r.denyActions.includes(action)) return { verdict: 'deny', reason: `action ${action} is disabled by policy` };
      if (action === 'type' || action === 'guest_run') {
        const t = String(text ?? '');
        for (const re of deny) if (re.test(t)) return { verdict: 'deny', reason: `text matches a forbidden pattern (${re.source})` };
        for (const re of ask) if (re.test(t)) return { verdict: 'ask', reason: `text looks sensitive (${re.source})` };
      }
      if (action === 'key' || action === 'hold_key') {
        const combo = String(keys ?? '').split('+').map((p) => p.trim().toLowerCase()).join('+');
        if (r.askKeys.includes(combo)) return { verdict: 'ask', reason: `key combination ${combo}` };
      }
      if (r.askActions.includes(action)) return { verdict: 'ask', reason: `action ${action} requires approval` };
      return { verdict: 'allow', reason: '' };
    },
  };
}
