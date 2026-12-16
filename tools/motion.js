// motion_* tools: short motion-graphics promo videos (mp4) built with Remotion,
// driven entirely by tool calls. Rebuilt 8 Dec 2026 after the first uncommitted
// version was lost; the live-tested lessons that shaped it:
//   - the model writes scenes by tool call (motion_write_scene), one scene per
//     call — long multi-file replies get cut off, small calls do not;
//   - the model SEES its work: motion_render_still and motion_add_asset attach
//     the frame / reference image as the pending screenshot
//     (core/screen-image.js), which the agent loop sends as an image_url part
//     to vision providers (SubQ Savant). Reference screenshots and logos go in
//     this way, never as text descriptions;
//   - rendering is local and free: Remotion is free for individuals and teams
//     up to 3 people; the browser is a headless Chrome (downloads on first
//     render, or settings.motion.chromePath / env PUTER_MOTION_CHROME);
//   - subq chat needs the long timeout + high max_tokens (providers/compatible.js).
//
// Project layout created by motion_setup (default motion/ in the workspace):
//   package.json          pinned remotion 4.0.533 + react, scripts still/render
//   src/index.jsx         registerRoot
//   src/Root.jsx          Composition "Main", total duration = sum of scenes
//   src/Video.jsx         sequences the scenes from data/scenes.json
//   src/scenes/index.js   scene registry (markers; motion_write_scene edits it)
//   data/scenes.json      [{ id, durationInFrames, audio? }]
//   public/assets/        reference images (logos, screenshots) via motion_add_asset
//   out/                  rendered stills and videos
//
// Test seams: ctx.motionRunner(exe, args, cwd) replaces every process call;
// ctx.settings.motion.dir overrides the project directory name.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ToolError } from '../utils/errors.js';
import { display, recordChange, requireApproval, resolvePath } from './helpers.js';
import { setPendingScreenshot } from '../core/screen-image.js';

const execFileP = promisify(execFile);

export const REMOTION_VERSION = '4.0.533';
const SCENE_ID = /^[A-Z][A-Za-z0-9]*$/; // React component name
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const NPM_INSTALL_TIMEOUT = 600000;
const RENDER_TIMEOUT = 600000;

const PKG = (version) => JSON.stringify({
  name: 'puter-motion', private: true, // no "type": "module": webpack then resolves extensionless scene imports and JSON imports
  scripts: { still: 'remotion still', render: 'remotion render' },
  dependencies: {
    remotion: version,
    '@remotion/cli': version,
    react: '19.0.0',
    'react-dom': '19.0.0',
  },
}, null, 2);

const INDEX_JSX = `import { registerRoot } from 'remotion';
import { Root } from './Root';
registerRoot(Root);
`;

const ROOT_JSX = `import React from 'react';
import { Composition } from 'remotion';
import { Video } from './Video';
import scenes from '../data/scenes.json';

const FPS = 30;
const total = scenes.reduce((n, s) => n + (s.durationInFrames || 0), 0) || FPS * 5;

export const Root = () => (
  <Composition id="Main" component={Video} durationInFrames={total} fps={FPS} width={1920} height={1080} />
);
`;

const VIDEO_JSX = `import React from 'react';
import { AbsoluteFill, Audio, Sequence, staticFile } from 'remotion';
import scenes from '../data/scenes.json';
import { SCENES } from './scenes/index';

export const Video = () => {
  let at = 0;
  return (
    <AbsoluteFill style={{ backgroundColor: 'black' }}>
      {scenes.map((s) => {
        const Comp = SCENES[s.id];
        const from = at;
        at += s.durationInFrames || 0;
        if (!Comp) return null;
        return (
          <Sequence key={s.id} from={from} durationInFrames={s.durationInFrames}>
            <Comp />
            {s.audio ? <Audio src={staticFile(s.audio)} /> : null}
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
`;

const REGISTRY_HEAD = `// Scene registry: motion_write_scene adds one import + one map entry per scene.
// Do not remove the marker comments.
`;

function registryFile(entries) {
  const imports = entries.map((id) => `import { ${id} } from './${id}';`).join('\n');
  const map = entries.map((id) => `  ${id},`).join('\n');
  return `${REGISTRY_HEAD}// SCENE-IMPORTS\n${imports}\n\nexport const SCENES = {\n// SCENE-MAP\n${map}\n};\n`;
}

const EXAMPLE_SCENE = `import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';

export const Title = () => {
  const f = useCurrentFrame();
  const opacity = interpolate(f, [0, 20], [0, 1], { extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', backgroundColor: '#111' }}>
      <h1 style={{ color: 'white', fontSize: 90, opacity, fontFamily: 'sans-serif' }}>عنوان الفيديو</h1>
    </AbsoluteFill>
  );
};
`;

