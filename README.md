# Puter Agent for Windows

> وكيل ذكاء اصطناعي مستقل وخفيف للطرفية (Terminal) على ويندوز — مبني على Puter.js و Node.js.

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.3-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6?logo=windows&logoColor=white)](#)
[![Version](https://img.shields.io/badge/version-v0.3.0-blue)](package.json)
[![License](https://img.shields.io/badge/license-MIT-green)](package.json)

---

## ما هو؟

**Puter Agent** وكيل برمجي مستقل (Autonomous Coding Agent) بيشتغل من الطرفية: بيقرأ ويكتب ويعدّل ملفات مشروعك، بينفّذ أوامر، بيبحث في الإنترنت، وبيتحكم في المتصفح وسطح المكتب والجهاز الافتراضي — كل ده في حلقة واحدة: **لاحظ ← نفّذ ← تحقق**.

## المميزات

- **وضعيات عمل متعددة:** `plan` (قراءة وتحليل فقط)، `ask` (موافقة قبل الأفعال الحساسة)، `auto` (تنفيذ كامل).
- **مزوّدو نماذج كتير:** Puter (افتراضي)، Gemini، OpenAI، Anthropic، DeepSeek، OpenRouter، Groq، Mistral، xAI، Cerebras، Together، Fireworks، Ollama، LM Studio وغيرها.
- **أدوات غنية:** قراءة/كتابة/تعديل الملفات، تنفيذ أوامر، بحث في الويب، متصفح، تحكم بسطح المكتب، مستندات Word (`docx_*`)، صور، والجهاز الافتراضي (QEMU).
- **دعم MCP:** ربط سيرفرات Model Context Protocol (مثل GitHub MCP) عبر `config/settings.json`.
- **مهارات (Skills) وإضافات (Plugins):** مهارات جاهزة تتحمّل عند الحاجة، وإضافات من `plugins/`.
- **ذاكرة طويلة المدى و Workflows:** حفظ المهام المتكررة واستئناف المهام الطويلة.
- **بوت تيليجرام:** تشغيل الوكيل كبوت على تيليجرام.
- **دعم العربية وRTL** في المستندات والتقارير.

## المتطلبات

- **Windows 10/11**
- **Node.js ≥ 20.3** ([تحميل](https://nodejs.org))
- مفتاح API لمزوّد النموذج اللي هتستخدمه (Puter أو غيره)

## التثبيت

```powershell
# 1. استنسخ المشروع
git clone https://github.com/eltaieb-eltalib/puter-for-windows.git
cd puter-for-windows

# 2. نصّب الحزم
npm install

# 3. جهّز ملف الإعدادات
copy .env.example .env
# افتح .env وضع مفتاح الـ API بتاعك (مثلاً PUTER_AUTH_TOKEN)
```

> ⚠️ **مهم:** `vendor/wordcraft/bin/` (أداة مستندات Word) غير مرفوعة على GitHub بسبب حجمها. لو محتاج أدوات `docx_*`، هتحتاج تثبّت `wordcraft-cli.exe` في المسار ده، أو تبنيها من المصدر.

## التشغيل

```powershell
# تشغيل تفاعلي (الطرفية)
npm start
# أو
node index.js

# تشغيل أمر واحد بدون تفاعل
node index.js -p "اعمل لي صفحة HTML فيها آلة حاسبة"

# وضع القراءة فقط (خطة بدون تعديل)
node index.js --mode plan

# فتح واجهة الويب
"افتح puter web.cmd"

# تشغيل كبوت تيليجرام
npm run telegram
```

### الخيارات الأساسية

| الخيار | الوصف |
|---|---|
| `-w, --workspace <folder>` | المجلد اللي الوكيل يقدر يقرأ ويكتب فيه (الافتراضي `./workspace`) |
| `-m, --model <id>` | اسم النموذج |
| `--mode <plan\|ask\|auto>` | وضع التشغيل |
| `-p, --prompt <text>` | طلب واحد ثم خروج |
| `--access <workspace\|ask\|full>` | مستوى الوصول |
| `--telegram` | تشغيل كبوت تيليجرام |
| `-h, --help` | المساعدة |

## الإعداد

- `.env` — المفاتيح والإعدادات البيئية (انظر [`.env.example`](.env.example)).
- `config/settings.json` — إعدادات الوكيل والأدوات وسيرفرات MCP.
- `config/connect.json` — إعداد المزوّد المتصل.

## هيكل المشروع

```
puter-for-windows/
├── index.js            # نقطة الدخول
├── core/               # المحرك: الوكيل، الجلسات، MCP، المهارات...
├── tools/              # الأدوات (ملفات، أوامر، ويب، مستندات...)
├── providers/          # مزوّدو النماذج
├── plugins/            # الإضافات
├── skills/             # المهارات الجاهزة
├── config/             # الإعدادات
├── web/                # واجهة الويب
├── terminal/           # واجهة الطرفية
├── security/           # الصلاحيات وحماية المسارات
├── workspace/          # مساحة عمل الوكيل
└── vendor/             # مكتبات مدمجة (wordcraft)
```

## الأمان

- الوكيل بيشتغل داخل `workspace` بس افتراضياً، وأي وصول برة يحتاج موافقة.
- الأفعال الحساسة (حذف، تثبيت، إرسال، دفع...) بتحتاج تأكيد من المستخدم في وضع `ask`.
- **لا ترفع ملف `.env` أبداً** لأي مستودع — هو مستبعد بالفعل في `.gitignore`.

## المساهمة

1. اعمل Fork للمستودع.
2. اعمل فرع جديد: `git checkout -b feature/my-feature`
3. ارفع تعديلاتك: `git commit -m "Add my feature"` ثم `git push`
4. افتح Pull Request.

## الترخيص

MIT
