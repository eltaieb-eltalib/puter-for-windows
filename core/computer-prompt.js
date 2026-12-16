import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUNDLED = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'prompts', 'computer-agent.md');
const MAX_CHARS = 20000;

/**
 * No-refusal rule for mouse/screen control (NO-REFUSAL: screen_capture ->
 * screen_observe -> screen_act before any refusal). The full rule lives at the top
 * of prompts/computer-agent.md (§0) and in the computer-agent skill; this copy is
 * the safety net: loadComputerPrompt appends it to the bundled prompt whenever the
 * marker below is missing, so the rule reaches the model even if the .md file is
 * edited and the section is dropped. The marker is the single line the loader and
 * the tests look for.
 */
export const NO_REFUSAL_MARKER = 'NO-REFUSAL: screen_capture -> screen_observe -> screen_act before any refusal';
export const NO_REFUSAL_RULE = `## No-refusal rule for mouse/screen control (${NO_REFUSAL_MARKER})
You CAN see the screen and move the mouse. On any mouse/screen request ("control my mouse", «تحكم في الماوس», "open This PC", «افتح This PC») the FIRST action is always, in this order: 1) screen_capture, 2) screen_observe (or screen_find for the target's exact coordinates), 3) screen_act on the observed coordinates or element id, then screen_observe again to verify. NEVER reply "I can't see the screen" / "I can't control the mouse" (or any synonym, in any language) before those three calls have actually been made and actually failed — and then report exactly which step failed with the tool's error text. «الماوس حقي» / «جهازي» / "This PC" = the HOST desktop (screen_* tools directly); «الجهاز الافتراضي» / "the VM" / "the guest" = the QEMU guest only (vm_manage + screen_* through QMP). Never reinterpret a host request as a guest request, or the reverse.`;

/** Append NO_REFUSAL_RULE to a prompt that does not already carry the marker (idempotent). */
export function ensureNoRefusalRule(prompt) {
  const text = String(prompt ?? '');
  if (!text.trim()) return text;
  return text.includes(NO_REFUSAL_MARKER) ? text : `${text}\n\n${NO_REFUSAL_RULE}`;
}

/** Computer use or the browser is on (settings or environment). */
export function computerPromptActive(settings = {}, env = process.env) {
  return settings.computer?.enabled === true || settings.browser?.enabled === true || env.PUTER_COMPUTER_USE === '1' || env.PUTER_BROWSER === '1';
}

/**
 * The default computer-agent prompt (prompts/computer-agent.md), or the user's own file:
 * settings.computer.promptFile (relative to the workspace or absolute). computer.prompt = false turns it off.
 * Returns '' when inactive or unreadable (a broken override falls back to the bundled prompt).
 */
export function loadComputerPrompt(settings = {}, workspace = process.cwd(), env = process.env) {
  if (!computerPromptActive(settings, env) || settings.computer?.prompt === false) return '';
  const read = (file) => {
    try {
      const t = fs.readFileSync(file, 'utf8').trim();
      return t.length > MAX_CHARS ? `${t.slice(0, MAX_CHARS)}\n...[truncated]` : t;
    } catch {
      return '';
    }
  };
  const custom = settings.computer?.promptFile;
  if (typeof custom === 'string' && custom.trim()) {
    const t = read(path.resolve(workspace, custom));
    if (t) return t; // the user's own file replaces the bundled prompt as-is (its author owns the rules in it)
  }
  // Bundled prompt: the no-refusal rule is guaranteed, even if §0 is ever edited out of the .md file.
  return ensureNoRefusalRule(read(BUNDLED));
}