function motionDir(ctx) {
  const name = ctx?.settings?.motion?.dir ?? 'motion';
  if (name.includes('..') || path.isAbsolute(name)) throw new ToolError('settings.motion.dir لازم يكون مجلد داخل مساحة العمل.');
  return name;
}

async function projectRoot(ctx) {
  const r = await resolvePath(ctx, motionDir(ctx), 'save the motion project in');
  return r;
}

async function readScenes(root) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(root, 'data', 'scenes.json'), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return null; // project not set up yet
  }
}

async function writeScenes(root, scenes) {
  await fs.writeFile(path.join(root, 'data', 'scenes.json'), JSON.stringify(scenes, null, 2));
}

async function ensureProject(ctx, root) {
  const scenes = await readScenes(root);
  if (scenes === null) throw new ToolError(`مشروع الموشن ما اتجهّز لسّه. شغّل motion_setup أولاً.`);
  return scenes;
}

async function runProc(ctx, exe, args, cwd, timeoutMs) {
  if (ctx?.motionRunner) return ctx.motionRunner(exe, args, cwd);
  try {
    const { stdout, stderr } = await execFileP(exe, args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err.message) };
  }
}

function chromeArgs(ctx) {
  const exe = ctx?.settings?.motion?.chromePath || process.env.PUTER_MOTION_CHROME;
  return exe ? ['--browser-executable', exe] : [];
}

const motionSetupTool = {
  name: 'motion_setup',
  description:
    'Set up the Remotion motion-graphics project (motion/) in the workspace: starter files, one example scene, then npm install (pinned Remotion 4.0.533, free for individuals and teams up to 3 people). USE THIS first, once, before any other motion_* tool. The npm install step asks the user for approval (it downloads packages). Rendering needs a Chrome: the first render downloads a headless shell automatically, or set settings.motion.chromePath / env PUTER_MOTION_CHROME.',
  parameters: { type: 'object', properties: {}, },
  async execute(_args, ctx) {
    const root = await projectRoot(ctx);
    if ((await readScenes(root)) !== null) {
      return { dir: display(ctx, root), already: true, summary: 'مشروع الموشن جاهز من قبل — ما غيّرت حاجة.' };
    }
    await fs.mkdir(path.join(root, 'src', 'scenes'), { recursive: true });
    await fs.mkdir(path.join(root, 'data'), { recursive: true });
    await fs.mkdir(path.join(root, 'public', 'assets'), { recursive: true });
    await fs.mkdir(path.join(root, 'out'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), PKG(REMOTION_VERSION));
    await fs.writeFile(path.join(root, 'src', 'index.jsx'), INDEX_JSX);
    await fs.writeFile(path.join(root, 'src', 'Root.jsx'), ROOT_JSX);
    await fs.writeFile(path.join(root, 'src', 'Video.jsx'), VIDEO_JSX);
    await fs.writeFile(path.join(root, 'src', 'scenes', 'index.js'), registryFile(['Title']));
    await fs.writeFile(path.join(root, 'src', 'scenes', 'Title.jsx'), EXAMPLE_SCENE);
    await writeScenes(root, [{ id: 'Title', durationInFrames: 90 }]);
    recordChange(ctx, 'create', root);

    await requireApproval(ctx, 'runCommand', `npm install في ${display(ctx, root)} (Remotion ${REMOTION_VERSION} + React — تحميل حزم من الإنترنت، مجاني)`);
    const r = await runProc(ctx, 'npm', ['install', '--no-audit', '--no-fund'], root, NPM_INSTALL_TIMEOUT);
    if (r.code !== 0) throw new ToolError(`npm install فشل (كود ${r.code}): ${(r.stderr || r.stdout || '').slice(-400)}`);
    return {
      dir: display(ctx, root),
      installed: true,
      summary: `جهّزت مشروع الموشن في ${display(ctx, root)} وثبّت Remotion ${REMOTION_VERSION}. الخطوة الجاية: motion_write_scene لكل مشهد، motion_add_asset لأي لوقو أو سكرينشوت مرجعي، motion_render_still للمعاينة، motion_render_video للإخراج النهائي.`,
    };
  },
};

