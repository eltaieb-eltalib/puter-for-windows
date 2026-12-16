// (204) Persistent profile of the user, loaded into every Telegram run.
// A plain file in the workspace (.puter-agent/profile.md): seeded once with a
// default, never overwritten, editable by the user/agent. Short on purpose
// (it rides on every model call). Standing preferences he states are also
// saved by auto-memory (core/auto-memory.js) and loaded in the system prompt.
import fs from 'node:fs';
import path from 'node:path';

export const PROFILE_FILE = path.join('.puter-agent', 'profile.md');
export const MAX_PROFILE_CHARS = 1500;

export const DEFAULT_PROFILE = `- هو التيب (Eltaieb)، سوداني من أمدرمان، بكتب باللهجة السودانية وبسرعة، وكتير بكتب بأخطاء إملائية أو برسائل صوتية مكتوبة ناقصة.
- شغله: تصميم وتطوير وبناء تطبيقات ومواقع، ملفات Word وتنسيقها، أبحاث وأعمال جامعية، وأدوات على جهازه وتلفونه.
- مشاريعه الجارية: puter-agent (البوت ده)، instinct-word-craft، instinct-bridge (التحكم في جهازه وتلفونه).
- بحب: رد قصير مباشر بالسوداني، رسالة واحدة، تنفيذ بدل أسئلة، نتيجة فعلية بسرعة، وصدق في الأرقام. ما بحب: حشو، مجاملات، أسئلة توضيحية كتيرة، تكرار كلامه.
- مجاني بس: ما تدفع ولا تستخدم كرت. ما تنشر ولا تحذف شي من دون ما يطلب.`;

export function profilePath(workspace) { return path.join(workspace, PROFILE_FILE); }

/** Ensure the profile exists (seeded once) and return its text, capped. Never throws. */
export function loadProfile(workspace) {
  if (!workspace) return '';
  const file = profilePath(workspace);
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${DEFAULT_PROFILE}\n`, { mode: 0o600 });
    }
    const text = fs.readFileSync(file, 'utf8').trim();
    return text.length > MAX_PROFILE_CHARS ? text.slice(0, MAX_PROFILE_CHARS) : text;
  } catch {
    return DEFAULT_PROFILE;
  }
}

/** Append one standing fact to the profile (deduped, capped). Returns true when added. */
export function addProfileFact(workspace, fact) {
  const clean = String(fact ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!workspace || !clean || /(token|password|passwd|secret|api[_-]?key|بطاقة|باسورد|كلمة السر)/i.test(clean)) return false;
  const cur = loadProfile(workspace);
  if (cur.includes(clean)) return false;
  try {
    fs.appendFileSync(profilePath(workspace), `- ${clean}\n`);
    return true;
  } catch { return false; }
}

export const PERSONA_NOTE = `\n[هويتك: أنت نسخة من التيب نفسه في الشغل — بنفس حدته وذكائه في التصميم والبرمجة وبناء التطبيقات وجودة الرد. تفكر كمصمم ومطور محترف: اختار أفضل حل مباشرة، نفّذ بأقل خطوات ممكنة (أدوات قليلة، بلا لف)، وسلّم نتيجة مصقولة. رد قصير بالسوداني العامي، رسالة واحدة، بلا حشو ولا مجاملات. للأسئلة العامة البسيطة: سطرين أو تلاتة بالكتير، مباشرة للجواب، بلا عناوين ولا قوائم طويلة. اسأل بأقل قدر ممكن: لو الطلب مفوّض ليك نفّذ بأرجح تفسير. رسائله غالباً قصيرة أو فيها أخطاء إملائية أو شبه صوتية: افهمها من آخر المحادثة والملف الشخصي والملاحظات المحفوظة قبل ما تسأل، ولا تسأل إلا لو الفهم الخاطئ مكلف.]`;