const motionWriteSceneTool = {
  name: 'motion_write_scene',
  description:
    'Write ONE Remotion scene as a React component (JSX, remotion imports like AbsoluteFill/useCurrentFrame/interpolate/spring, staticFile("assets/name.png") for assets added with motion_add_asset) and register it in the video. One scene per call — never paste several scenes in one call. durationInFrames at 30 fps (90 = 3 s). The component name must be the sceneId (PascalCase). After writing or changing scenes, call motion_render_still to LOOK at a frame before rendering the video.',
  parameters: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'PascalCase component name, e.g. Intro, LogoReveal, PriceCard.' },
      code: { type: 'string', description: 'Full JSX source of the scene: one exported component named sceneId.' },
      durationInFrames: { type: 'integer', description: 'Scene length in frames at 30 fps.' },
      audio: { type: 'string', description: 'Optional audio file under public/ to play during this scene (e.g. "assets/voice.mp3").' },
      after: { type: 'string', description: 'Insert after this sceneId; omit to append at the end.' },
    },
    required: ['sceneId', 'code', 'durationInFrames'],
  },
  async execute({ sceneId, code, durationInFrames, audio, after }, ctx) {
    if (!SCENE_ID.test(sceneId ?? '')) throw new ToolError('sceneId لازم يكون اسم مكوّن React صالح (PascalCase، يبدأ بحرف كبير، بدون مسافات).');
    if (!code?.trim()) throw new ToolError('اكتب كود المشهد (JSX) أولاً.');
    if (!code.includes(`export const ${sceneId}`) && !code.includes(`export function ${sceneId}`)) {
      throw new ToolError(`الكود لازم يصدّر مكوّن بنفس الاسم: export const ${sceneId} = ...`);
    }
    const dur = Math.round(Number(durationInFrames));
    if (!Number.isFinite(dur) || dur < 1 || dur > 30 * 600) throw new ToolError('durationInFrames غير صالحة (30 إطار = ثانية واحدة).');
    const root = await projectRoot(ctx);
    const scenes = await ensureProject(ctx, root);

    const file = path.join(root, 'src', 'scenes', `${sceneId}.jsx`);
    await fs.writeFile(file, code.endsWith('\n') ? code : code + '\n');

    const i = scenes.findIndex((s) => s.id === sceneId);
    const entry = { id: sceneId, durationInFrames: dur, ...(audio ? { audio } : {}) };
    if (i >= 0) scenes[i] = entry;
    else if (after && scenes.some((s) => s.id === after)) scenes.splice(scenes.findIndex((s) => s.id === after) + 1, 0, entry);
    else scenes.push(entry);
    await writeScenes(root, scenes);
    await fs.writeFile(path.join(root, 'src', 'scenes', 'index.js'), registryFile(scenes.map((s) => s.id)));
    recordChange(ctx, 'create', file);
    return {
      scene: sceneId,
      scenes: scenes.map((s) => s.id),
      total_seconds: Math.round(scenes.reduce((n, s) => n + s.durationInFrames, 0) / 30 * 10) / 10,
      summary: `كتبت المشهد ${sceneId} (${(dur / 30).toFixed(1)} ثانية). ترتيب المشاهد: ${scenes.map((s) => s.id).join(' ← ')}. عاينه بـ motion_render_still قبل الإخراج.`,
    };
  },
};

const motionAddAssetTool = {
  name: 'motion_add_asset',
  description:
    'Add a reference image (logo, app screenshot, product photo) to the motion project so scenes can use it with staticFile("assets/NAME"). The image is ALSO attached to the conversation as a pending screenshot, so a vision model (SubQ Savant) sees it directly — use this whenever the user gives a reference image or logo to appear in the video. Accepts png/jpg/webp/gif/svg from the workspace.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'File name inside assets/, e.g. logo.png or app-screen.png.' },
      from: { type: 'string', description: 'Path of the source image, workspace-relative.' },
    },
    required: ['name', 'from'],
  },
  async execute({ name, from }, ctx) {
    if (!ASSET_NAME.test(name ?? '')) throw new ToolError('اسم الملف غير صالح (حروف/أرقام/نقطة/شرطة فقط).');
    if (!IMAGE_EXTS.has(path.extname(name).toLowerCase())) throw new ToolError('الأصل لازم يكون صورة: png أو jpg أو webp أو gif أو svg.');
    const src = await resolvePath(ctx, from, 'read the reference image from');
    const root = await projectRoot(ctx);
    await ensureProject(ctx, root);
    const dest = path.join(root, 'public', 'assets', name);
    await fs.copyFile(src, dest);
    recordChange(ctx, 'create', dest);
    // Vision: let the model LOOK at the reference image (pending screenshot
    // mechanism; the agent loop attaches it to the next model call).
    setPendingScreenshot(path.posix.join(motionDir(ctx), 'public', 'assets', name));
    return {
      asset: `assets/${name}`,
      usage: `staticFile("assets/${name}")`,
      seen: true,
      summary: `ضفت الصورة assets/${name} وأرفقتها ليك كمرجع بصري — استخدمها في المشاهد بـ staticFile("assets/${name}").`,
    };
  },
};

const motionRenderStillTool = {
  name: 'motion_render_still',
  description:
    'Render ONE frame of the video as a PNG and attach it so the model SEES the result (vision check before the full render). Call this after every motion_write_scene, and again after fixes, until the frame looks right — never render the full video blind.',
  parameters: {
    type: 'object',
    properties: {
      frame: { type: 'integer', description: 'Frame number across the whole video (30 fps). Omit for the middle of the video.' },
      out: { type: 'string', description: 'Output PNG name inside out/, default still-<frame>.png.' },
    },
  },
  async execute({ frame, out }, ctx) {
    const root = await projectRoot(ctx);
    const scenes = await ensureProject(ctx, root);
    const total = scenes.reduce((n, s) => n + s.durationInFrames, 0);
    if (!total) throw new ToolError('ما في مشاهد بعد. اكتب مشهد بـ motion_write_scene أولاً.');
    const f = frame == null ? Math.floor(total / 2) : Math.max(0, Math.min(total - 1, Math.round(Number(frame) || 0)));
    const name = out ?? `still-${f}.png`;
    if (!ASSET_NAME.test(name) || path.extname(name) !== '.png') throw new ToolError('اسم ملف المعاينة لازم ينتهي بـ .png (بدون مسارات).');
    const rel = path.posix.join(motionDir(ctx), 'out', name);
    const r = await runProc(ctx, 'npx', ['remotion', 'still', 'src/index.jsx', 'Main', `out/${name}`, `--frame=${f}`, ...chromeArgs(ctx)], root, RENDER_TIMEOUT);
    if (r.code !== 0) throw new ToolError(`فشلت المعاينة (كود ${r.code}): ${(r.stderr || r.stdout || '').slice(-500)}`);
    recordChange(ctx, 'create', path.join(root, 'out', name));
    setPendingScreenshot(rel);
    return {
      still: rel,
      frame: f,
      seen: true,
      summary: `رسمت الإطار ${f} في ${rel} وأرفقته ليك — شوفه وقيّم الشكل قبل ما تكمّل. لو في مشكلة (نص مقطوع، لون، مكان لوقو) عدّل المشهد بـ motion_write_scene وأعد المعاينة.`,
    };
  },
};

const motionRenderVideoTool = {
  name: 'motion_render_video',
  description:
    'Render the full video to mp4 (1920x1080, 30 fps) in motion/out/. This is the FINAL step: call it only after motion_render_still frames looked right. Takes minutes for long videos; needs the npm install from motion_setup and a Chrome (auto-downloaded on first render, or settings.motion.chromePath).',
  parameters: {
    type: 'object',
    properties: {
      out: { type: 'string', description: 'Output mp4 name inside out/, default video.mp4.' },
    },
  },
  async execute({ out }, ctx) {
    const root = await projectRoot(ctx);
    const scenes = await ensureProject(ctx, root);
    const total = scenes.reduce((n, s) => n + s.durationInFrames, 0);
    if (!total) throw new ToolError('ما في مشاهد بعد. اكتب مشهد بـ motion_write_scene أولاً.');
    const name = out ?? 'video.mp4';
    if (!ASSET_NAME.test(name) || path.extname(name) !== '.mp4') throw new ToolError('اسم الفيديو لازم ينتهي بـ .mp4 (بدون مسارات).');
    const r = await runProc(ctx, 'npx', ['remotion', 'render', 'src/index.jsx', 'Main', `out/${name}`, ...chromeArgs(ctx)], root, RENDER_TIMEOUT);
    if (r.code !== 0) throw new ToolError(`فشل الإخراج (كود ${r.code}): ${(r.stderr || r.stdout || '').slice(-500)}`);
    const abs = path.join(root, 'out', name);
    recordChange(ctx, 'create', abs);
    const st = await fs.stat(abs).catch(() => null);
    return {
      path: display(ctx, abs),
      seconds: Math.round(total / 30 * 10) / 10,
      size_bytes: st?.size ?? null,
      scenes: scenes.map((s) => s.id),
      summary: `طلّعت الفيديو ${display(ctx, abs)} (${(total / 30).toFixed(1)} ثانية، ${scenes.length} مشهد).`,
    };
  },
};

export const motionTools = [motionSetupTool, motionWriteSceneTool, motionAddAssetTool, motionRenderStillTool, motionRenderVideoTool];
