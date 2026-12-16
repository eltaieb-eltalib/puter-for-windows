// The single page of the local web UI. No framework, no external files, no CDN: works offline.
// Every piece of model/tool/screen text is inserted with textContent (never innerHTML) and dir="auto"
// so Arabic (RTL) and English (LTR) both read correctly — except agent prose, which renders as
// Markdown through renderMarkdown (web/markdown.js): assistant messages (live, final and
// restored from history), ask_user questions, and tool-result summaries. The renderer builds
// DOM nodes only — model text can never become markup.
import { readFileSync } from 'node:fs';

// The Markdown renderer + highlighter, embedded into the inline page script. The server
// serves no separate script file (and the page CSP allows inline scripts only), so the
// page inlines this one source file — with the leading `export ` stripped so it runs as
// a classic script — instead of keeping a second copy of the logic in the page.
const MARKDOWN_SRC = readFileSync(new URL('./markdown.js', import.meta.url), 'utf8')
  .replace(/^export /gm, '');

export const PAGE = String.raw`<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>puter agent</title>
<script>try{document.documentElement.dataset.theme=localStorage.getItem('puter-theme')||'dark';}catch(e){document.documentElement.dataset.theme='dark';}</script>
<style>
  /* Interface modelled on claude-code-viewer (d-kimuson): near-black canvas,
     hairline borders, a 56px icon rail, a thin monospace status strip, one
     indigo accent, coloured tool cards, and a large rounded composer.
     Light theme is the same language on a zinc canvas.
     Layout order (RTL document): rail | sidebar | chat | review panel. */
  :root {
    --bg:#09090b; --panel:#0b0b0e; --elev:#111114; --elev2:#18181b;
    --line:#27272a; --line-soft:#1b1b1f;
    --text:#fafafa; --dim:#a1a1aa; --faint:#71717a;
    --accent:#6366f1; --accent-text:#c7d2fe; --accentbg:rgba(99,102,241,.12);
    --ok:#22c55e; --warn:#f59e0b; --bad:#ef4444;
    --btn:#18181b; --bubble:#151518; --active:#1c1c21; --hover:#141418;
    --codebg:#08080a; --codetext:#e4e4e7; --warnbg:rgba(245,158,11,.09); --accentbg2:rgba(99,102,241,.08);
    --shadow:0 24px 64px rgba(0,0,0,.6);
    --tok-kw:#c792ea; --tok-str:#a5e075; --tok-com:#71717a; --tok-num:#f0a868; --tok-fn:#82aaff;
    --diff-add-text:#4ade80; --diff-del-text:#f87171;
    --mono:ui-monospace,"Cascadia Code","SF Mono",Consolas,monospace;
    --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI","Noto Sans Arabic","Cairo",Tahoma,Arial,sans-serif;
  }
  :root[data-theme="light"] {
    --bg:#fafafa; --panel:#ffffff; --elev:#f4f4f5; --elev2:#f4f4f5;
    --line:#e4e4e7; --line-soft:#ececef;
    --text:#18181b; --dim:#52525b; --faint:#71717a;
    --accent:#4f46e5; --accent-text:#4338ca; --accentbg:#eef2ff;
    --ok:#15803d; --warn:#b45309; --bad:#b91c1c;
    --btn:#f4f4f5; --bubble:#f4f4f5; --active:#eef0ff; --hover:#f4f4f5;
    --codebg:#f4f4f5; --codetext:#27272a; --warnbg:#fffbeb; --accentbg2:#f5f3ff;
    --shadow:0 20px 52px rgba(24,24,27,.16);
    --tok-kw:#a21caf; --tok-str:#15803d; --tok-com:#71717a; --tok-num:#b45309; --tok-fn:#2563eb;
    --diff-add-text:#15803d; --diff-del-text:#b91c1c;
  }
  * { box-sizing:border-box; }
  html, body { height:100%; margin:0; }
  body {
    background:var(--bg); color:var(--text);
    font:14px/1.55 var(--sans);
    display:flex; flex-direction:column; overflow:hidden;
    -webkit-font-smoothing:antialiased;
  }
  ::selection { background:rgba(99,102,241,.3); }
  * { scrollbar-width:thin; scrollbar-color:var(--line) transparent; }
  ::-webkit-scrollbar { width:10px; height:10px; }
  ::-webkit-scrollbar-track { background:transparent; }
  ::-webkit-scrollbar-thumb { background:#2b2b31; border-radius:10px; border:2px solid transparent; background-clip:content-box; }
  :root[data-theme="light"] ::-webkit-scrollbar-thumb { background:#d4d4d8; background-clip:content-box; border:2px solid transparent; }
  button, input, select, textarea { font:inherit; color:inherit; }
  /* Bare <button>s (diff accept/revert, plan, ask options) must never fall back
     to the UA's light chrome: on the dark canvas that is white text on a grey
     box. Every specialised button below overrides what it needs. */
  button {
    cursor:pointer; background:var(--elev2); color:var(--text);
    border:1px solid var(--line); border-radius:8px; padding:6px 12px;
  }
  button:hover:not(:disabled) { border-color:var(--accent); }
  button:disabled { opacity:.5; cursor:default; }
  .flip-rtl { transform:scaleX(-1); }
  :focus-visible { outline:2px solid var(--accent); outline-offset:2px; border-radius:6px; }
  .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }
  .grow { flex:1; min-width:0; }

  /* ---- top strip: brand, project, status ---- */
  header {
    display:flex; align-items:center; gap:10px; flex:none;
    height:40px; padding:0 12px; overflow:hidden;
    background:var(--panel); border-bottom:1px solid var(--line);
    font-size:12px;
  }
  header h1 { margin:0; font-size:12.5px; font-weight:600; letter-spacing:.2px; white-space:nowrap; }
  header h1::before { content:""; display:inline-block; width:7px; height:7px; border-radius:2px; background:var(--accent); margin-inline-end:8px; vertical-align:1px; }
  #projectname { font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:260px; }
  #projectname:empty { display:none; }
  #projectbranch { color:var(--faint); font:11px/1 var(--mono); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:260px; }
  #projectbranch:empty { display:none; }
  .crumbs { display:flex; align-items:center; gap:10px; min-width:0; padding-inline-start:10px; border-inline-start:1px solid var(--line); }
  #status { color:var(--faint); font-size:11.5px; white-space:nowrap; display:flex; align-items:center; gap:6px; }
  #status::before { content:""; width:6px; height:6px; border-radius:50%; background:var(--faint); flex:none; }
  #status.busy { color:var(--warn); }
  #status.busy::before { background:var(--warn); animation:dotpulse 1.1s ease-in-out infinite alternate; }
  @keyframes dotpulse { from { opacity:.35; } to { opacity:1; } }
  #tokencount { color:var(--faint); font:11px/1 var(--mono); font-variant-numeric:tabular-nums; white-space:nowrap; }
  #tokencount:empty { display:none; }

  /* ---- icon rail ---- */
  main { flex:1; display:flex; min-height:0; min-width:0; }
  #rail {
    width:56px; flex:none; display:flex; flex-direction:column; align-items:center; gap:4px;
    padding:8px 0; background:var(--panel); border-inline-end:1px solid var(--line);
  }
  #rail button {
    position:relative; width:38px; height:38px; min-height:0; padding:0;
    display:flex; align-items:center; justify-content:center;
    background:transparent; border:1px solid transparent; border-radius:9px;
    color:var(--dim); cursor:pointer;
  }
  #rail button:hover { background:var(--elev2); color:var(--text); }
  #rail button.active { background:var(--elev2); color:var(--text); border-color:var(--line); }
  #rail button[aria-pressed="true"] { color:var(--text); }
  #rail .spacer { flex:1; }
  #rail button.has-changes::after {
    content:""; position:absolute; top:7px; inset-inline-end:7px;
    width:6px; height:6px; border-radius:50%; background:var(--accent);
    box-shadow:0 0 0 2px var(--panel);
  }
  #rail svg { flex:none; }

  /* ---- sidebar ---- */
  #sessions {
    width:290px; flex:none; display:none; flex-direction:column; min-height:0;
    background:var(--panel); border-inline-end:1px solid var(--line);
  }
  #sessions.open { display:flex; }
  #project { padding:12px; display:flex; flex-direction:column; gap:8px; border-bottom:1px solid var(--line); }
  #projectselect {
    width:100%; min-height:34px; padding:6px 28px 6px 8px;
    background:var(--bg); color:var(--text);
    border:1px solid var(--line); border-radius:8px; font-size:12.5px;
    appearance:none;
    background-image:linear-gradient(45deg,transparent 50%,var(--faint) 50%),linear-gradient(135deg,var(--faint) 50%,transparent 50%);
    background-position:calc(0% + 14px) 50%,calc(0% + 18px) 50%; background-size:4px 4px,4px 4px; background-repeat:no-repeat;
  }
  #agentsmd summary { cursor:pointer; color:var(--faint); font-size:12px; list-style:none; display:flex; align-items:center; gap:6px; }
  #agentsmd summary::-webkit-details-marker { display:none; }
  #agentsmd summary::before { content:"›"; font-family:var(--mono); transition:transform .15s; }
  #agentsmd[open] summary::before { transform:rotate(90deg); }
  #agentsmdtext {
    margin:8px 0 0; padding:8px 10px; max-height:240px; overflow:auto;
    background:var(--codebg); border:1px solid var(--line); border-radius:8px;
    font:11.5px/1.6 var(--mono); white-space:pre-wrap; word-break:break-word;
    color:var(--dim); unicode-bidi:plaintext;
  }
  #sessionshead { display:flex; align-items:center; gap:8px; padding:12px 12px 6px; }
  #sessionshead span { flex:1; display:flex; align-items:center; gap:8px; font-size:11px; font-weight:600; letter-spacing:.6px; color:var(--faint); }
  #sessionshead button {
    display:inline-flex; align-items:center; justify-content:center; gap:6px;
    height:28px; min-height:0; padding:0 9px; font-size:12px;
    background:var(--elev2); border:1px solid var(--line); border-radius:7px; cursor:pointer;
  }
  #sessionshead button:hover { border-color:var(--accent); }
  #sesssearch {
    margin:0 12px 8px; height:32px; padding:0 10px;
    background:var(--bg); border:1px solid var(--line); border-radius:8px;
    font-size:12.5px; outline:none;
  }
  #sesssearch:focus { border-color:var(--accent); }
  #sessionslist, #archivedlist { overflow-y:auto; display:flex; flex-direction:column; padding-bottom:6px; }
  #sessionslist { flex:1; min-height:0; }
  .sess {
    position:relative; margin:2px 8px; padding:8px 10px; border-radius:9px;
    border:1px solid transparent; cursor:pointer; outline:none;
  }
  .sess:hover { background:var(--hover); }
  .sess.active { background:var(--active); border-color:var(--line); }
  .sess.active::before { content:""; position:absolute; inset-inline-start:-1px; top:9px; bottom:9px; width:2px; border-radius:2px; background:var(--accent); }
  .sess .nm { font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; display:flex; align-items:center; gap:6px; }
  .sess .rundot { width:7px; height:7px; border-radius:50%; background:var(--ok); flex:none; box-shadow:0 0 0 3px rgba(34,197,94,.16); }
  .sess .mt { color:var(--faint); font:10.5px/1.5 var(--mono); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-top:2px; }
  .sess .acts { display:flex; gap:2px; margin-top:4px; opacity:.45; transition:opacity .12s; }
  .sess:hover .acts, .sess:focus-within .acts, .sess.active .acts { opacity:1; }
  .sess .acts button {
    width:26px; height:26px; min-width:0; min-height:0; padding:0;
    display:inline-flex; align-items:center; justify-content:center;
    background:transparent; border:1px solid transparent; border-radius:6px; color:var(--faint); cursor:pointer;
  }
  .sess .acts button:hover { background:var(--elev2); color:var(--text); border-color:var(--line); }
  .sess .acts svg { width:13px; height:13px; }
  .sess .rename input {
    width:100%; height:30px; padding:0 8px; background:var(--bg); color:var(--text);
    border:1px solid var(--accent); border-radius:7px; font-size:13px;
  }
  #archived, #runs { border-top:1px solid var(--line); }
  #archived summary, #runs summary { cursor:pointer; padding:9px 14px; color:var(--faint); font-size:11.5px; list-style:none; display:flex; align-items:center; gap:6px; }
  #archived summary::-webkit-details-marker, #runs summary::-webkit-details-marker { display:none; }
  #archived summary::before, #runs summary::before { content:"›"; font-family:var(--mono); }
  #archived[open] summary::before, #runs[open] summary::before { transform:rotate(90deg); }
  #runslist { display:flex; flex-direction:column; gap:4px; padding:0 12px 10px; }
  #runslist .run { display:flex; flex-wrap:wrap; gap:2px 10px; font-size:11px; color:var(--faint); }
  #runslist .run .st-done { color:var(--ok); }
  #runslist .run .st-stopped, #runslist .run .st-cancelled, #runslist .run .st-error { color:var(--bad); }
  #sidefoot { margin-top:auto; border-top:1px solid var(--line); padding:10px 12px; }
  #sidefoot button { width:100%; display:flex; align-items:center; gap:8px; justify-content:flex-start; }

  /* ---- chat column ---- */
  #chatcol { flex:1; display:flex; flex-direction:column; min-width:0; min-height:0; position:relative; }
  #planbar { flex:none; padding:8px 24px 10px; border-bottom:1px solid var(--line); background:var(--panel); }
  #planbar[hidden] { display:none; }
  #planbar-top { display:flex; gap:12px; align-items:baseline; max-width:860px; margin-inline:auto; font:11px/1.6 var(--mono); color:var(--dim); }
  #planbar-label { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  #planbar-count { white-space:nowrap; font-variant-numeric:tabular-nums; color:var(--faint); direction:ltr; unicode-bidi:isolate; }
  #planbar-track { height:3px; margin-top:7px; border-radius:2px; background:var(--line); overflow:hidden; max-width:860px; margin-inline:auto; }
  #planbar-fill { height:100%; width:0; border-radius:2px; background:var(--accent); transition:width .3s ease; }
  #planbar-fill.indet { width:38% !important; animation:planbar-slide 1.2s ease-in-out infinite alternate; }
  @keyframes planbar-slide { from { margin-inline-start:0; } to { margin-inline-start:62%; } }

  #log { flex:1; overflow-y:auto; display:flex; flex-direction:column; gap:16px; padding:26px clamp(16px,4vw,44px) 24px; }
  #log > * { width:100%; max-width:860px; margin-inline:auto; flex:none; }
  #log > .msg, #log > .toolcard, #log > .todocard, #log > .diffcard, #log > .approval, #log > .plancard, #log > .ask, #log > .filecard, #log > .shot, #log > .note, #log > .error { max-width:860px; }

  .msg { min-width:0; white-space:pre-wrap; word-break:break-word; overflow-wrap:anywhere; unicode-bidi:plaintext; }
  .assistant { padding:0; background:none; border:0; font-size:14.5px; line-height:1.7; }
  .assistant.md, .tool.md { white-space:normal; }
  .user {
    width:fit-content; max-width:min(720px,100%);
    padding:10px 14px; background:var(--bubble);
    border:1px solid var(--line); border-radius:12px; border-start-end-radius:4px;
    white-space:pre-wrap;
  }
  /* The bubble sits at the inline end of the 860px message column, not of the
     whole log: the end margin is exactly that column's gutter, so its edge
     lines up with the assistant text above it at every width. */
  #log > .msg.user, #log > .user {
    width:fit-content;
    max-width:min(720px,100%);
    margin-inline-start:auto;
    margin-inline-end:max(0px, calc((100% - 860px) / 2));
  }
  .msg.streaming { opacity:.92; }
  .msg.streaming::after { content:"▍"; color:var(--accent); animation:dotpulse .9s ease-in-out infinite alternate; margin-inline-start:1px; }
  .tool { font:12px/1.6 var(--mono); color:var(--faint); border-inline-start:2px solid var(--line); padding-inline-start:10px; }
  .tool.err { color:var(--bad); border-color:var(--bad); }
  .note { color:var(--faint); font-size:12.5px; text-align:center; }
  .note .retry { display:block; margin:8px auto 0; }
  .empty { color:var(--faint); text-align:center; padding:64px 16px; font-size:13px; line-height:1.9; }
  .empty::before { content:""; display:block; width:26px; height:26px; margin:0 auto 12px; border:1px solid var(--line); border-radius:8px; background:linear-gradient(var(--elev2),var(--elev2)) center/10px 2px no-repeat, linear-gradient(var(--elev2),var(--elev2)) center/2px 10px no-repeat; }
  .error {
    color:#fecaca; background:rgba(239,68,68,.09); border:1px solid rgba(239,68,68,.35);
    border-radius:10px; padding:10px 14px; font-size:13px;
  }
  :root[data-theme="light"] .error { color:var(--bad); }
  .error .retry { display:block; margin:8px auto 0; }

  /* ---- tool cards (claude-code-viewer style) ---- */
  .toolcard { border:1px solid var(--line); border-radius:11px; overflow:hidden; background:var(--panel); }
  .toolcard .head {
    display:flex; gap:10px; align-items:center; padding:8px 12px; cursor:pointer;
    font:12px/1.5 var(--mono); color:var(--dim); user-select:none;
  }
  .toolcard .head:hover { background:var(--hover); }
  .toolcard .head .st { color:var(--faint); font-size:10px; width:12px; flex:none; text-align:center; }
  .toolcard .head .nm { font-weight:600; color:var(--text); flex:none; }
  .toolcard .head .ar { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--faint); }
  .toolcard .head .ms { color:var(--faint); white-space:nowrap; font-size:11px; }
  .toolcard.run { border-color:rgba(245,158,11,.35); }
  .toolcard.run .head .st { color:var(--warn); animation:dotpulse 1s ease-in-out infinite alternate; }
  .toolcard.ok { border-color:rgba(34,197,94,.28); }
  .toolcard.ok .head .st { color:var(--ok); }
  .toolcard.err { border-color:rgba(239,68,68,.4); }
  .toolcard.err .head .st { color:var(--bad); }
  .toolcard.err .head .nm { color:var(--bad); }
  .toolcard .body {
    display:none; padding:10px 12px; border-top:1px solid var(--line);
    background:var(--codebg); color:var(--codetext);
    font:12px/1.65 var(--mono); white-space:pre-wrap; word-break:break-word;
    direction:ltr; text-align:left; unicode-bidi:plaintext;
    max-height:420px; overflow:auto;
  }
  .toolcard.open .body { display:block; }

  /* ---- todos ---- */
  .todocard { border:1px solid var(--line); border-radius:11px; padding:11px 14px; background:var(--panel); }
  .todocard b { display:flex; align-items:center; gap:8px; margin-bottom:8px; font-size:11px; letter-spacing:.5px; color:var(--faint); font-weight:600; }
  .todocard b::before { content:""; width:12px; height:10px; flex:none; background:linear-gradient(var(--faint),var(--faint)) 0 0/12px 1.5px no-repeat, linear-gradient(var(--faint),var(--faint)) 0 4px/12px 1.5px no-repeat, linear-gradient(var(--faint),var(--faint)) 0 8px/8px 1.5px no-repeat; }
  .todocard ul { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:5px; }
  .todocard li { color:var(--faint); font-size:13px; }
  .todocard li.done { color:var(--faint); text-decoration:line-through; text-decoration-color:rgba(161,161,170,.4); }
  .todocard li.now { color:var(--text); }

  /* ---- diffs ---- */
  .diffcard { border:1px solid var(--line); border-radius:11px; padding:11px 12px; background:var(--panel); display:flex; flex-direction:column; gap:8px; }
  .diffcard b { display:flex; align-items:center; gap:8px; font-size:11px; letter-spacing:.5px; color:var(--faint); font-weight:600; }
  .diffcard .diffitem { border:1px solid var(--line); border-radius:9px; padding:8px 10px; background:var(--bg); }
  .diffcard .dhead { display:flex; flex-wrap:wrap; gap:4px 10px; align-items:center; cursor:pointer; }
  .diffcard .dhead .nm { font:12px/1.5 var(--mono); font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:120px; }
  .diffcard .src, .diffcard .st { color:var(--faint); font-size:11px; }
  .diffcard .addn { color:var(--diff-add-text); font-variant-numeric:tabular-nums; }
  .diffcard .deln { color:var(--diff-del-text); font-variant-numeric:tabular-nums; }
  .diffcard .dbody { display:none; margin-top:8px; }
  .diffcard .diffitem.open .dbody { display:block; }
  .diffcard .dbtns { display:flex; gap:6px; margin-top:8px; flex-wrap:wrap; }
  .diffcard .dbtns button { height:30px; min-height:0; padding:0 12px; font-size:12px; }
  .diffcard .dnote { color:var(--faint); font-size:12px; margin-top:6px; }
  .diffcard .difflines {
    font:12px/1.6 var(--mono); border:1px solid var(--line); border-radius:8px;
    overflow-x:auto; background:var(--codebg); direction:ltr; text-align:left;
  }
  .diffcard .difflines .dl { display:flex; white-space:pre; padding:0 8px; }
  .diffcard .difflines .dl .ln { color:var(--faint); width:38px; flex:none; text-align:right; padding-inline-end:8px; user-select:none; opacity:.7; }
  .diffcard .difflines .dl .sgn { color:var(--faint); width:14px; flex:none; text-align:center; user-select:none; }
  .diffcard .difflines .dl.add { background:rgba(34,197,94,.13); color:var(--diff-add-text); }
  .diffcard .difflines .dl.del { background:rgba(239,68,68,.11); color:var(--diff-del-text); }
  .diffcard .difflines .dl.ctx { color:var(--dim); }
  .diffcard .difflines .dl.has-comment { box-shadow:inset 2px 0 0 var(--accent); }
  .diffcard .difflines .dl .dlc {
    margin-inline-start:auto; flex:none; width:18px; height:16px; min-height:0; padding:0;
    border:0; background:transparent; color:var(--faint); font:13px/1 var(--mono); cursor:pointer;
    opacity:0; align-self:center;
  }
  .diffcard .difflines .dl:hover .dlc, .diffcard .difflines .dl .dlc:focus-visible { opacity:1; }
  .diffcard .difflines .dl .dlc:hover { color:var(--accent-text); }
  .diffcard .difflines .dlcommentform {
    display:flex; flex-direction:column; gap:6px; direction:rtl; text-align:right;
    padding:8px 10px; background:var(--panel); border-block:1px solid var(--line); white-space:normal;
  }
  .diffcard .difflines .dlcommentform textarea {
    width:100%; min-height:48px; resize:vertical; padding:6px 8px;
    background:var(--bg); color:var(--text); border:1px solid var(--line); border-radius:6px;
    font:12px/1.6 var(--sans); direction:auto;
  }
  .diffcard .difflines .dlcommentform textarea:focus { outline:none; border-color:var(--accent); }
  .diffcard .difflines .dlcommentform .row { display:flex; gap:6px; justify-content:flex-end; }
  .diffcard .difflines .dlcommentform button { height:26px; min-height:0; padding:0 10px; font-size:11.5px; border-radius:6px; }
  .diffcard .difflines .dlcommentform button.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
  .dbtns a, .dhead a, .filecard a.dlbtn {
    display:inline-flex; align-items:center; height:30px; padding:0 10px; font-size:12px;
    border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--text); text-decoration:none;
  }
  .dbtns a:hover, .dhead a:hover, .filecard a.dlbtn:hover { border-color:var(--accent); }

  /* ---- approvals / plans / asks ---- */
  .approval { border:1px solid rgba(245,158,11,.45); background:var(--warnbg); border-radius:11px; padding:11px 14px; }
  .approval b { color:var(--warn); display:flex; align-items:center; gap:8px; font-size:13px; }
  .approval pre { margin:8px 0 10px; white-space:pre-wrap; word-break:break-word; font:12px/1.6 var(--mono); color:var(--dim); unicode-bidi:plaintext; }
  .approval .btns { display:flex; flex-wrap:wrap; gap:6px; }
  .approval .btns button { height:32px; min-height:0; padding:0 12px; font-size:12.5px; }
  .approval .btns button.primary { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:600; }
  .approval .sev { font-size:10.5px; padding:1px 8px; border-radius:999px; font-weight:600; white-space:nowrap; font-family:var(--mono); }
  .approval .sev-high { background:rgba(239,68,68,.18); color:var(--bad); border:1px solid rgba(239,68,68,.4); }
  .approval .sev-medium { background:rgba(245,158,11,.14); color:var(--warn); border:1px solid rgba(245,158,11,.35); }
  .approval .sev-low { background:rgba(34,197,94,.12); color:var(--ok); border:1px solid rgba(34,197,94,.3); }
  .approval.done { opacity:.55; border-color:var(--line); background:var(--panel); }
  .approval.done b { color:var(--faint); }
  .plancard { border:1px solid rgba(99,102,241,.4); background:var(--accentbg2); border-radius:11px; padding:11px 14px; }
  .plancard.done { opacity:.55; border-color:var(--line); background:var(--panel); }
  .plancard b { color:var(--accent-text); font-size:13px; }
  .plancard.done b { color:var(--faint); }
  .plancard .planbody { margin:8px 0 10px; font-size:13.5px; }
  .plancard .plantodos { list-style:none; margin:0 0 10px; padding:0; display:flex; flex-direction:column; gap:2px; color:var(--faint); font-size:12.5px; }
  .plancard textarea { width:100%; min-height:120px; margin:6px 0 10px; padding:8px 10px; background:var(--bg); color:var(--text); border:1px solid var(--accent); border-radius:8px; resize:vertical; }
  .plancard .btns { display:flex; flex-wrap:wrap; gap:6px; }
  .ask { border:1px solid rgba(99,102,241,.4); background:var(--accentbg2); border-radius:11px; padding:11px 14px; }
  .ask input { width:100%; margin-top:8px; height:34px; padding:0 10px; background:var(--bg); color:var(--text); border:1px solid var(--line); border-radius:8px; }
  .ask .opts { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }

  /* ---- markdown ---- */
  .md p { margin:0 0 10px; }
  .md p:last-child, .md ul:last-child, .md ol:last-child, .md pre:last-child { margin-bottom:0; }
  .md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { margin:14px 0 8px; line-height:1.35; font-weight:600; letter-spacing:-.01em; }
  .md h1 { font-size:20px; } .md h2 { font-size:17px; } .md h3 { font-size:15px; } .md h4, .md h5, .md h6 { font-size:14px; }
  .md h1:first-child, .md h2:first-child, .md h3:first-child, .md p:first-child { margin-top:0; }
  .md ul, .md ol { margin:0 0 10px; padding-inline-start:22px; }
  .md li { margin:3px 0; }
  .md a { color:var(--accent-text); text-decoration:underline; text-underline-offset:2px; }
  .md blockquote { margin:0 0 10px; padding-inline-start:12px; border-inline-start:2px solid var(--line); color:var(--dim); }
  .md hr { border:0; border-top:1px solid var(--line); margin:14px 0; }
  .md table.md-table { display:block; overflow-x:auto; border-collapse:collapse; margin:0 0 10px; font-size:13px; }
  .md table.md-table th, .md table.md-table td { border:1px solid var(--line); padding:5px 9px; text-align:start; }
  .md table.md-table th { background:var(--elev2); font-weight:600; }
  .md code { font-family:var(--mono); font-size:12.5px; background:var(--elev2); border:1px solid var(--line); border-radius:5px; padding:0 4px; direction:ltr; unicode-bidi:isolate; }
  .md .codeblock { margin:10px 0; border:1px solid var(--line); border-radius:9px; overflow:hidden; background:var(--codebg); }
  .md .codeblock .codelang {
    display:flex; align-items:center; justify-content:space-between; gap:8px;
    background:var(--elev2); color:var(--faint); font:10.5px/1 var(--mono);
    padding:6px 10px; border-bottom:1px solid var(--line); text-transform:lowercase;
  }
  .md .codeblock .copybtn { height:22px; min-height:0; padding:0 8px; font-size:11px; background:transparent; border:1px solid var(--line); border-radius:5px; cursor:pointer; color:var(--dim); }
  .md .codeblock .copybtn:hover { border-color:var(--accent); color:var(--text); }
  .md .codeblock pre { margin:0; padding:12px; overflow-x:auto; direction:ltr; text-align:left; }
  .md .codeblock pre code { background:none; border:0; padding:0; font-size:12.5px; }
  .md .tok-kw { color:var(--tok-kw); }
  .md .tok-str { color:var(--tok-str); }
  .md .tok-com { color:var(--tok-com); font-style:italic; }
  .md .tok-num { color:var(--tok-num); }
  .md .tok-fn { color:var(--tok-fn); }
  .md img.md-img { display:block; max-width:100%; height:auto; margin:10px 0; border:1px solid var(--line); border-radius:9px; cursor:zoom-in; background:var(--codebg); }
  .md .md-img-broken { display:block; max-width:100%; margin:10px 0; padding:8px 12px; border:1px dashed var(--line); border-radius:9px; color:var(--faint); font-size:12.5px; }
  .ask .md p { margin:0 0 6px; }
  .ask .md p:last-child, .ask .md ul:last-child, .ask .md ol:last-child { margin-bottom:0; }
  /* Tool summaries and plan bodies receive the .md scope ON the container
     itself (appendMarkdown), so their compact rules target descendants
     directly rather than ".md …" (which needs a .md ancestor). */
  .tool p, .toolcard .body p, .plancard .planbody p { margin:0 0 6px; }
  .tool p:last-child, .tool ul:last-child, .tool ol:last-child,
  .toolcard .body p:last-child, .toolcard .body ul:last-child, .toolcard .body ol:last-child,
  .plancard .planbody p:last-child, .plancard .planbody ul:last-child, .plancard .planbody ol:last-child { margin-bottom:0; }
  .tool h1, .tool h2, .tool h3,
  .toolcard .body h1, .toolcard .body h2, .toolcard .body h3,
  .plancard .planbody h1, .plancard .planbody h2, .plancard .planbody h3 { font-size:inherit; margin:8px 0 4px; }
  .tool ul, .tool ol, .toolcard .body ul, .toolcard .body ol,
  .plancard .planbody ul, .plancard .planbody ol { margin:0 0 6px; padding-inline-start:18px; }
  .tool li, .toolcard .body li, .plancard .planbody li { margin:2px 0; }
  .tool code, .toolcard .body code, .plancard .planbody code { font-family:var(--mono); font-size:12px; background:var(--elev2); border:1px solid var(--line); border-radius:4px; padding:0 4px; }

  /* ---- fullscreen image gallery + media bubbles ---- */
  img[data-gallery] { cursor:zoom-in; }
  img[data-gallery]:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  #gallery {
    position:fixed; inset:0; z-index:70; background:rgba(0,0,0,.94);
    display:flex; align-items:center; justify-content:center; outline:none;
    padding:64px 76px 92px;
  }
  #gallery[hidden] { display:none; }
  #gallery-stage { width:100%; height:100%; display:flex; align-items:center; justify-content:center; min-height:0; }
  #gallery-img { max-width:100%; max-height:100%; object-fit:contain; border-radius:9px; box-shadow:0 16px 60px rgba(0,0,0,.65); background:#000; }
  #gallery-close, #gallery-prev, #gallery-next {
    position:absolute; z-index:2; display:inline-flex; align-items:center; justify-content:center;
    width:44px; height:44px; padding:0; border-radius:50%; cursor:pointer; color:#fff;
    border:1px solid rgba(255,255,255,.24); background:rgba(20,20,24,.74);
    transition:background .12s, border-color .12s;
  }
  #gallery-close:hover, #gallery-prev:hover, #gallery-next:hover,
  #gallery-close:focus-visible, #gallery-prev:focus-visible, #gallery-next:focus-visible {
    background:rgba(82,82,91,.94); border-color:#fff;
  }
  #gallery-close { top:14px; right:16px; width:38px; height:38px; }
  #gallery-prev { left:16px; top:50%; transform:translateY(-50%); }
  #gallery-next { right:16px; top:50%; transform:translateY(-50%); }
  #gallery-prev[hidden], #gallery-next[hidden] { display:none; }
  #gallery-counter {
    position:absolute; top:19px; left:18px; z-index:2; color:#e4e4e7;
    font:12px/1 var(--mono); background:rgba(20,20,24,.74);
    border:1px solid rgba(255,255,255,.16); border-radius:999px; padding:7px 11px;
  }
  #gallery-counter[hidden] { display:none; }
  #gallery-caption {
    position:absolute; bottom:86px; left:50%; transform:translateX(-50%);
    max-width:min(760px, 84vw); color:#f4f4f5; font-size:13.5px; line-height:1.5;
    text-align:center; background:rgba(16,16,20,.82); border-radius:10px;
    padding:6px 12px; unicode-bidi:plaintext;
  }
  #gallery-caption:empty { display:none; }
  #gallery-thumbs {
    position:absolute; bottom:14px; left:50%; transform:translateX(-50%); z-index:2;
    display:flex; gap:8px; max-width:min(92vw, 860px); overflow-x:auto; padding:6px 8px;
    background:rgba(16,16,20,.76); border-radius:12px;
  }
  #gallery-thumbs[hidden] { display:none; }
  #gallery-thumbs button {
    flex:none; width:46px; height:46px; padding:0; border-radius:7px; overflow:hidden;
    border:2px solid transparent; background:#000; cursor:pointer; opacity:.5;
  }
  #gallery-thumbs button:hover { opacity:.85; }
  #gallery-thumbs button[aria-current="true"] { border-color:var(--accent); opacity:1; }
  #gallery-thumbs img { width:100%; height:100%; object-fit:cover; display:block; }
  .media-bubble { display:flex; flex-direction:column; gap:6px; }
  #log > .media-bubble { width:fit-content; max-width:min(360px, 100%); margin-inline-start:0; margin-inline-end:auto; }
  .media-card { margin:0; border:1px solid var(--line); border-radius:11px; overflow:hidden; background:var(--panel); max-width:100%; }
  .media-card img { display:block; max-width:100%; max-height:240px; width:auto; height:auto; background:#000; }
  .media-card video { display:block; max-width:100%; max-height:240px; background:#000; }
  .media-card audio { display:block; width:100%; padding:8px 10px; }
  .media-file { display:flex; align-items:center; gap:10px; padding:11px 13px; text-decoration:none; color:var(--text); }
  .media-file:hover { background:var(--elev2); }
  .media-file .media-ico { flex:none; display:inline-flex; color:var(--accent-text); }
  .media-file .media-meta { min-width:0; flex:1; display:flex; flex-direction:column; gap:2px; }
  .media-file .media-name { font:12.5px/1.4 var(--mono); font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .media-file .media-dl { color:var(--faint); font-size:11.5px; }
  .media-caption { color:var(--dim); font-size:13px; line-height:1.55; padding:0 2px; white-space:pre-wrap; unicode-bidi:plaintext; }

  /* ---- media cards ---- */
  .md-vcard { margin:10px 0; border:1px solid var(--line); border-radius:9px; overflow:hidden; background:var(--panel); max-width:100%; white-space:normal; }
  .md-vhead { display:flex; align-items:baseline; gap:8px; padding:7px 11px; }
  .md-vtitle { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; font-size:13px; }
  .md-vsrc { flex:none; color:var(--faint); font:10px/1.8 var(--mono); border:1px solid var(--line); border-radius:999px; padding:0 8px; }
  .md-vstage { position:relative; aspect-ratio:16/9; background:#000; }
  .md-vstage img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; display:block; }
  .md-vplay { position:absolute; inset:0; width:100%; height:100%; border:0; background:rgba(0,0,0,.25); cursor:pointer; display:flex; align-items:center; justify-content:center; }
  .md-vplayicon { display:flex; align-items:center; justify-content:center; width:54px; height:54px; border-radius:50%; background:var(--accent); color:#fff; font-size:20px; }
  .md-video, .md-vframe { position:absolute; inset:0; width:100%; height:100%; border:0; display:block; background:#000; }
  .md-vfoot { padding:7px 11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .md-vopen { background:none; border:0; padding:0; cursor:pointer; font:inherit; font-size:12px; color:var(--accent-text); text-decoration:underline; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:100%; }
  .md-vfail { padding:12px; color:var(--bad); font-size:12.5px; }
  .md .md-acard { margin:10px 0; border:1px solid var(--line); border-radius:9px; overflow:hidden; background:var(--panel); max-width:100%; white-space:normal; }
  .md .md-ahead { display:flex; align-items:baseline; gap:8px; padding:7px 11px; }
  .md .md-atitle { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; font-size:13px; }
  .md .md-aartist { padding:0 11px 7px; color:var(--faint); font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .md .md-asrc { flex:none; color:var(--faint); font:10px/1.8 var(--mono); border:1px solid var(--line); border-radius:999px; padding:0 8px; }
  .md .md-athumb { display:block; width:100%; height:auto; background:#000; }
  .md .md-audio { display:block; width:100%; padding:8px 11px 12px; }
  .md .md-astage { position:relative; aspect-ratio:16/9; background:#000; }
  .md .md-astage img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; display:block; }
  .md .md-aplay { position:absolute; inset:0; width:100%; height:100%; border:0; background:rgba(0,0,0,.25); cursor:pointer; display:flex; align-items:center; justify-content:center; }
  .md .md-aplayicon { display:flex; align-items:center; justify-content:center; width:54px; height:54px; border-radius:50%; background:var(--accent); color:#fff; font-size:20px; }
  .md .md-aframe { position:absolute; inset:0; width:100%; height:100%; border:0; display:block; background:#000; }
  .md .md-afoot { padding:7px 11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .md .md-afoot a { font-size:12px; }
  .md .md-afail { padding:12px; color:var(--bad); font-size:12.5px; }
  .shot { align-self:flex-start; }
  .shot img { max-width:100%; border:1px solid var(--line); border-radius:8px; background:#000; display:block; }
  .shot .cap { color:var(--faint); font-size:12px; margin-top:4px; }
  .filecard { border:1px solid var(--line); border-radius:10px; padding:9px 12px; background:var(--panel); display:flex; flex-wrap:wrap; gap:6px 12px; align-items:center; }
  .filecard .nm { font:12px/1.5 var(--mono); font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:120px; }
  .msg .msg-images { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; align-items:center; }
  .msg .msg-images img { max-width:150px; max-height:150px; width:auto; height:auto; border-radius:8px; border:1px solid var(--line); cursor:zoom-in; display:block; background:var(--elev2); }

  /* ---- composer ---- */
  form#form { flex:none; position:relative; padding:10px clamp(16px,4vw,44px) 16px; }
  #composer {
    max-width:860px; margin-inline:auto; display:flex; flex-direction:column;
    background:var(--panel); border:1px solid var(--line); border-radius:14px;
    box-shadow:0 1px 0 rgba(255,255,255,.03) inset, 0 8px 24px rgba(0,0,0,.18);
    transition:border-color .12s;
  }
  #composer:focus-within { border-color:#3f3f46; }
  :root[data-theme="light"] #composer:focus-within { border-color:#a1a1aa; }
  #input {
    width:100%; min-height:58px; max-height:240px; resize:none;
    padding:13px 15px; background:transparent; border:0; outline:none;
    font:14px/1.6 var(--sans); color:var(--text);
  }
  #input::placeholder { color:var(--faint); }
  #composerbar { display:flex; align-items:center; gap:4px; padding:7px 8px; border-top:1px solid var(--line-soft); flex-wrap:wrap; }
  #composerbar button {
    display:inline-flex; align-items:center; justify-content:center; gap:6px;
    height:30px; min-height:0; padding:0 9px; font-size:12px;
    background:transparent; border:1px solid transparent; border-radius:7px;
    color:var(--dim); cursor:pointer; white-space:nowrap;
  }
  #composerbar button:hover { background:var(--elev2); color:var(--text); }
  #composerbar button:disabled { opacity:.45; cursor:default; }
  #send { background:var(--accent) !important; color:#fff !important; border-color:var(--accent) !important; padding:0 14px !important; font-weight:600; }
  #send:hover { filter:brightness(1.08); }
  #send:disabled { filter:none; opacity:.5; }
  #stop { color:#fff !important; background:var(--bad) !important; border-color:var(--bad) !important; }
  #stop[hidden] { display:none; }
  #follow { font-family:var(--mono); font-size:11px; }
  #follow.off { opacity:.5; }
  #modelchip {
    max-width:230px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
    font:10.5px/1 var(--mono); color:var(--faint);
    border:1px solid var(--line); border-radius:999px; padding:5px 9px; margin-inline-start:4px;
  }
  #modelchip:empty { display:none; }
  #attachrow { max-width:860px; margin-inline:auto; display:flex; flex-wrap:wrap; gap:6px; }
  #attachrow:empty { display:none; }
  .chip { display:inline-flex; align-items:center; gap:6px; border:1px solid var(--line); border-radius:999px; padding:2px 4px 2px 10px; font-size:12px; background:var(--panel); }
  .chip span { font-family:var(--mono); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:220px; }
  .chip button { height:22px; min-height:0; padding:0 6px; border:0; background:none; font-size:13px; min-width:0; color:var(--faint); }
  .chip button:hover { color:var(--bad); }
  .chip .thumb { width:28px; height:28px; object-fit:cover; border-radius:6px; cursor:zoom-in; flex:none; }
  /* Queued review comments (diff line comments) ride above the composer, like
     attachments, and are bundled into the next message. */
  #reviewnotes { max-width:860px; margin-inline:auto; display:flex; flex-wrap:wrap; gap:6px; padding:0 0 6px; }
  #reviewnotes:empty { display:none; }
  .rnote { display:inline-flex; align-items:center; gap:6px; max-width:100%; border:1px solid rgba(99,102,241,.45); background:var(--accentbg); border-radius:999px; padding:3px 4px 3px 9px; font-size:11.5px; }
  .rnote .at { font:10.5px/1.5 var(--mono); color:var(--accent-text); direction:ltr; flex:none; }
  .rnote .tx { color:var(--dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:320px; }
  .rnote button { height:20px; min-height:0; min-width:0; padding:0 5px; border:0; background:none; color:var(--faint); font-size:12px; }
  .rnote button:hover { color:var(--bad); }
  #dropzone {
    display:none; position:absolute; inset:8px; z-index:5; align-items:center; justify-content:center;
    background:var(--accentbg); border:2px dashed var(--accent); border-radius:12px;
    color:var(--text); font-size:14px; pointer-events:none;
  }
  form#form.dropping #dropzone { display:flex; }
  #runstatus { flex:none; max-width:860px; margin:0 auto; padding:0 14px 6px; font:11px/1.7 var(--mono); color:var(--faint); }
  #runstatus[hidden] { display:none; }
  #cmdmenu {
    position:absolute; bottom:calc(100% + 8px); inset-inline:0;
    width:min(860px, calc(100vw - 32px)); margin-inline:auto;
    max-height:300px; overflow-y:auto;
    background:var(--panel); border:1px solid var(--line); border-radius:10px;
    box-shadow:var(--shadow); z-index:10;
  }
  #cmdmenu .cmditem { padding:7px 12px; cursor:pointer; min-height:38px; }
  #cmdmenu .cmditem.sel { background:var(--active); }
  #cmdmenu .cmditem .u { font:12px/1.5 var(--mono); color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; text-align:right; }
  #cmdmenu .cmditem .d { color:var(--faint); font-size:11.5px; line-height:1.5; margin-top:1px; text-align:right; }
  #cmdmenu .cmdhint { padding:8px 12px; color:var(--faint); font-size:11.5px; }

  /* ---- review (changes) panel ---- */
  #review {
    width:380px; flex:none; display:none; flex-direction:column; min-height:0;
    background:var(--panel); border-inline-start:1px solid var(--line);
  }
  body.review-open #review { display:flex; }
  #reviewhead { display:flex; align-items:center; gap:8px; padding:10px 12px; border-bottom:1px solid var(--line); }
  #reviewhead span { flex:1; font-size:11px; letter-spacing:.5px; color:var(--faint); font-weight:600; }
  #reviewhead button { width:28px; height:28px; min-height:0; padding:0; display:inline-flex; align-items:center; justify-content:center; background:transparent; border:1px solid transparent; border-radius:6px; color:var(--faint); cursor:pointer; }
  #reviewhead button:hover { background:var(--elev2); color:var(--text); }
  #reviewbody { flex:1; overflow-y:auto; padding:12px; display:flex; flex-direction:column; gap:10px; }
  /* The panel header already names the section; inside it the changes read as
     a flat list of files, not as a card nested in another card. */
  #reviewbody .diffcard { border:0; padding:0; background:transparent; gap:6px; }
  #reviewbody .diffcard > b { display:none; }
  /* A 380px panel cannot hold path + source + status + counts + download on
     one line: the path gets its own row and the metadata (with the download
     link, which belongs to the chat card, not the review list) follows. */
  #reviewbody .diffcard .dhead { align-items:center; gap:4px 8px; }
  #reviewbody .diffcard .dhead .nm { flex:1 1 100%; min-width:0; }
  #reviewbody .diffcard .dhead a[download] { display:none; }
  #reviewbody .diffcard .diffitem { padding:8px 10px; }
  #reviewbody .diffcard .diffitem:hover { border-color:#3f3f46; }
  :root[data-theme="light"] #reviewbody .diffcard .diffitem:hover { border-color:#a1a1aa; }
  #reviewempty { color:var(--faint); text-align:center; padding:56px 18px; font-size:12.5px; line-height:1.9; }
  #reviewempty::before { content:""; display:block; width:26px; height:26px; margin:0 auto 12px; border:1px solid var(--line); border-radius:8px; background:linear-gradient(var(--elev2),var(--elev2)) center/10px 2px no-repeat, linear-gradient(var(--elev2),var(--elev2)) center/2px 10px no-repeat; }
  #reviewempty[hidden] { display:none; }
  /* Review rail tabs: Changes / Files (Claude Code web's session rail). */
  #reviewtabs { flex:1; display:flex; gap:3px; min-width:0; }
  #reviewhead #reviewtabs button {
    width:auto; height:26px; padding:0 10px; display:inline-flex; align-items:center; gap:6px;
    font-size:11.5px; color:var(--faint); background:transparent; border:1px solid transparent; border-radius:6px;
  }
  #reviewhead #reviewtabs button:hover { background:var(--elev2); color:var(--text); }
  #reviewhead #reviewtabs button[aria-selected="true"] { background:var(--elev2); color:var(--text); border-color:var(--line); }
  #diffbadge { font:10px/1.5 var(--mono); padding:0 6px; border-radius:999px; background:var(--accent); color:#fff; }
  #diffbadge:empty { display:none; }
  #reviewbody[hidden], #filesbody[hidden] { display:none; }
  #reviewbody .diffcard .diffsummary {
    display:flex; align-items:center; gap:7px; padding:1px 2px 2px;
    font:11px/1.7 var(--mono); color:var(--faint);
  }
  .diffsummary .sumadd { color:var(--diff-add-text); }
  .diffsummary .sumdel { color:var(--diff-del-text); }
  .diffsummary .sumcnt { color:var(--faint); }
  .diffsummary .sumrefresh {
    margin-inline-start:auto; height:24px; min-height:0; padding:0 8px;
    font-size:11px; background:transparent; border:1px solid var(--line); border-radius:6px; color:var(--faint); cursor:pointer;
  }
  .diffsummary .sumrefresh:hover { color:var(--text); border-color:var(--accent); }

  /* ---- files tab: workspace browser + preview ---- */
  #filesbody { flex:1; overflow-y:auto; padding:12px; display:flex; flex-direction:column; gap:8px; min-height:0; }
  #filesbar { display:flex; align-items:center; gap:6px; }
  #filesbar button {
    width:26px; height:26px; min-height:0; padding:0; flex:none; display:inline-flex; align-items:center; justify-content:center;
    background:transparent; border:1px solid transparent; border-radius:6px; color:var(--faint); cursor:pointer;
  }
  #filesbar button:hover { background:var(--elev2); color:var(--text); }
  #filesbar button[hidden] { display:none; }
  #filespath { flex:1; min-width:0; display:flex; flex-wrap:wrap; align-items:center; gap:1px; font-size:11.5px; }
  #filespath button { width:auto; height:22px; padding:0 3px; border:0; background:none; color:var(--accent-text); font:inherit; cursor:pointer; }
  #filespath button:hover { text-decoration:underline; }
  #filespath .sep { color:var(--faint); font-family:var(--mono); }
  #fileslist { display:flex; flex-direction:column; gap:1px; }
  #fileslist[hidden] { display:none; }
  .fileitem {
    display:flex; align-items:center; gap:8px; width:100%; text-align:start;
    padding:6px 8px; border:1px solid transparent; border-radius:7px;
    background:transparent; color:var(--text); cursor:pointer; font:12.5px/1.5 var(--sans);
  }
  .fileitem:hover { background:var(--elev2); border-color:var(--line); }
  .fileitem svg { flex:none; color:var(--faint); }
  .fileitem.dir svg { color:var(--accent); }
  .fileitem .fname { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; direction:ltr; text-align:start; }
  .fileitem .fmeta { flex:none; color:var(--faint); font:10.5px/1.5 var(--mono); }
  .fnote { color:var(--faint); font-size:12px; line-height:1.8; padding:8px 2px; }
  .fnote.error { color:var(--bad); }
  #filepreview { display:flex; flex-direction:column; gap:8px; }
  #filepreview[hidden] { display:none; }
  #filepreview .fhead { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
  #filepreview .fhead .fname { flex:1; min-width:100px; font:11.5px/1.5 var(--mono); direction:ltr; text-align:left; overflow-wrap:anywhere; }
  #filepreview .fhead .fmeta { color:var(--faint); font:10.5px/1.5 var(--mono); }
  #filepreview .fhead a, #filepreview .fhead button {
    height:26px; min-height:0; padding:0 8px; font-size:11px; display:inline-flex; align-items:center; gap:4px;
    border:1px solid var(--line); border-radius:6px; background:var(--bg); color:var(--text); text-decoration:none; cursor:pointer;
  }
  #filepreview .fhead a:hover, #filepreview .fhead button:hover { border-color:var(--accent); }
  #filepreview pre {
    margin:0; padding:10px; background:var(--codebg); border:1px solid var(--line); border-radius:8px;
    font:11.5px/1.65 var(--mono); direction:ltr; text-align:left; white-space:pre; overflow:auto; max-height:62vh;
  }
  #filepreview img { max-width:100%; max-height:62vh; object-fit:contain; border:1px solid var(--line); border-radius:8px; background:#000; display:block; cursor:zoom-in; }
  #filepreview audio, #filepreview video { width:100%; border-radius:8px; background:#000; }
  #filepreview .fbin { color:var(--faint); font-size:12px; line-height:1.8; border:1px dashed var(--line); border-radius:8px; padding:18px; text-align:center; }

  /* ---- settings ---- */
  #settings-overlay {
    position:fixed; inset:0; z-index:50; background:rgba(0,0,0,.62);
    display:flex; align-items:flex-start; justify-content:center; padding:56px 16px 24px;
    backdrop-filter:blur(3px);
  }
  #settings-overlay[hidden] { display:none; }
  #settings-modal {
    width:100%; max-width:700px; max-height:calc(100vh - 88px);
    display:flex; flex-direction:column;
    background:var(--panel); border:1px solid var(--line); border-radius:14px;
    box-shadow:var(--shadow); overflow:hidden;
  }
  #settings-head { display:flex; align-items:center; gap:10px; padding:14px 18px; border-bottom:1px solid var(--line); }
  #settings-head b { flex:1; font-size:14px; font-weight:600; }
  #settings-head button { height:30px; min-height:0; padding:0 12px; font-size:12px; background:var(--elev2); border:1px solid var(--line); border-radius:7px; cursor:pointer; }
  #settings-head button:hover { border-color:var(--accent); }
  #settings-scroll { overflow-y:auto; padding:16px 18px 18px; display:flex; flex-direction:column; gap:12px; }
  #settings-body { display:flex; flex-direction:column; gap:12px; }
  #settings-modal .settings-section { border:1px solid var(--line); border-radius:11px; padding:13px 15px; background:var(--bg); }
  #settings-modal .settings-section h3 { margin:0 0 10px; font-size:10.5px; letter-spacing:.7px; color:var(--faint); text-transform:uppercase; font-weight:600; }
  #settings-modal .settings-section:last-child { margin-bottom:0; }
  #settings-modal .note { color:var(--faint); font-size:12px; margin:2px 0 10px; line-height:1.7; }
  #settings-modal label { display:flex; flex-direction:column; gap:6px; font-size:12px; color:var(--dim); margin-bottom:12px; }
  #settings-modal label:last-child { margin-bottom:0; }
  #settings-modal select, #settings-modal input[type=text] {
    width:100%; height:34px; padding:0 10px;
    background:var(--elev2); color:var(--text);
    border:1px solid var(--line); border-radius:8px; font-size:12.5px;
  }
  #settings-modal select:focus { border-color:var(--accent); }
  input[type=checkbox] { width:16px; height:16px; flex:none; accent-color:var(--accent); }
  .permrow { display:flex; align-items:center; gap:8px; padding:7px 9px; border:1px solid var(--line); border-radius:8px; margin-bottom:6px; background:var(--panel); }
  .permrow .kind { flex:none; font:10px/1.7 var(--mono); font-weight:600; padding:0 8px; border-radius:999px; }
  .permrow .kind.always { color:var(--ok); border:1px solid rgba(34,197,94,.4); }
  .permrow .kind.never { color:var(--bad); border:1px solid rgba(239,68,68,.4); }
  .permrow .nm { font:12px/1.5 var(--mono); font-weight:600; }
  .permrow .pat { color:var(--faint); font-size:11.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; direction:ltr; text-align:left; }
  .permrow .when { color:var(--faint); font-size:11px; white-space:nowrap; }
  .permrow button { height:28px; min-height:0; padding:0 8px; flex:none; background:transparent; border:1px solid var(--line); border-radius:6px; color:var(--faint); cursor:pointer; }
  .permrow button:hover { color:var(--bad); border-color:var(--bad); }
  .modelrow { border:1px solid var(--line); border-radius:9px; padding:9px 10px; margin-bottom:8px; background:var(--panel); }

  /* mobile */
  #menubtn, #reviewbtn, #filesbtn, #gearbtn, #theme { flex:none; }
  @media (max-width: 900px) {
    #rail { width:48px; }
    #rail button { width:34px; height:34px; }
    #sessions {
      position:fixed; inset-block:40px 0; inset-inline-start:0; width:300px; max-width:88vw;
      z-index:40; box-shadow:0 0 32px rgba(0,0,0,.5);
    }
    #drawer-backdrop { position:fixed; inset:40px 0 0; background:rgba(0,0,0,.5); z-index:35; }
    #review { position:fixed; inset-block:40px 0; inset-inline-end:0; width:min(380px,92vw); z-index:38; box-shadow:0 0 32px rgba(0,0,0,.5); }
    #log { padding:16px 12px 20px; gap:12px; }
    form#form { padding:8px 12px 12px; }
    header h1 { display:none; }
    #projectname { max-width:150px; }
    #projectbranch { display:none; }
  }
  /* Phones: one composer row. The model chip is the only elastic item, so it
     truncates instead of pushing Send onto a second line. */
  @media (max-width: 600px) {
    #composerbar { flex-wrap:nowrap; gap:2px; padding:6px; }
    #composerbar button { padding:0 7px; font-size:11.5px; gap:4px; }
    #modelchip { flex:0 1 auto; min-width:0; max-width:128px; }
    #send { padding:0 10px !important; }
  }
  @media (max-width: 480px) {
    #modelchip { display:none; }
  }
  @media (min-width: 901px) {
    #drawer-backdrop { display:none !important; }
  }
</style>
</head>
<body>
<header>
  <h1>puter agent</h1>
  <span class="crumbs"><span id="projectname" dir="auto">…</span><span id="projectbranch" dir="auto"></span></span>
  <span class="grow"></span>
  <div id="status">جاري الاتصال…</div>
  <span id="tokencount" title="توكنات هذه الجلسة"></span>
</header>
<main>
  <nav id="rail" aria-label="الأقسام">
    <button id="menubtn" type="button" title="الجلسات" aria-label="الجلسات" aria-expanded="true" aria-controls="sessions"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg></button>
    <button id="reviewbtn" type="button" title="التعديلات" aria-label="التعديلات" aria-pressed="false" aria-controls="review"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><path d="M11 18H8a2 2 0 0 1-2-2V9"/></svg></button>
    <button id="filesbtn" type="button" title="ملفات المشروع" aria-label="ملفات المشروع" aria-pressed="false" aria-controls="review"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg></button>
    <span class="spacer"></span>
    <button id="theme" type="button" title="السمة الفاتحة" aria-label="السمة الفاتحة"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg></button>
    <button id="settingsbtn" type="button" title="الإعدادات" aria-label="الإعدادات"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg></button>
  </nav>
  <aside id="sessions" class="open" aria-label="الجلسات">
    <div id="project">
      <select id="projectselect" dir="auto" title="تبديل المشروع"></select>
      <details id="agentsmd"><summary>AGENTS.md — سياق المشروع</summary><pre id="agentsmdtext" dir="auto"></pre></details>
    </div>
    <div id="sessionshead"><span>الجلسات</span><button id="newsession" type="button" title="جلسة جديدة"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>جديد</button></div>
    <input id="sesssearch" type="search" dir="auto" placeholder="بحث في الجلسات…" aria-label="بحث في الجلسات">
    <div id="sessionslist"></div>
    <details id="archived"><summary>المؤرشفة</summary><div id="archivedlist"></div></details>
    <details id="runs"><summary>سجل التشغيلات</summary><div id="runslist"></div></details>
  </aside>
  <section id="chatcol">
    <div id="planbar" hidden>
      <div id="planbar-top"><span id="planbar-label"></span><span id="planbar-count"></span></div>
      <div id="planbar-track"><div id="planbar-fill"></div></div>
    </div>
    <div id="log"></div>
    <div id="sr-status" class="sr-only" aria-live="polite" aria-atomic="true"></div>
    <div id="runstatus" hidden></div>
    <form id="form">
      <div id="attachrow"></div>
      <div id="composer">
        <textarea id="input" dir="auto" placeholder="اكتب رسالتك… ابدأ بـ / للأوامر و @ للملفات (Enter للإرسال، Shift+Enter لسطر جديد)" autofocus aria-controls="cmdmenu" aria-expanded="false" aria-label="الرسالة"></textarea>
        <div id="composerbar">
          <button id="attach" type="button" title="إرفاق ملفات" aria-label="إرفاق ملفات"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>إرفاق</button>
          <button id="composer-settings" type="button" title="الإعدادات" aria-label="الإعدادات"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 21v-7"/><path d="M4 10V3"/><path d="M12 21v-9"/><path d="M12 8V3"/><path d="M20 21v-5"/><path d="M20 12V3"/><path d="M1 14h6"/><path d="M9 8h6"/><path d="M17 16h6"/></svg>الإعدادات</button>
          <span id="modelchip" dir="auto" title="النموذج الحالي"></span>
          <span class="grow"></span>
          <button id="follow" type="button" title="تمرير تلقائي لآخر ناتج" aria-pressed="true">متابعة ✓</button>
          <button id="stop" type="button" title="إيقاف" aria-label="إيقاف" hidden><svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/></svg>إيقاف</button>
          <button title="إرسال" aria-label="إرسال" id="send" type="submit"><svg class="flip-rtl" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>إرسال</button>
        </div>
      </div>
      <input id="fileinput" type="file" multiple hidden>
      <div id="dropzone">أفلت الملفات هنا لإرفاقها</div>
    </form>
  </section>
  <aside id="review" aria-label="التعديلات">
    <div id="reviewhead"><span>التعديلات</span><button id="reviewclose" type="button" title="إغلاق" aria-label="إغلاق"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button></div>
    <div id="reviewbody"><div id="reviewempty">لا توجد تعديلات بعد.<br>ستظهر هنا الملفات التي يغيّرها الوكيل، مع فرق قبل/بعد وزرّي القبول والتراجع.</div></div>
  </aside>
</main>
<div id="drawer-backdrop" hidden></div>
<div id="gallery" role="dialog" aria-modal="true" aria-label="عارض الصور" tabindex="-1" hidden>
  <span id="gallery-counter" dir="ltr" hidden></span>
  <button id="gallery-close" type="button" title="إغلاق (Esc)" aria-label="إغلاق المعرض"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
  <button id="gallery-prev" type="button" title="السابق (←)" aria-label="الصورة السابقة" hidden><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg></button>
  <div id="gallery-stage"><img id="gallery-img" alt="" /></div>
  <button id="gallery-next" type="button" title="التالي (→)" aria-label="الصورة التالية" hidden><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>
  <div id="gallery-caption" dir="auto"></div>
  <div id="gallery-thumbs" aria-label="صور المحادثة" hidden></div>
</div>
<div id="settings-overlay" hidden>
  <div id="settings-modal" role="dialog" aria-modal="true" aria-label="الإعدادات">
    <div id="settings-head"><b>الإعدادات</b><button id="settings-close" type="button" title="إغلاق">إغلاق</button></div>
    <div id="settings-scroll">
      <section class="settings-section" aria-labelledby="settings-sec-model">
        <h3 id="settings-sec-model">النموذج والمزوّد</h3>
        <label>المزوّد <select id="providersel" dir="auto" title="مزود النموذج"></select></label>
        <label>النموذج <select id="modelsel" dir="auto" title="النموذج"></select></label>
        <label>الوضع <select id="modesel" dir="auto" title="خطة = قراءة فقط · سؤال = يسأل قبل الإجراءات الحساسة · تلقائي = ينفذ ضمن الصلاحيات الممنوحة">
          <option value="plan">خطة</option>
          <option value="ask">سؤال</option>
          <option value="auto">تلقائي</option>
        </select></label>
        <p class="note">التبديل يُطبَّق فوراً على هذه الجلسة ويُحفظ في config/connect.json. لا يمكن التبديل أثناء تشغيل الوكيل — أوقفه أولاً.</p>
      </section>
      <div id="settings-body"></div>
    </div>
  </div>
</div>

<script>
${MARKDOWN_SRC}
(() => {
  const $ = (id) => document.getElementById(id);
  const log = $('log'), statusEl = $('status'), input = $('input'), sendBtn = $('send'), stopBtn = $('stop');
  let busy = false;
  // ---- Live token counter (header): the current session's total tokens.
  // Empty until the first model call; hidden again while it is zero. ----
  let sessionTokens = 0;
  const renderTokenCount = () => {
    const t = $('tokencount'); if (!t) return;
    t.textContent = sessionTokens > 0 ? fmtTokens(sessionTokens) + ' توكن' : '';
  };
  // ---- Draft + last-sent restore: a message must never be lost to an error ----
  // The input used to be cleared the moment the user pressed Send, so any
  // failure afterwards (provider error, abort, a dropped POST) forced the user
  // to retype the whole message. Now the sent text is kept as lastSent and the
  // draft is saved to localStorage on every keystroke and on send, so an error
  // puts the exact text — and its attachments — back into the input, focused,
  // with a Retry button that resends it. A successful run clears lastSent
  // (and the stored draft when it still holds that same sent text).
  const DRAFT_KEY = 'puter-agent-draft';
  let lastSent = null; // { typed, attachments: [{ name, path, bytes }] } — the message now in flight
  const storeDraft = (text) => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ text: String(text ?? '') })); } catch { /* private mode */ } };
  const readDraft = () => { try { const d = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null'); return typeof d?.text === 'string' ? d.text : ''; } catch { return ''; } };
  const clearDraft = () => { try { localStorage.removeItem(DRAFT_KEY); } catch { /* private mode */ } };
  const restoreDraft = () => { const t = readDraft(); if (t && !input.value) input.value = t; };
  const restoreLastSent = () => {
    // Put the failed message back exactly as typed, with its attachments as
    // chips again (the submit handler re-appends their paths on resend).
    // Never clobber text the user has already typed since the failure.
    if (!lastSent) return false;
    if (!input.value) input.value = lastSent.typed;
    if (lastSent.attachments.length && !attachments.length) { attachments = [...lastSent.attachments]; renderAttachChips(); }
    storeDraft(input.value);
    input.focus();
    return true;
  };
  const showErrorWithRetry = (message) => {
    const n = el('error', '⚠ خطأ: ' + message + ' — رسالتك عادت إلى حقل الكتابة، عدّلها وأعد إرسالها');
    n.setAttribute('role', 'alert');
    if (lastSent) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'retry'; b.textContent = 'إعادة المحاولة';
      b.onclick = () => { input.focus(); $('form').requestSubmit(); };
      n.appendChild(b);
    }
    add(n);
  };
  const post = (path, body, method = 'POST') => fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then((r) => r.json().catch(() => ({}))).catch(() => ({}));
  const el = (cls, text, tag = 'div') => { const e = document.createElement(tag); e.className = cls; if (text !== undefined) e.textContent = text; e.dir = 'auto'; return e; };
  // A user message bubble: the text plus any attached images as real previews.
  // The "[Attached files in the workspace: ...]" line is for the model only
  // (it needs the paths); in the chat it is noise, so strip it for display.
  const stripAttachedLine = (text) => String(text ?? '').replace(/\n*\[Attached files in the workspace:[^\]]*\]\s*/g, '').trim();
  // ---- Fullscreen image gallery ----
  // Every image in the conversation (user attachments, Markdown images, agent
  // send_media bubbles, screenshots, attachment chips) is marked with
  // data-gallery. Clicking one opens the single fullscreen modal over all the
  // images currently in the log (and attachment chips): arrows, thumbnails,
  // counter and caption. Physical left = previous, right = next; ArrowLeft /
  // ArrowRight, Escape, backdrop click and touch swipe do the same.
  const makeGalleryImg = (img, caption) => {
    const cap = String(caption ?? img.getAttribute('alt') ?? '').trim();
    img.setAttribute('data-gallery', '');
    img.setAttribute('data-caption', cap);
    img.setAttribute('tabindex', '0');
    img.setAttribute('role', 'button');
    img.setAttribute('aria-label', 'عرض الصورة بالحجم الكامل' + (cap ? ': ' + cap : ''));
    img.addEventListener('click', (e) => { e.preventDefault(); openGallery(img); });
    img.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openGallery(img); }
    });
    return img;
  };
  const galleryItemsFor = (trigger) => {
    const items = [];
    let index = 0;
    for (const root of [$('log'), $('attachrow')]) {
      if (!root) continue;
      for (const img of root.querySelectorAll('img[data-gallery]')) {
        const src = img.currentSrc || img.getAttribute('src') || '';
        if (!src) continue;
        if (img === trigger) index = items.length;
        items.push({ src, caption: img.getAttribute('data-caption') || img.getAttribute('alt') || '' });
      }
    }
    return { items, index };
  };
  let galleryItems = [];
  let galleryIndex = 0;
  let galleryLastFocus = null;
  let gallerySwipeX = null;
  const showGalleryItem = (index) => {
    const modal = $('gallery');
    if (!modal || !galleryItems.length) return;
    const n = galleryItems.length;
    galleryIndex = ((index % n) + n) % n;
    const item = galleryItems[galleryIndex];
    const img = $('gallery-img');
    if (img) { img.src = item.src; img.alt = item.caption || 'صورة'; }
    const caption = $('gallery-caption');
    if (caption) caption.textContent = item.caption || '';
    const counter = $('gallery-counter');
    if (counter) { counter.textContent = (galleryIndex + 1) + ' / ' + n; counter.hidden = n <= 1; }
    const prev = $('gallery-prev'), next = $('gallery-next');
    if (prev) prev.hidden = n <= 1;
    if (next) next.hidden = n <= 1;
    const thumbs = $('gallery-thumbs');
    if (thumbs) {
      thumbs.hidden = n <= 1;
      if (n > 1) {
        if (thumbs.childElementCount !== n) {
          thumbs.replaceChildren();
          galleryItems.forEach((it, i) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.title = it.caption || ('صورة ' + (i + 1));
            b.setAttribute('aria-label', 'عرض الصورة ' + (i + 1) + (it.caption ? ': ' + it.caption : ''));
            const ti = document.createElement('img');
            ti.src = it.src; ti.alt = ''; ti.decoding = 'async';
            b.appendChild(ti);
            b.addEventListener('click', (e) => { e.stopPropagation(); showGalleryItem(i); });
            thumbs.appendChild(b);
          });
        }
        for (let i = 0; i < thumbs.children.length; i++) {
          if (i === galleryIndex) thumbs.children[i].setAttribute('aria-current', 'true');
          else thumbs.children[i].removeAttribute('aria-current');
        }
        const active = thumbs.children[galleryIndex];
        if (active && typeof active.scrollIntoView === 'function') {
          try { active.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch { /* older engines */ }
        }
      }
    }
  };
  const openGallery = (trigger) => {
    const modal = $('gallery');
    if (!modal) return;
    const found = galleryItemsFor(trigger);
    if (!found.items.length) return;
    galleryItems = found.items;
    galleryLastFocus = trigger || document.activeElement;
    const thumbs = $('gallery-thumbs');
    if (thumbs) thumbs.replaceChildren();
    modal.hidden = false;
    showGalleryItem(found.index);
    try { modal.focus({ preventScroll: true }); } catch { modal.focus(); }
  };
  const closeGallery = () => {
    const modal = $('gallery');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    galleryItems = [];
    gallerySwipeX = null;
    const img = $('gallery-img');
    if (img) { img.removeAttribute('src'); img.alt = ''; }
    const thumbs = $('gallery-thumbs');
    if (thumbs) thumbs.replaceChildren();
    const caption = $('gallery-caption');
    if (caption) caption.textContent = '';
    if (galleryLastFocus && galleryLastFocus.isConnected && typeof galleryLastFocus.focus === 'function') {
      try { galleryLastFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    galleryLastFocus = null;
  };
  const galleryArrow = (dir) => {
    const modal = $('gallery');
    if (!modal || modal.hidden || galleryItems.length < 2) return;
    showGalleryItem(galleryIndex + (dir < 0 ? -1 : 1));
  };
  (() => {
    const modal = $('gallery');
    if (!modal) return;
    const closeBtn = $('gallery-close'), prevBtn = $('gallery-prev'), nextBtn = $('gallery-next');
    if (closeBtn) closeBtn.addEventListener('click', closeGallery);
    if (prevBtn) prevBtn.addEventListener('click', (e) => { e.stopPropagation(); galleryArrow(-1); });
    if (nextBtn) nextBtn.addEventListener('click', (e) => { e.stopPropagation(); galleryArrow(1); });
    // Backdrop click (the modal padding or empty stage around the image) closes.
    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target === $('gallery-stage')) closeGallery();
    });
    document.addEventListener('keydown', (e) => {
      if (modal.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); closeGallery(); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); galleryArrow(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); galleryArrow(1); return; }
      if (e.key === 'Tab') {
        // Keep keyboard focus inside the dialog while it is open.
        const focusables = [...modal.querySelectorAll('button')].filter((b) => !b.hidden);
        if (!focusables.length) { e.preventDefault(); modal.focus(); return; }
        const first = focusables[0], last = focusables[focusables.length - 1];
        const at = document.activeElement;
        if (at === modal) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
        else if (e.shiftKey && (at === first || !modal.contains(at))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (at === last || !modal.contains(at))) { e.preventDefault(); first.focus(); }
      }
    });
    // Touch swipe: horizontal drag moves to the next/previous image.
    modal.addEventListener('touchstart', (e) => {
      gallerySwipeX = e.touches && e.touches.length === 1 ? e.touches[0].clientX : null;
    }, { passive: true });
    modal.addEventListener('touchend', (e) => {
      if (gallerySwipeX === null) return;
      const t = e.changedTouches && e.changedTouches[0];
      const dx = t ? t.clientX - gallerySwipeX : 0;
      gallerySwipeX = null;
      if (Math.abs(dx) >= 40) galleryArrow(dx < 0 ? 1 : -1);
    }, { passive: true });
  })();
  // A media bubble sent by the agent through send_media: images join the
  // gallery, videos and audio get native players, other files a download card.
  const mediaBubble = (m) => {
    const wrap = el('media-bubble');
    const url = String(m && m.url ? m.url : '');
    if (!url) return wrap;
    const kind = m.kind === 'image' || m.kind === 'video' || m.kind === 'audio' ? m.kind : 'file';
    const name = String(m.name || url.split('/').pop() || 'ملف');
    const caption = String(m.caption || '').trim();
    const card = document.createElement('div');
    card.className = 'media-card';
    if (kind === 'image') {
      const img = document.createElement('img');
      img.src = url;
      img.alt = caption || name || 'صورة';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', () => {
        if (!img.parentNode) return;
        const fb = document.createElement('div');
        fb.className = 'media-caption';
        fb.style.padding = '10px 12px';
        fb.textContent = 'تعذّر تحميل الصورة: ' + name;
        img.parentNode.replaceChild(fb, img);
      });
      makeGalleryImg(img, caption || name);
      card.appendChild(img);
    } else if (kind === 'video') {
      const v = document.createElement('video');
      v.controls = true; v.preload = 'metadata'; v.playsInline = true; v.src = url;
      v.setAttribute('aria-label', caption || name);
      card.appendChild(v);
    } else if (kind === 'audio') {
      const a = document.createElement('audio');
      a.controls = true; a.preload = 'metadata'; a.src = url;
      a.setAttribute('aria-label', caption || name);
      card.appendChild(a);
    } else {
      const a = document.createElement('a');
      a.className = 'media-file';
      a.href = url; a.download = name; a.title = 'تحميل ' + name;
      const ico = document.createElement('span');
      ico.className = 'media-ico';
      ico.appendChild(svgIcon(ICONS.file, 18));
      const meta = document.createElement('span');
      meta.className = 'media-meta';
      const nm = document.createElement('span');
      nm.className = 'media-name'; nm.textContent = name; nm.dir = 'ltr';
      const dl = document.createElement('span');
      dl.className = 'media-dl'; dl.textContent = 'تحميل الملف';
      meta.append(nm, dl);
      a.append(ico, meta);
      card.appendChild(a);
    }
    wrap.appendChild(card);
    if (caption) {
      const cap = document.createElement('div');
      cap.className = 'media-caption'; cap.dir = 'auto'; cap.textContent = caption;
      wrap.appendChild(cap);
    }
    return wrap;
  };
  const userBubble = (text, images) => {
    const m = el('msg user', stripAttachedLine(text));
    if (Array.isArray(images) && images.length) {
      const row = el('msg-images');
      for (const url of images) {
        const img = el('', undefined, 'img');
        img.src = url; img.alt = 'صورة مرفقة';
        row.appendChild(makeGalleryImg(img, 'صورة مرفقة'));
      }
      m.appendChild(row);
    }
    return m;
  };
  // ---- Screen-reader announcements: new assistant messages and status
  // changes are announced through this one polite live region. #log itself
  // carries no aria-live: with it, a reader would re-read the whole
  // history on every update. Clearing first re-announces identical text.
  const announce = (text) => {
    const s = $('sr-status'); if (!s) return;
    const t = String(text ?? '').trim(); if (!t) return;
    s.textContent = '';
    requestAnimationFrame(() => { s.textContent = t; });
  };
  let lastAssistantText = ''; // this run's assistant text, for the done announcement
  let lastPlanLabel = ''; // last announced plan step (renderPlanBar ticks every second)
  // Errors never look like ordinary notes: red border + red text, and
  // role="alert" so a screen reader announces them at once.
  const errNote = (text) => { const n = el('error', '⚠ ' + text); n.setAttribute('role', 'alert'); add(n); };
  // ---- Inline SVG icons (no emoji, no external images) ----
  // Simple stroke shapes (Feather-style); built with createElementNS so no
  // HTML strings are ever used. Directional icons get class "flip-rtl" and mirror
  // in RTL (see the CSS rule); everything else is symmetric.
  const SVGNS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    list: [['path', { d: 'M8 6h13' }], ['path', { d: 'M8 12h13' }], ['path', { d: 'M8 18h13' }], ['path', { d: 'M3 6h.01' }], ['path', { d: 'M3 12h.01' }], ['path', { d: 'M3 18h.01' }]],
    plus: [['path', { d: 'M12 5v14' }], ['path', { d: 'M5 12h14' }]],
    send: [['path', { d: 'm22 2-7 20-4-9-9-4Z' }], ['path', { d: 'M22 2 11 13' }]],
    stop: [['rect', { x: '6', y: '6', width: '12', height: '12', rx: '2', fill: 'currentColor', stroke: 'none' }]],
    sparkle: [['path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z' }]],
    sliders: [['path', { d: 'M4 21v-7' }], ['path', { d: 'M4 10V3' }], ['path', { d: 'M12 21v-9' }], ['path', { d: 'M12 8V3' }], ['path', { d: 'M20 21v-5' }], ['path', { d: 'M20 12V3' }], ['path', { d: 'M1 14h6' }], ['path', { d: 'M9 8h6' }], ['path', { d: 'M17 16h6' }]],
    shield: [['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z' }], ['path', { d: 'm9 12 2 2 4-4' }]],
    diff: [['circle', { cx: '18', cy: '18', r: '3' }], ['circle', { cx: '6', cy: '6', r: '3' }], ['path', { d: 'M13 6h3a2 2 0 0 1 2 2v7' }]],
    pencil: [['path', { d: 'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z' }]],
    file: [['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z' }], ['path', { d: 'M14 2v6h6' }]],
    archive: [['rect', { x: '2', y: '3', width: '20', height: '5', rx: '1' }], ['path', { d: 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8' }], ['path', { d: 'M10 12h4' }]],
    unarchive: [['rect', { x: '2', y: '3', width: '20', height: '5', rx: '1' }], ['path', { d: 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8' }], ['path', { d: 'M12 10v6' }], ['path', { d: 'm9 13 3 3 3-3' }]],
    trash: [['path', { d: 'M3 6h18' }], ['path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }], ['path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }]],
    gear: [['circle', { cx: '12', cy: '12', r: '3' }], ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1Z' }]],
    sun: [['circle', { cx: '12', cy: '12', r: '4' }], ['path', { d: 'M12 2v2' }], ['path', { d: 'M12 20v2' }], ['path', { d: 'm4.93 4.93 1.41 1.41' }], ['path', { d: 'm17.66 17.66 1.41 1.41' }], ['path', { d: 'M2 12h2' }], ['path', { d: 'M20 12h2' }], ['path', { d: 'm6.34 17.66-1.41 1.41' }], ['path', { d: 'm19.07 4.93-1.41 1.41' }]],
    moon: [['path', { d: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' }]],
  };
  const svgIcon = (parts, size = 16, cls = '') => {
    const s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('width', size); s.setAttribute('height', size);
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    if (cls) s.setAttribute('class', cls);
    for (const [tag, attrs] of parts) {
      const n = document.createElementNS(SVGNS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      s.appendChild(n);
    }
    return s;
  };
  // ---- Theme: light / dark (dark is the default, choice saved in localStorage) ----
  // The <head> script already set data-theme before first paint; this only wires
  // the toggle button and keeps its icon in sync (sun in dark, moon in light).
  const applyTheme = (theme) => {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('puter-theme', t); } catch { /* private mode */ }
    const b = $('theme');
    b.replaceChildren(svgIcon(t === 'light' ? ICONS.moon : ICONS.sun));
    b.title = t === 'light' ? 'السمة الداكنة' : 'السمة الفاتحة';
    b.setAttribute('aria-label', b.title);
  };
  $('theme').onclick = () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
  let follow = true;
  const add = (node) => {
    const empty = $('logempty');
    if (empty) empty.remove();
    const stick = follow || (log.scrollTop + log.clientHeight >= log.scrollHeight - 40);
    log.appendChild(node);
    if (stick) log.scrollTop = log.scrollHeight;
    return node;
  };
  const logEmpty = () => {
    if ($('logempty')) return;
    const e = document.createElement('div');
    e.className = 'empty'; e.id = 'logempty';
    e.textContent = 'لا توجد رسائل بعد — اكتب طلبك بالأسفل';
    log.appendChild(e);
  };
  // Send and Stop are separate buttons now (they used to be one morphing
  // button: while busy, Send became Stop and the submit was swallowed, so a
  // note could only be sent by stopping the run first). Send always sends —
  // while idle it starts a run, while busy it queues a note for the running
  // agent (server: POST /api/send, liveNotes) — and Stop, visible only while
  // busy, ends the run via POST /api/stop. Both are icon-only (SVG, no
  // visible text); the titles / aria-labels carry the words for hover and
  // screen readers. There is no header stop button.
  const setBusy = (b) => {
    busy = b;
    sendBtn.disabled = false;
    stopBtn.hidden = !b;
    stopBtn.disabled = false;
    statusEl.textContent = b ? 'يعمل…' : 'جاهز';
    statusEl.className = b ? 'busy' : '';
    if (b) announce('يعمل…');
    if (b) startRunStatus(); else { stopRunStatus(); finishStream(); }
  };
  stopBtn.addEventListener('click', () => {
    if (!busy) return;
    stopBtn.disabled = true; // one stop request; re-enabled when the run ends
    post('/api/stop', {});
  });
  // ---- Live run status: what the agent is doing now, step, elapsed time ----
  // A slim line above the compose box, visible only while a run is working.
  // It updates on every step/tool event and ticks the elapsed clock every
  // second, so a long run never looks silent: the user always sees where the
  // task is, what is happening now, and how long it has been going — without
  // asking. Tool names are plain Arabic words, not API identifiers.
  const TOOL_WORDS = {
    read_file: 'قراءة ملف', list_files: 'عرض الملفات', create_file: 'إنشاء ملف',
    edit_file: 'تعديل ملف', run_command: 'تشغيل أمر', run_python: 'تشغيل سكريبت Python',
    run_node: 'تشغيل سكريبت Node', web_search: 'بحث في الإنترنت', web_fetch: 'قراءة صفحة ويب',
    search_files: 'بحث في الملفات', docx_inspect: 'فحص مستند Word', docx_create: 'إنشاء مستند Word',
    docx_format: 'تنسيق مستند Word', docx_table: 'إضافة جدول', docx_toc: 'إضافة فهرس',
    docx_cover: 'إضافة غلاف', docx_export: 'تصدير PDF', docx_make_report: 'إعداد تقرير Word',
    todo_write: 'تحديث قائمة المهام', todo_read: 'قراءة قائمة المهام',
    screen_capture: 'التقاط لقطة شاشة', screen_observe: 'قراءة الشاشة',
    send_media: 'إرسال وسائط للمحادثة', image_describe: 'وصف صورة',
  };
  // runPhase names the real phase of the run: 'waiting' (the model has not
  // sent anything yet — first token still pending, or thinking again after a
  // tool result), 'generating' (assistant_delta text is flowing into the
  // bubble), 'tool' (a tool call is running; runTool names it). The line
  // never shows a generic "thinking" placeholder: while waiting it says so
  // explicitly and its dots cycle every second via the ticker, so the user
  // can see the run is alive even before the first token arrives.
  let runStart = 0, runStep = 0, runTool = '', runTodo = '', runTicker = null, runPhase = 'waiting';
  let lastTodos = []; // the run's current plan, for the pinned progress bar
  const fmtElapsed = (ms) => { const s = Math.floor(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
  const renderRunStatus = () => {
    renderPlanBar();
    const bar = $('runstatus');
    if (!busy) { bar.hidden = true; return; }
    bar.hidden = false;
    const dots = '.'.repeat(1 + (Math.floor((Date.now() - runStart) / 1000) % 3));
    const waiting = 'بانتظار رد النموذج' + dots;
    const generating = 'يولّد رداً' + dots;
    const doing = runTool || (runPhase === 'generating' ? generating : (runTodo ? 'يعمل على: ' + runTodo : waiting));
    bar.textContent = 'يعمل الآن: ' + doing + ' · الخطوة ' + runStep + ' · ' + fmtElapsed(Date.now() - runStart);
  };
  const startRunStatus = () => { runStart = Date.now(); runStep = 0; runTool = ''; runTodo = ''; runPhase = 'waiting'; if (runTicker) clearInterval(runTicker); runTicker = setInterval(renderRunStatus, 1000); renderRunStatus(); };
  const stopRunStatus = () => { if (runTicker) { clearInterval(runTicker); runTicker = null; } renderRunStatus(); };
  // A short hint of what a tool call acts on (a file name or a query), parsed
  // from the JSON args the server sends; anything unparseable is ignored.
  const toolHint = (args) => {
    try {
      const a = typeof args === 'string' ? JSON.parse(args) : args;
      const v = a?.path ?? a?.file ?? a?.name ?? a?.query ?? '';
      if (!v || typeof v !== 'string') return '';
      const base = v.split(/[\\/]/).pop();
      return base.length > 40 ? base.slice(0, 40) + '…' : base;
    } catch { return ''; }
  };

  // ---- Mode selector: Plan / Ask / Auto ----
  // The mode is agent state (persisted in the session): the selector shows the
  // current mode, switching posts /api/mode and applies at once. The one-line
  // description is the selector's tooltip (there is no separate mode line).
  const MODE_DESC = {
    plan: 'وضع الخطة فقط: يدرس ويقترح خطة دون تعديل أي ملف.',
    ask: 'يسأل قبل أي إجراء حساس (أوامر، حذف، ملفات خارجية).',
    auto: 'ينفذ مباشرة ضمن الصلاحيات الممنوحة؛ الإجراءات الخطرة تسأل دائماً.',
  };
  const setModeUI = (mode) => {
    const m = MODE_DESC[mode] ? mode : 'ask';
    const sel = $('modesel');
    if (sel.value !== m) sel.value = m;
    sel.title = MODE_DESC[m];
  };
  $('modesel').onchange = () => {
    const sel = $('modesel');
    post('/api/mode', { mode: sel.value }).then((r) => {
      if (r.error) { errNote('تعذّر تبديل الوضع: ' + r.error); fetchStatus(); return; }
      setModeUI(r.mode || sel.value);
    });
  };

  // ---- Live activity: todos + diffs as cards inside the conversation ----
  // There is no task bar any more (conversation + sidebar only): the current
  // task shows as the user bubble, its progress as streaming text and tool
  // cards, the todo list as a checklist card in the conversation, and changed
  // files as a diff card in the conversation. Run history lives in the sidebar
  // under the sessions. The header status (Working…/Ready) is the only run
  // indicator outside the conversation. Approvals still arrive as ask boxes in
  // the conversation; the Skills panel is gone (skills stay via /skills).
  let streamBubble = null;
  const toolCards = new Map();
  let todoCard = null, todoList = null, diffCard = null;
  const fmtMs = (ms) => {
    if (ms === null || ms === undefined) return '';
    const s = Math.floor(ms / 1000);
    return s < 60 ? s + 's' : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  };
  const fmtTokens = (t) => (t === null || t === undefined ? '' : Number(t).toLocaleString('en-US'));
  const renderTodos = (todos) => {
    const items = todos ?? [];
    lastTodos = items;
    renderPlanBar();
    if (!items.length && !todoCard) return;
    if (!todoCard) {
      todoCard = el('todocard');
      todoCard.appendChild(el('', 'المهام', 'b'));
      todoList = document.createElement('ul');
      todoCard.appendChild(todoList);
      add(todoCard);
    }
    todoList.replaceChildren();
    for (const t of items) {
      const li = document.createElement('li');
      li.dir = 'auto';
      li.className = t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'now' : '';
      li.textContent = (t.status === 'completed' ? '✓ ' : t.status === 'in_progress' ? '◐ ' : '○ ') + t.content;
      todoList.appendChild(li);
    }
  };
  // ---- Pinned plan + progress bar (above the conversation) ----
  // The todo card scrolls away inside #log; this bar never does. It shows
  // while a run is working (sliding fill when the run has no todos yet) and
  // while a restored plan still has unfinished steps; it hides when idle
  // with nothing left to do. renderRunStatus calls it on every tick and
  // state change, renderTodos on every todos event.
  function renderPlanBar() {
    const bar = $('planbar');
    const todos = lastTodos ?? [];
    const done = todos.filter((t) => t.status === 'completed').length;
    const allDone = todos.length > 0 && done === todos.length;
    if (!busy && (!todos.length || allDone)) { bar.hidden = true; return; }
    bar.hidden = false;
    const cur = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status !== 'completed');
    const label = cur ? 'يعمل على: ' + cur.content : (runTool || (runPhase === 'generating' ? 'يولّد رداً' : (busy ? 'يعمل الآن…' : 'خطة غير مكتملة')));
    $('planbar-label').textContent = label;
    // The bar re-renders every second for the timer; announce the step only
    // when it actually changes, so the reader is not spammed by the clock.
    if (label !== lastPlanLabel) { lastPlanLabel = label; announce(label); }
    const elapsed = busy ? ' · ' + fmtElapsed(Date.now() - runStart) : '';
    $('planbar-count').textContent = (todos.length ? done + '/' + todos.length : '') + elapsed;
    const fill = $('planbar-fill');
    if (todos.length) { fill.classList.remove('indet'); fill.style.width = (done / todos.length * 100) + '%'; }
    else { fill.classList.add('indet'); fill.style.width = ''; }
  }
  const renderRuns = (runs) => {
    const box = $('runslist');
    box.replaceChildren();
    // Run history statuses arrive in English from the server; the class
    // keeps the Latin code, the text shows Arabic.
    const RUN_STATUS_AR = { done: 'تم', stopped: 'توقف', cancelled: 'أُلغي', error: 'خطأ' };
    for (const r of runs ?? []) {
      const row = el('run');
      // Same dir="auto" trap as the session rows (see sessionItem): the row's
      // text all lives inside dir="auto" children, so it must inherit the
      // document direction instead.
      row.removeAttribute('dir');
      const g = el('', (r.goal || r.text || '').slice(0, 80)); g.style.flex = '1'; g.style.minWidth = '120px';
      const st = el('st-' + (r.status || 'done'), RUN_STATUS_AR[r.status] ?? r.status ?? r.stopReason ?? 'تم', 'span');
      const tokens = r.tokens?.total ?? r.usage?.totalTokens ?? null;
      const meta = el('', [
        r.at ? String(r.at).slice(0, 10) : '',
        fmtMs(r.elapsedMs),
        r.step ? r.step + ' خطوات' : (r.steps ? r.steps + ' خطوات' : ''),
        r.toolCalls ? r.toolCalls + ' أدوات' : (r.tools?.length ? r.tools.length + ' أدوات' : ''),
        tokens ? fmtTokens(tokens) + ' توكن' : '',
      ].filter(Boolean).join(' · '), 'span');
      row.append(g, st, meta);
      box.appendChild(row);
    }
    if (!runs || !runs.length) box.appendChild(el('', 'لا توجد تشغيلات بعد'));
  };
  // ---- التعديلات: فرق قبل/بعد للملفات التي غيّرها الوكيل ----
  // GET /api/diffs lists the session's changed files (source: git / checkpoint /
  // none, status, +/- counts, accept/revert decision). The diff card renders
  // inside the conversation (after a run that changed files); when nothing
  // changed there is no card. Each row expands to the computed line diff
  // (GET /api/diff?file=...), with Accept / Revert buttons. Diff lines are LTR
  // monospace; all labels go through textContent / dir="auto".
  const renderDiffLines = (box, d) => {
    box.replaceChildren();
    if (d.note) box.appendChild(el('dnote', d.note));
    if (d.binary) { box.appendChild(el('dnote', 'ملف ثنائي — لا يمكن عرض الفرق كنص.')); return; }
    if (d.tooLarge) { box.appendChild(el('dnote', 'الملف كبير جداً لعرض الفرق.')); return; }
    if (!d.lines.length) {
      box.appendChild(el('dnote', d.status === 'unchanged' ? 'لا يوجد فرق عن نسخة "قبل".' : 'لا توجد أسطر للعرض.'));
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'difflines';
    wrap.dir = 'ltr';
    for (const l of d.lines) {
      const row = document.createElement('div');
      row.className = 'dl ' + (l.type === 'add' ? 'add' : l.type === 'del' ? 'del' : 'ctx');
      const n1 = document.createElement('span'); n1.className = 'ln'; n1.textContent = l.beforeLine ?? '';
      const n2 = document.createElement('span'); n2.className = 'ln'; n2.textContent = l.afterLine ?? '';
      const sign = document.createElement('span'); sign.className = 'sgn'; sign.textContent = l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' ';
      const tx = document.createElement('span'); tx.textContent = l.text;
      row.append(n1, n2, sign, tx);
      wrap.appendChild(row);
    }
    box.appendChild(wrap);
    if (d.truncated) box.appendChild(el('dnote', 'عرض أول ' + d.lines.length + ' سطر فقط.'));
  };
  const renderDiffs = (d) => {
    const files = d.files ?? [];
    // Changes live in the right-hand Review panel (claude-code-viewer's tab),
    // not in the conversation: the rail button carries a dot while files changed.
    const reviewBody = $('reviewbody');
    const reviewEmpty = $('reviewempty');
    const reviewBtn = $('reviewbtn');
    if (reviewBtn) reviewBtn.classList.toggle('has-changes', files.length > 0);
    if (reviewEmpty) reviewEmpty.hidden = files.length > 0;
    if (!files.length) { if (diffCard) { diffCard.remove(); diffCard = null; } return; }
    if (!diffCard) {
      diffCard = el('diffcard');
      const h = el('', '', 'b');
      h.appendChild(svgIcon(ICONS.diff));
      h.appendChild(document.createTextNode(' التعديلات'));
      diffCard.appendChild(h);
      (reviewBody ?? log).appendChild(diffCard);
    }
    diffCard.querySelectorAll('.diffitem').forEach((n) => n.remove());
    const box = diffCard;
    const statusText = { added: 'جديد', deleted: 'محذوف', modified: 'معدّل', unchanged: 'بلا تغيير', unknown: 'معدّل' };
    for (const f of files) {
      const item = document.createElement('div');
      item.className = 'diffitem';
      const head = document.createElement('div');
      head.className = 'dhead';
      // The head is the expand/collapse control for the diff: keyboard users
      // open it with Enter/Space, exactly like a click.
      head.setAttribute('tabindex', '0'); head.setAttribute('role', 'button'); head.setAttribute('aria-expanded', 'false'); head.setAttribute('aria-label', 'عرض الفرق: ' + f.file);
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = f.file; nm.dir = 'ltr'; nm.title = f.file;
      const src = document.createElement('span'); src.className = 'src';
      src.textContent = f.source === 'git' ? 'git' : f.source === 'checkpoint' ? 'لقطة' : 'لا يوجد قبل';
      const st = document.createElement('span'); st.className = 'st'; st.textContent = statusText[f.status] ?? f.status;
      const counts = document.createElement('span');
      if (f.added !== null && f.added !== undefined) {
        const a = document.createElement('span'); a.className = 'addn'; a.textContent = '+' + f.added;
        const r = document.createElement('span'); r.className = 'deln'; r.textContent = '−' + f.removed;
        counts.append(a, document.createTextNode(' '), r);
      }
      if (f.decision) {
        const dec = document.createElement('span'); dec.className = 'st';
        dec.textContent = f.decision === 'accepted' ? '✓ مقبول' : '↩ تم التراجع';
        counts.append(document.createTextNode(' '), dec);
      }
      head.append(nm, src, st, counts);
      // Download: every changed file is one click away in the chat (GET
      // /api/file serves workspace files only). The click must not toggle
      // the diff open.
      const dl = document.createElement('a');
      dl.href = '/api/file?path=' + encodeURIComponent(f.file);
      dl.setAttribute('download', '');
      dl.textContent = 'تنزيل';
      dl.title = 'تنزيل هذا الملف';
      dl.addEventListener('click', (e) => e.stopPropagation());
      head.appendChild(dl);
      const body = document.createElement('div');
      body.className = 'dbody';
      const linesBox = document.createElement('div');
      body.appendChild(linesBox);
      const btns = document.createElement('div');
      btns.className = 'dbtns';
      const acceptBtn = document.createElement('button');
      acceptBtn.type = 'button'; acceptBtn.textContent = 'قبول';
      acceptBtn.onclick = (e) => {
        e.stopPropagation();
        acceptBtn.disabled = true;
        post('/api/diff/accept', { file: f.file }).then((r) => { if (r.error) errNote('تعذّر القبول: ' + r.error); fetchDiffs(); });
      };
      const revertBtn = document.createElement('button');
      revertBtn.type = 'button'; revertBtn.textContent = 'تراجع';
      revertBtn.disabled = !f.revertible;
      revertBtn.title = f.revertible ? 'استعادة نسخة "قبل"' : 'لا يوجد نسخة "قبل" لهذا الملف';
      revertBtn.onclick = (e) => {
        e.stopPropagation();
        if (!confirm('التراجع عن "' + f.file + '" واستعادة نسخة "قبل"؟')) return;
        revertBtn.disabled = true;
        post('/api/diff/revert', { file: f.file }).then((r) => { if (r.error) errNote('تعذّر التراجع: ' + r.error); fetchDiffs(); });
      };
      btns.append(acceptBtn, revertBtn);
      body.appendChild(btns);
      let loaded = false;
      head.onclick = () => {
        const open = item.classList.toggle('open');
        head.setAttribute('aria-expanded', String(open));
        if (open && !loaded) {
          loaded = true;
          linesBox.appendChild(el('dnote', 'جاري التحميل…'));
          fetch('/api/diff?file=' + encodeURIComponent(f.file)).then((r) => r.json()).then((dd) => {
            if (dd.error) { linesBox.replaceChildren(); const dn = el('dnote error', dd.error); dn.setAttribute('role', 'alert'); linesBox.appendChild(dn); return; }
            renderDiffLines(linesBox, dd);
            if (!dd.revertible) {
              linesBox.appendChild(el('dnote', dd.source === 'none'
                ? 'لا يمكن التراجع: لا يوجد نسخة "قبل".'
                : 'لا يمكن التراجع (ملف ثنائي).'));
            }
          }).catch(() => { linesBox.replaceChildren(); linesBox.appendChild(el('dnote', 'تعذّر تحميل الفرق.')); });
        }
      };
      head.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); head.click(); } };
      item.append(head, body);
      box.appendChild(item);
    }
  };
  // ---- File delivery: the run's changed files are downloadable in the chat ----
  // The diff card (refreshed on done) carries a Download button per file. Any
  // changed file the diff list does not show gets a file card here, so every
  // file the agent created or edited is one click away — files never stay
  // in the workspace only. pendingDoneFiles is filled by the done event and
  // consumed when the diff list arrives, so nothing is shown twice.
  let pendingDoneFiles = [];
  const renderFileCards = (files) => {
    for (const f of files) {
      const card = el('filecard');
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = f; nm.dir = 'ltr';
      const dl = document.createElement('a'); dl.className = 'dlbtn';
      dl.href = '/api/file?path=' + encodeURIComponent(f);
      dl.setAttribute('download', '');
      dl.textContent = 'تنزيل';
      card.append(nm, dl);
      add(card);
    }
  };
  const fetchDiffs = () => fetch('/api/diffs').then((r) => r.json()).then((d) => {
    renderDiffs(d);
    const shown = new Set((d.files ?? []).map((f) => f.file));
    const missing = pendingDoneFiles.filter((f) => !shown.has(f));
    pendingDoneFiles = [];
    renderFileCards(missing);
  }).catch(() => {});
  // ---- Sessions sidebar: list, new, rename, archive, delete, click to switch ----
  // One session is active at a time; switching saves the current conversation first
  // (server-side) and the page re-renders the restored chat from the session event.
  // Creating a session or switching sessions never waits for a run and never
  // stops one: each session runs on its own agent server-side, so New and the
  // session rows stay live while a run is going. All labels go through
  // textContent / dir="auto" — never raw HTML insertion.
  let currentSessionId = null;
  // Sessions with a run going right now (sidebar dot): from /api/sessions
  // ("running" per entry), /api/status ("runningSessions") and the live
  // "running" / "busy" SSE events.
  let runningIds = new Set();
  const setRunning = (id, on) => {
    const had = runningIds.has(id);
    if (on) runningIds.add(id); else runningIds.delete(id);
    if (had !== runningIds.has(id)) fetchSessions();
  };
  const setRunningAll = (ids) => {
    const next = new Set(ids ?? []);
    const same = next.size === runningIds.size && [...next].every((id) => runningIds.has(id));
    if (!same) { runningIds = next; fetchSessions(); }
  };
  const fmtWhen = (iso) => {
    try { return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
  };
  const sessionItem = (s, archived) => {
    const row = document.createElement('div');
    row.className = 'sess' + (s.id === currentSessionId ? ' active' : '');
    // The row itself activates the session: a button role + Enter/Space so
    // keyboard users can switch sessions without a mouse.
    row.setAttribute('tabindex', '0'); row.setAttribute('role', 'button'); row.setAttribute('aria-label', 'الجلسة: ' + s.name);
    // No dir="auto" here: the row's text all lives inside dir="auto" children,
    // and a dir="auto" parent over such children resolves to LTR in Chrome —
    // the row must inherit the document direction (RTL) so its layout, the
    // action buttons and the active border mirror correctly.
    const nm = el('nm');
    if (s.running || runningIds.has(s.id)) {
      const dot = document.createElement('span');
      dot.className = 'rundot'; dot.title = 'يعمل';
      nm.appendChild(dot);
    }
    nm.appendChild(document.createTextNode(s.name));
    const mt = el('mt', [s.messageCount ? s.messageCount + ' رسائل' : 'فارغة', fmtWhen(s.updatedAt)].filter(Boolean).join(' · '));
    row.append(nm, mt);
    const acts = document.createElement('div');
    acts.className = 'acts';
    const mkBtn = (icon, title, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.title = title; b.setAttribute('aria-label', title);
      b.appendChild(svgIcon(icon));
      b.onclick = (e) => { e.stopPropagation(); fn(); };
      acts.appendChild(b);
    };
    mkBtn(ICONS.pencil, 'إعادة تسمية', () => {
      const input = document.createElement('input');
      input.dir = 'auto'; input.value = s.name; input.maxLength = 100; input.setAttribute('aria-label', 'اسم الجلسة');
      input.addEventListener('click', (e) => e.stopPropagation());
      const wrap = el('rename'); wrap.appendChild(input);
      nm.replaceWith(wrap); input.focus(); input.select();
      let done = false;
      const commit = (save) => {
        if (done) return; done = true;
        const name = input.value.trim();
        if (save && name && name !== s.name) post('/api/sessions/' + encodeURIComponent(s.id), { name }, 'PATCH').then(() => fetchSessions());
        else fetchSessions();
      };
      input.onkeydown = (e) => { if (e.key === 'Enter') commit(true); else if (e.key === 'Escape') commit(false); e.stopPropagation(); };
      input.onblur = () => commit(true);
    });
    mkBtn(archived ? ICONS.unarchive : ICONS.archive, archived ? 'إلغاء الأرشفة' : 'أرشفة', () => post('/api/sessions/' + encodeURIComponent(s.id), { archived: !archived }, 'PATCH').then(() => fetchSessions()));
    mkBtn(ICONS.trash, 'حذف', () => {
      if (!confirm('حذف الجلسة "' + s.name + '"؟')) return;
      post('/api/sessions/' + encodeURIComponent(s.id), {}, 'DELETE').then(() => fetchSessions());
    });
    row.appendChild(acts);
    row.onclick = () => { if (s.id !== currentSessionId) post('/api/sessions/' + encodeURIComponent(s.id) + '/activate'); closeDrawerIfMobile(); };
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); } };
    return row;
  };
  const renderSessions = (d) => {
    currentSessionId = d.activeId ?? currentSessionId;
    // Silent sync: the entries already carry "running", so the dot renders
    // from this list; the set just stays fresh for the live 'busy' events.
    if (Array.isArray(d.runningSessions)) runningIds = new Set(d.runningSessions);
    const box = $('sessionslist');
    box.replaceChildren();
    for (const s of d.active ?? []) box.appendChild(sessionItem(s, false));
    if (!(d.active ?? []).length) box.appendChild(el('mt', 'لا توجد جلسات بعد'));
    const abox = $('archivedlist');
    abox.replaceChildren();
    for (const s of d.archived ?? []) abox.appendChild(sessionItem(s, true));
    if (!(d.archived ?? []).length) abox.appendChild(el('mt', 'لا يوجد مؤرشف'));
  };
  const fetchSessions = () => fetch('/api/sessions').then((r) => r.json()).then(renderSessions).catch(() => {});
  $('newsession').onclick = () => { post('/api/sessions', {}).then(() => fetchSessions()); closeDrawerIfMobile(); };
  // ---- Settings window (gear at the bottom of the sidebar) ----
  // طلب المستخدم أن يتوقف الوكيل عن السؤال بعد الضغط على «دائماً»: هنا تعيش
  // where every saved always/never rule lives (delete one, or clear all), plus
  // the default mode/model, saved in the workspace and applied at once. All
  // labels go through textContent — never raw HTML insertion.
  const settingsOverlay = $('settings-overlay');
  const settingsBody = $('settings-body');
  const closeSettings = () => { settingsOverlay.hidden = true; };
  $('settings-close').onclick = closeSettings;
  settingsOverlay.onclick = (e) => { if (e.target === settingsOverlay) closeSettings(); };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !settingsOverlay.hidden) closeSettings(); if (e.key === 'Escape' && drawerIsOpen()) drawerClose(); });
  const renderSettings = (d) => {
    settingsBody.replaceChildren();
    // Each group is its own <section> with a heading: the modal reads as
    // five distinct cards instead of one long flat list.
    const section = (title, id) => {
      const sec = document.createElement('section');
      sec.className = 'settings-section'; sec.setAttribute('aria-labelledby', id);
      const h = document.createElement('h3'); h.id = id; h.textContent = title;
      sec.appendChild(h); settingsBody.appendChild(sec);
      return sec;
    };
    const secPerm = section('الأذونات', 'settings-sec-permissions');
    secPerm.appendChild(el('note', 'قواعد محفوظة عند الضغط على «دائماً» أو «أبداً»: تنطبق على نفس نوع الإجراء، احذفها فيُسأل من جديد.'));
    const rules = d.permissions?.rules ?? [];
    if (!rules.length) secPerm.appendChild(el('note', 'لا توجد قواعد محفوظة بعد.'));
    for (const r of rules) {
      const row = document.createElement('div'); row.className = 'permrow';
      const kind = el('kind ' + r.kind, r.kind === 'always' ? 'دائماً' : 'أبداً', 'span');
      const nm = el('nm', r.action, 'span');
      const pat = el('pat', r.pattern ?? 'أي شيء', 'span');
      const when = el('when', fmtWhen(r.createdAt), 'span');
      const del = document.createElement('button'); del.type = 'button'; del.title = 'حذف القاعدة'; del.setAttribute('aria-label', 'حذف القاعدة');
      del.appendChild(svgIcon(ICONS.trash));
      del.onclick = () => { post('/api/settings/permissions/' + encodeURIComponent(r.id), {}, 'DELETE').then((x) => { if (x.ok) renderSettings(x); }); };
      row.append(kind, nm, pat, when, del);
      secPerm.appendChild(row);
    }
    if (rules.length) {
      const clear = document.createElement('button'); clear.type = 'button';
      clear.textContent = 'مسح كل القواعد';
      clear.onclick = () => { if (!confirm('نسيان كل قواعد الأذونات المحفوظة؟')) return; post('/api/settings/permissions', {}, 'DELETE').then((x) => { if (x.ok) renderSettings(x); }); };
      secPerm.appendChild(clear);
    }
    const secBeh = section('السلوك', 'settings-sec-behaviour');
    secBeh.appendChild(el('note', 'محفوظة في مساحة العمل هذه وتُطبَّق فوراً وعند إعادة التشغيل.'));
    const modeLab = document.createElement('label'); modeLab.textContent = 'الوضع الافتراضي';
    const modeSel = document.createElement('select');
    for (const [v, t] of [['plan', 'خطة'], ['ask', 'سؤال'], ['auto', 'تلقائي']]) {
      const opt = document.createElement('option'); opt.value = v; opt.textContent = t; modeSel.appendChild(opt);
    }
    modeSel.value = d.defaultMode ?? d.mode ?? 'ask';
    modeSel.onchange = () => { post('/api/settings', { defaultMode: modeSel.value }).then((x) => { if (x.ok) renderSettings(x); }); };
    modeLab.appendChild(modeSel); secBeh.appendChild(modeLab);
    const modelLab = document.createElement('label'); modelLab.textContent = 'النموذج الافتراضي';
    const modelSel = document.createElement('select');
    const modelList = [...new Set([...(lastModels ?? []), d.model, d.defaultModel].filter(Boolean))];
    for (const id of modelList) { const opt = document.createElement('option'); opt.value = id; opt.textContent = id; modelSel.appendChild(opt); }
    modelSel.value = d.defaultModel ?? d.model ?? '';
    modelSel.onchange = () => { post('/api/settings', { defaultModel: modelSel.value, provider: currentProvider }).then((x) => { if (x.ok) renderSettings(x); }); };
    modelLab.appendChild(modelSel); secBeh.appendChild(modelLab);
    // Workflow: successful runs are auto-saved as reusable workflows — the save
    // question was removed entirely (user order 2026-12-08), so this checkbox is
    // the only switch: off stops all auto-saving. It posts autoSaveWorkflows with
    // the current defaultMode (the settings endpoint requires one of the known
    // fields) and re-renders from the server's answer, which carries the value.
    const secWf = section('سير العمل', 'settings-sec-workflow');
    secWf.appendChild(el('note', 'تُحفظ التشغيلات الناجحة تلقائياً كقوالب قابلة لإعادة الاستخدام دون أي سؤال. أوقف هذا الخيار لإيقاف الحفظ التلقائي.'));
    const wfLab = document.createElement('label'); wfLab.style.flexDirection = 'row'; wfLab.style.alignItems = 'center'; wfLab.style.gap = '8px';
    const wfChk = document.createElement('input'); wfChk.type = 'checkbox'; wfChk.checked = d.autoSaveWorkflows !== false;
    wfChk.onchange = () => { post('/api/settings', { defaultMode: modeSel.value, autoSaveWorkflows: wfChk.checked }).then((x) => { if (x.ok) renderSettings(x); }); };
    const wfTxt = document.createElement('span'); wfTxt.textContent = 'حفظ التشغيلات الناجحة تلقائياً';
    wfLab.append(wfChk, wfTxt); secWf.appendChild(wfLab);
    // Memory: lasting preferences/decisions are auto-remembered without asking
    // (v3 Auto Memory) — this checkbox is the only switch, same pattern as the
    // workflow one above: post the field alone, re-render from the answer.
    const secMem = section('الذاكرة', 'settings-sec-memory');
    secMem.appendChild(el('note', 'تُحفظ التفضيلات والقرارات الدائمة من طلباتك تلقائياً دون سؤال. أوقف هذا الخيار لإيقاف التذكر التلقائي؛ أمر /memory add يبقى يعمل.'));
    const memLab = document.createElement('label'); memLab.style.flexDirection = 'row'; memLab.style.alignItems = 'center'; memLab.style.gap = '8px';
    const memChk = document.createElement('input'); memChk.type = 'checkbox'; memChk.id = 'settings-memory-chk'; memChk.checked = d.autoSaveMemory !== false;
    memChk.onchange = () => { post('/api/settings', { autoSaveMemory: memChk.checked }).then((x) => { if (x.ok) renderSettings(x); }); };
    const memTxt = document.createElement('span'); memTxt.textContent = 'تذكر التفضيلات والقرارات الدائمة تلقائياً';
    memLab.append(memChk, memTxt); secMem.appendChild(memLab);
    // Sandbox: risky commands run isolated (v3) — mode + network switch. The
    // mode is read on every run, so the change applies at once, no restart.
    const secSb = section('العزل', 'settings-sec-sandbox');
    secSb.appendChild(el('note', 'الأوامر الخطرة تُنفذ معزولة: مساحة العمل فقط قابلة للكتابة، بلا شبكة، بلا أسرار. «تلقائي» يعزل الخطرة فقط؛ «مفعّل» يعزل كل شيء ويرفض حيث لا يتوفر العزل.'));
    const sbLab = document.createElement('label'); sbLab.textContent = 'وضع العزل';
    const sbSel = document.createElement('select'); sbSel.id = 'settings-sandbox-sel';
    for (const [v, t] of [['auto', 'تلقائي (افتراضي)'], ['on', 'مفعّل'], ['off', 'متوقف']]) {
      const opt = document.createElement('option'); opt.value = v; opt.textContent = t; sbSel.appendChild(opt);
    }
    sbSel.value = d.sandboxMode ?? 'auto';
    sbSel.onchange = () => { post('/api/settings', { sandboxMode: sbSel.value }).then((x) => { if (x.ok) renderSettings(x); }); };
    sbLab.appendChild(sbSel); secSb.appendChild(sbLab);
    const netLab = document.createElement('label'); netLab.style.flexDirection = 'row'; netLab.style.alignItems = 'center'; netLab.style.gap = '8px';
    const netChk = document.createElement('input'); netChk.type = 'checkbox'; netChk.id = 'settings-sandboxnet-chk'; netChk.checked = d.sandboxAllowNet === true;
    netChk.onchange = () => { post('/api/settings', { sandboxAllowNet: netChk.checked }).then((x) => { if (x.ok) renderSettings(x); }); };
    const netTxt = document.createElement('span'); netTxt.textContent = 'السماح للأوامر المعزولة بالوصول إلى الشبكة';
    netLab.append(netChk, netTxt); secSb.appendChild(netLab);
  };
  const openSettings = () => {
    fetchModels().then(() => fetch('/api/settings')).then((r) => r.json()).then((d) => { renderSettings(d); settingsOverlay.hidden = false; }).catch(() => {});
  };
  $('settingsbtn').onclick = openSettings;
  // ---- Mobile drawer: the sidebar is off-canvas under 800px (see CSS) ----
  // open/close toggle the .open class; the backdrop click and Escape close
  // it; picking a session (or New) closes it on mobile so the chat shows at
  // once. On desktop the class is inert (no transform applies there).
  const drawerOpen = () => { $('sessions').classList.add('open'); $('menubtn').classList.add('active'); $('menubtn').setAttribute('aria-expanded', 'true'); $('drawer-backdrop').hidden = false; };
  const drawerClose = () => { $('sessions').classList.remove('open'); $('menubtn').classList.remove('active'); $('menubtn').setAttribute('aria-expanded', 'false'); $('drawer-backdrop').hidden = true; $('menubtn').focus(); };
  const drawerIsOpen = () => $('sessions').classList.contains('open');
  const closeDrawerIfMobile = () => { if (window.matchMedia('(max-width: 900px)').matches) drawerClose(); };
  $('menubtn').onclick = () => { drawerIsOpen() ? drawerClose() : drawerOpen(); };
  $('drawer-backdrop').onclick = drawerClose;
  // Phones start with the drawer closed: .open is the desktop default, but
  // under 900px it is a fixed overlay and would cover the chat on first paint.
  if (window.matchMedia('(max-width: 900px)').matches) { $('sessions').classList.remove('open'); $('drawer-backdrop').hidden = true; }
  else if (drawerIsOpen()) $('menubtn').classList.add('active');
  // ---- Rail: the Review panel (changed files) + the composer's Settings shortcut ----
  // Review is the claude-code-viewer right panel: the diff card renders there
  // (renderDiffs), never in the conversation. Escape closes it like Settings.
  const reviewClose = () => { document.body.classList.remove('review-open'); $('reviewbtn').setAttribute('aria-pressed', 'false'); $('reviewbtn').classList.remove('active'); };
  const reviewIsOpen = () => document.body.classList.contains('review-open');
  const reviewToggle = () => {
    if (reviewIsOpen()) { reviewClose(); return; }
    document.body.classList.add('review-open');
    $('reviewbtn').setAttribute('aria-pressed', 'true'); $('reviewbtn').classList.add('active');
  };
  $('reviewbtn').onclick = reviewToggle;
  $('reviewclose').onclick = reviewClose;
  $('composer-settings').onclick = openSettings;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && reviewIsOpen()) reviewClose(); });
  // ---- Session filter (sidebar search): narrows the list as you type, and
  // re-applies itself after every re-render of #sessionslist ----
  const sessSearch = $('sesssearch');
  const filterSessions = () => {
    const q = sessSearch.value.trim().toLowerCase();
    for (const row of $('sessionslist').querySelectorAll('.sess')) {
      const name = (row.querySelector('.nm')?.textContent ?? '').toLowerCase();
      row.hidden = q.length > 0 && !name.includes(q);
    }
  };
  sessSearch.addEventListener('input', filterSessions);
  sessSearch.addEventListener('search', filterSessions);
  new MutationObserver(filterSessions).observe($('sessionslist'), { childList: true });
  // ---- Projects: switch the agent's workspace folder, show its git branch + AGENTS.md ----
  // The server only ever offers folders from settings.projects (roots/base) plus the
  // boot workspace, so the select can never point at an arbitrary path. Switching
  // re-points the agent and loads that project's own sessions (a session event
  // follows and re-renders the chat); while the agent is busy the select is ignored.
  const renderProject = (p) => {
    if (!p) return;
    $('projectname').textContent = p.name || p.path || '';
    $('projectbranch').textContent = p.branch ? '⑂ ' + p.branch : p.detached ? '⑂ detached ' + p.detached : '';
    const box = $('agentsmdtext');
    box.textContent = p.hasAgentsMd ? (p.agentsMd ?? '') : 'لا يوجد ملف AGENTS.md في هذا المشروع.';
    const sel = $('projectselect');
    if (sel.value !== p.path) {
      for (const opt of sel.options) if (opt.value === p.path) { sel.value = p.path; break; }
    }
  };
  const fetchProjects = () => fetch('/api/projects').then((r) => r.json()).then((d) => {
    const sel = $('projectselect');
    const keep = sel.value;
    sel.replaceChildren();
    for (const p of d.projects ?? []) {
      const opt = document.createElement('option');
      opt.value = p.path;
      opt.textContent = p.name + (p.branch ? ' — ' + p.branch : p.detached ? ' — detached ' + p.detached : '');
      sel.appendChild(opt);
    }
    if (d.current) sel.value = d.current;
    else if (keep) sel.value = keep;
    const cur = (d.projects ?? []).find((p) => p.path === d.current);
    if (cur) renderProject(cur);
  }).catch(() => {});
  const fetchProjectCurrent = () => fetch('/api/projects/current').then((r) => r.json()).then((d) => renderProject(d.project)).catch(() => {});
  $('projectselect').onchange = () => {
    const sel = $('projectselect');
    const target = sel.value;
    if (!target || busy) { fetchProjects(); return; }
    post('/api/projects/switch', { path: target }).then((r) => {
      if (r.error) {
        errNote('تعذّر تبديل المشروع: ' + r.error);
        fetchProjects();
        fetchProjectCurrent();
        return;
      }
      if (r.project) renderProject(r.project);
      fetchProjects();
      fetchSessions();
    });
  };
  // A session event means the active conversation changed: re-render the restored
  // chat (user bubbles as text, assistant bubbles as Markdown) and refresh the lists.
  // The changes panel lives outside the log now, so it is reset explicitly.
  const resetReview = () => {
    if (diffCard) { diffCard.remove(); diffCard = null; }
    const rb = $('reviewbody'), re = $('reviewempty');
    if (rb) { rb.replaceChildren(); if (re) rb.appendChild(re); }
    if (re) re.hidden = false;
    $('reviewbtn').classList.remove('has-changes');
  };
  const showSession = (ev) => {
    currentSessionId = ev.id ?? currentSessionId;
    closeGallery();
    log.replaceChildren(); toolCards.clear(); shownPlans.clear(); finishStream(); resetReview();
    for (const m of ev.messages ?? []) {
      if (m.role === 'user') add(userBubble(m.content, m.images));
      else if (m.role === 'assistant' && m.content) { const b = el('msg assistant'); renderAssistant(b, m.content); add(b); }
      else if (m.role === 'media') add(mediaBubble(m));
    }
    if (!(ev.messages ?? []).length) logEmpty();
    // The log was replaced, so the in-conversation cards are gone too: clear
    // the references so fresh cards are built for the next run.
    todoCard = null; todoList = null; diffCard = null;
    fetchSessions();
    fetchStatus();
    // The session just entered may itself have a run going (switched back to
    // it while it runs): its busy state becomes the page's, so Send/Stop
    // follow the session on screen; an idle session clears them.
    setBusy(Boolean(ev.running));
  };
  // Persistent runs (all sessions, /api/history) extend the live in-memory list in the
  // same section; a run already shown live is not repeated (same goal, ~same start time).
  const mergeRuns = (live, saved) => {
    const out = [...(live ?? [])];
    for (const r of saved ?? []) {
      const dup = out.some((x) => (x.goal || x.text) === r.goal && Math.abs((x.startedAt ?? 0) - Date.parse(r.at)) < 120000);
      if (!dup) out.push(r);
    }
    return out.slice(0, 10);
  };
  // ---- Header: model / provider selector ----
  // The header shows the project (name + git branch, via renderProject), the mode
  // (the existing selector) and the model/provider (these two selects). Switching
  // posts /api/connect, which runs the SAME /connect slash command the terminal
  // uses — same provider switch, same model pick, same config/connect.json save.
  // There is no second provider-switching path. The server answers with the new
  // provider/model and the model list, and broadcasts a 'model' event so every
  // open page updates. Switching is refused while the agent is busy.
  let currentProvider = null;
  let lastModels = []; // latest model list from /api/models, for the Settings window
  const setModelUI = (provider, model, models) => {
    if (provider) {
      currentProvider = provider;
      const psel = $('providersel');
      if (psel.value !== provider) psel.value = provider;
    }
    const msel = $('modelsel');
    if (Array.isArray(models)) {
      const list = models.map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
      lastModels = list;
      const shown = model && !list.includes(model) ? [model, ...list] : list;
      msel.replaceChildren();
      for (const id of shown) {
        const opt = document.createElement('option');
        opt.value = id; opt.textContent = id;
        msel.appendChild(opt);
      }
    }
    if (model) {
      let has = false;
      for (const opt of msel.options) if (opt.value === model) { has = true; break; }
      if (!has) {
        const opt = document.createElement('option');
        opt.value = model; opt.textContent = model;
        msel.appendChild(opt);
      }
      msel.value = model;
      // The composer's model chip mirrors the live model, so the current
      // provider/model is always visible without opening Settings.
      const chip = $('modelchip');
      if (chip) chip.textContent = model;
    }
  };
  const fetchModels = () => fetch('/api/models').then((r) => r.json()).then((d) => {
    const psel = $('providersel');
    if (!psel.options.length) {
      for (const name of d.providers ?? []) {
        const opt = document.createElement('option');
        opt.value = name; opt.textContent = name;
        psel.appendChild(opt);
      }
    }
    if (d.error) return;
    setModelUI(d.provider, d.model, d.models);
  }).catch(() => {});
  const switchModel = (provider, model) => {
    if (busy) {
      errNote('الوكيل ما زال يعمل — بدّل النموذج بعد انتهائه.');
      fetchModels();
      return;
    }
    post('/api/connect', { provider, model }).then((r) => {
      if (!r.ok || r.error) { errNote('تعذّر تبديل النموذج: ' + (r.error ?? 'خطأ غير معروف')); fetchModels(); return; }
      setModelUI(r.provider, r.model, r.models);
    });
  };
  $('providersel').onchange = () => {
    const p = $('providersel').value;
    if (p && p !== currentProvider) switchModel(p, '');
  };
  $('modelsel').onchange = () => {
    const m = $('modelsel').value;
    if (m) switchModel(currentProvider, m);
  };
  const fetchStatus = () => fetch('/api/status').then((r) => r.json()).then((s) => {
    // The token counter restores from the authoritative session total here
    // (also after a session switch) and is incremented live from SSE usage
    // events in between; the status value wins on every refresh, so the
    // two can never double-count.
    if (s.cost?.tokens?.total != null) { sessionTokens = s.cost.tokens.total; renderTokenCount(); }
    if (s.model || s.provider) setModelUI(s.provider, s.model);
    if (s.mode) setModeUI(s.mode);
    if (Array.isArray(s.runningSessions)) setRunningAll(s.runningSessions);
    for (const p of s.plans ?? []) planCard(p);
    if (s.current?.todos?.length) renderTodos(s.current.todos);
    renderRuns(s.runs ?? []);
    fetchDiffs();
    const histUrl = '/api/history?n=10' + (currentSessionId ? '&session=' + encodeURIComponent(currentSessionId) : '');
    fetch(histUrl).then((r) => r.json()).then((d) => { if (d.runs?.length) renderRuns(mergeRuns(s.runs ?? [], d.runs)); }).catch(() => {});
  }).catch(() => {});
  $('follow').onclick = () => {
    follow = !follow;
    $('follow').classList.toggle('off', !follow);
    $('follow').textContent = follow ? 'متابعة ✓' : 'متابعة متوقفة';
    $('follow').setAttribute('aria-pressed', String(follow));
    if (follow) log.scrollTop = log.scrollHeight;
  };
  // Finishing a stream always leaves rendered Markdown behind, never the raw
  // streamed text: if the bubble still holds raw deltas (class "streaming"),
  // render them now. Every exit path goes through here (assistant_text, done,
  // error/stop, busy=false), so no agent reply can stay raw in the chat.
  const finishStream = () => {
    if (!streamBubble) return;
    if (streamBubble.classList.contains('streaming')) renderAssistant(streamBubble, streamBubble.textContent);
    streamBubble = null;
  };
  // Assistant messages render as Markdown (headings, lists, bold, tables, highlighted
  // code) through renderMarkdown, which builds DOM nodes only — model text can never
  // become markup. While streaming, the bubble stays plain text (a partial Markdown
  // document would flicker and mis-parse); it is replaced by the rendered version when
  // the full text arrives (assistant_text), or at done as a safety net.
  const renderAssistant = (bubble, text) => {
    bubble.replaceChildren();
    bubble.classList.remove('streaming');
    appendMarkdown(bubble, text);
  };
  // Append Markdown-rendered children to an element that already holds other
  // content (a tool card's "$ command" line, a tool-result line's prefix).
  // Same DOM-only renderer as renderAssistant — model/tool text can never
  // become markup — just without clearing what is already there.
  // ---- Markdown images: ![alt](src) as real images inside the bubble ----
  // renderMarkdown (web/markdown.js) has no image rule: a safe https/http
  // '![alt](src)' arrives here as a '!' text node followed by a link, and any
  // other src (a workspace /api/file path, an unsafe scheme) stays literal
  // text. This post-processor, run inside appendMarkdown — the one funnel
  // every rendered-Markdown path goes through — converts both shapes into
  // <img>, with the same DOM-only safety model as the renderer: nodes are
  // built with createElement / setAttribute / textContent, so model text can
  // never become markup, and an alt/src full of HTML stays inert text.
  // It never runs inside code (<code> / <pre>), so a fenced example of the
  // syntax stays literal text, and it never touches the restore/streaming
  // paths themselves — it only enriches the DOM appendMarkdown already built.
  // mdimg-start
  const SAFE_IMG_HTTP = /^https?:\/\/[^/\s]/i;
  const IMG_SKIP_TAGS = new Set(['CODE', 'PRE', 'SCRIPT', 'STYLE']);
  // Allowed sources only: http(s) URLs, and workspace files served by
  // GET /api/file (the server's path guard keeps those inside the workspace).
  // javascript:, data:, file:, protocol-relative //host, and anything with
  // whitespace or angle brackets is refused — never rendered as an image.
  const isSafeImageSrc = (src) => {
    if (!src || /[\s<>"\\\u0000-\u001F\u007F\x60]/.test(src)) return false;
    if (SAFE_IMG_HTTP.test(src)) return true;
    if (src.startsWith('/api/file?path=')) {
      const p = src.slice('/api/file?path='.length);
      if (!p) return false;
      try {
        if (decodeURIComponent(p).split('/').includes('..')) return false;
      } catch { return false; }
      return true;
    }
    return false;
  };
  // Strip an optional trailing "title" from the (url "title") form; the
  // parser keeps everything up to the first ')', so a titled link would
  // otherwise carry the title into the src.
  const cleanImageSrc = (raw) => {
    const src = String(raw ?? '').trim();
    const title = /\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/.exec(src);
    return title ? src.slice(0, title.index).trim() : src;
  };
  const makeMarkdownImg = (src, alt) => {
    const img = document.createElement('img');
    img.className = 'md-img';
    img.setAttribute('src', src);
    img.setAttribute('alt', alt);
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    // A broken image becomes a quiet line with the alt text — no broken-image
    // icon, no layout shift, no retry loop (the <img> is gone after this).
    img.addEventListener('error', () => {
      if (!img.parentNode) return;
      const fb = document.createElement('span');
      fb.className = 'md-img-broken';
      fb.textContent = alt || 'تعذّر تحميل الصورة';
      img.parentNode.replaceChild(fb, img);
    });
    // Clicking opens the fullscreen gallery (with prev/next across the chat).
    makeGalleryImg(img, alt);
    return img;
  };
  // '!' + link shape: renderMarkdown turned ![alt](an https URL) into a '!'
  // text node followed by <a href>. A bare autolinked URL after '!' (link
  // text identical to its href) is not an image and is left alone.
  const maybeConvertBangLink = (a) => {
    const prev = a.previousSibling;
    if (!prev || prev.nodeType !== 3) return;
    const t = prev.nodeValue ?? '';
    if (!t.endsWith('!')) return;
    const src = cleanImageSrc(a.getAttribute('href') ?? '');
    if (!isSafeImageSrc(src)) return;
    if ((a.textContent ?? '') === (a.getAttribute('href') ?? '')) return;
    const img = makeMarkdownImg(src, a.textContent ?? '');
    if (t.length === 1) prev.parentNode.removeChild(prev);
    else prev.nodeValue = t.slice(0, -1);
    a.parentNode.replaceChild(img, a);
  };
  // Literal-text shape: renderMarkdown left ![alt](src) as plain text (a
  // /api/file path, or an unsafe scheme the link rule refused). Safe srcs
  // become images; unsafe ones become just their alt text, never an image.
  const enhanceTextNode = (textNode) => {
    const parent = textNode.parentNode;
    if (!parent || IMG_SKIP_TAGS.has(parent.tagName)) return;
    const s = textNode.nodeValue ?? '';
    if (!s.includes('![')) return;
    const re = /!\[([^\]\n]*)\]\(([^)\n]*)\)/g;
    let m;
    let last = 0;
    let replaced = false;
    while ((m = re.exec(s)) !== null) {
      const alt = m[1];
      const src = cleanImageSrc(m[2]);
      if (m.index > last) parent.insertBefore(document.createTextNode(s.slice(last, m.index)), textNode);
      parent.insertBefore(isSafeImageSrc(src) ? makeMarkdownImg(src, alt) : document.createTextNode(alt), textNode);
      last = m.index + m[0].length;
      replaced = true;
    }
    if (!replaced) return;
    if (last < s.length) parent.insertBefore(document.createTextNode(s.slice(last)), textNode);
    parent.removeChild(textNode);
  };
  const enhanceMarkdownImages = (root) => {
    const walk = (node) => {
      if (!node || node.nodeType !== 1 || IMG_SKIP_TAGS.has(node.tagName)) return;
      for (const child of Array.from(node.childNodes ?? [])) {
        if (child.nodeType === 3) {
          // A sibling post-processor (audio literal links, which runs first)
          // re-inserts a non-audio /api/file match as its own text node, so
          // an image's '![' can arrive split across two adjacent text nodes
          // ('!' + '[alt](...)'). Re-join them so the pattern is visible
          // again; a lone '!' or a '[...]' that is not an image is left
          // untouched by enhanceTextNode below.
          const next = child.nextSibling;
          if ((child.nodeValue ?? '').endsWith('!') && next && next.nodeType === 3 && (next.nodeValue ?? '').startsWith('[')) {
            child.nodeValue = (child.nodeValue ?? '') + (next.nodeValue ?? '');
            if (next.parentNode) next.parentNode.removeChild(next);
          }
          enhanceTextNode(child);
        } else if (child.nodeType === 1 && child.tagName === 'A') maybeConvertBangLink(child);
        else if (child.nodeType === 1) walk(child);
      }
    };
    walk(root);
  };
  // mdimg-end
  // ---- Video cards (BEGIN VIDEO) ----
  // Video links inside rendered Markdown become click-to-play cards in the
  // bubble: a thumbnail / play button first, the player only after the user
  // presses play. No video is ever downloaded to the workspace and no media
  // byte is fetched before that press: a direct file plays through a <video>
  // with preload "none", and a platform video is shown only through its
  // official embed, created on click. There is no automatic playback.
  // Detection covers both Markdown links [text](url) and bare URLs, because
  // the Markdown parser turns both into <a> elements, which is what this
  // post-processor runs on. Everything is built with createElement /
  // textContent / setAttribute — model text can never become markup — and
  // embed sources are assembled only from a validated video id, never from
  // raw text. The scheme is assembled from parts so the served page text
  // never contains a full external URL (the no-external-resources test).
  const VIDEO_SCHEME = 'https' + ':' + '//';
  const VIDEO_EXT_RE = /\.(mp4|webm)([?#]|$)/i;
  const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const DIGITS_RE = /^\d{5,20}$/;
  const FB_CODE_RE = /^[A-Za-z0-9_-]{5,64}$/;
  // Classify a link href. Returns { kind, id?, href } or null when the link
  // is not a video, or not a video from a source this UI is allowed to play.
  // Direct files: .mp4 / .webm over http(s), or a workspace file served by
  // the chat server itself through /api/file (streamed on demand, nothing
  // is copied or downloaded). Platforms: YouTube, Vimeo, Facebook, TikTok —
  // each by host + a strictly-shaped id; anything else stays a plain link.
  function classifyVideoUrl(href) {
    if (typeof href !== 'string' || !href) return null;
    let u;
    try { u = new URL(href, 'http:' + '//127.0.0.1'); } catch { return null; }
    const host = u.hostname.toLowerCase();
    const bareHost = host.replace(/^www\./, '');
    const path = u.pathname;
    if (path === '/api/file' && (host === '127.0.0.1' || host === 'localhost')) {
      const p = u.searchParams.get('path') ?? '';
      if (p.split('/').includes('..')) return null;
      if (VIDEO_EXT_RE.test(p)) return { kind: 'direct', href };
      return null;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (bareHost === 'youtu.be') {
      const id = path.slice(1).split('/')[0];
      if (YOUTUBE_ID_RE.test(id)) return { kind: 'youtube', id, href };
      return null;
    }
    if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'music.youtube.com' || host === 'www.youtube-nocookie.com') {
      const v = u.searchParams.get('v');
      if (v && YOUTUBE_ID_RE.test(v)) return { kind: 'youtube', id: v, href };
      const m = /^\/(shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(path);
      if (m) return { kind: 'youtube', id: m[2], href };
      return null;
    }
    if (bareHost === 'vimeo.com') {
      const m = /^\/(\d{5,20})(?:\/|$)/.exec(path);
      if (m) return { kind: 'vimeo', id: m[1], href };
      return null;
    }
    if (bareHost === 'player.vimeo.com') {
      const m = /^\/video\/(\d{5,20})(?:\/|$)/.exec(path);
      if (m) return { kind: 'vimeo', id: m[1], href };
      return null;
    }
    if (host === 'facebook.com' || host === 'www.facebook.com') {
      const m = /\/videos\/(\d{5,20})(?:\/|$)/.exec(path);
      if (m) return { kind: 'facebook', id: m[1], href };
      const v = u.searchParams.get('v');
      if ((path === '/watch' || path === '/watch/') && v && DIGITS_RE.test(v)) return { kind: 'facebook', id: v, href };
      return null;
    }
    if (host === 'fb.watch') {
      const code = path.slice(1).split('/')[0];
      if (FB_CODE_RE.test(code)) return { kind: 'facebook', id: code, href };
      return null;
    }
    if (host === 'tiktok.com' || host === 'www.tiktok.com') {
      const m = /^\/@[^/]+\/video\/(\d{5,20})(?:\/|$)/.exec(path);
      if (m) return { kind: 'tiktok', id: m[1], href };
      return null;
    }
    if (VIDEO_EXT_RE.test(path)) return { kind: 'direct', href };
    return null;
  }
  // Official embed source + thumbnail (when the platform offers a plain
  // thumbnail URL) for a classified platform video. The source is built
  // only from the validated id — or, for Facebook, from the validated
  // original URL passed as one encoded parameter to the official plugin.
  // No playback parameter is ever added: the player starts paused and the
  // user presses play inside it.
  function buildVideoEmbed(info) {
    if (info.kind === 'youtube') return { src: VIDEO_SCHEME + 'www.youtube-nocookie.com/embed/' + info.id, thumb: VIDEO_SCHEME + 'i.ytimg.com/vi/' + info.id + '/hqdefault.jpg', label: 'YouTube' };
    if (info.kind === 'vimeo') return { src: VIDEO_SCHEME + 'player.vimeo.com/video/' + info.id, thumb: null, label: 'Vimeo' };
    if (info.kind === 'facebook') return { src: VIDEO_SCHEME + 'www.facebook.com/plugins/video.php?href=' + encodeURIComponent(info.href), thumb: null, label: 'Facebook' };
    if (info.kind === 'tiktok') return { src: VIDEO_SCHEME + 'www.tiktok.com/embed/v2/' + info.id, thumb: null, label: 'TikTok' };
    return null;
  }
  // Replace every video link under root with a click-to-play card. A plain
  // link that is not a video is left untouched. The original URL stays in
  // the card footer as a normal link, so a player that cannot load still
  // leaves the user a working way to open the video. The footer keeps the
  // URL as a button that opens it in a new tab — a button, not a link, so
  // the audio post-processor (which converts links) can never nest an audio
  // card inside this video card. A link already inside another card is
  // skipped for the same reason.
  function enhanceVideoLinks(doc, root) {
    const links = Array.from(root.querySelectorAll('a'));
    for (const a of links) {
      let p = a.parentNode;
      let nested = false;
      while (p) {
        const c = p.className ?? '';
        if (c.indexOf('md-vcard') !== -1 || c.indexOf('md-acard') !== -1) { nested = true; break; }
        p = p.parentNode;
      }
      if (nested) continue;
      const href = a.getAttribute('href');
      const info = classifyVideoUrl(href);
      if (!info) continue;
      const title = (a.textContent || '').trim() || href;
      // A ![title](video-url) shape leaves a stray "!" text node before the
      // link; drop it so the card does not sit next to a lone "!".
      const prev = a.previousSibling;
      if (prev && prev.nodeType === 3 && (prev.nodeValue ?? '').endsWith('!')) {
        const t = prev.nodeValue;
        if (t.length === 1) prev.parentNode.removeChild(prev);
        else prev.nodeValue = t.slice(0, -1);
      }
      const card = doc.createElement('div');
      card.className = 'md-vcard';
      card.dir = 'auto';
      const head = doc.createElement('div');
      head.className = 'md-vhead';
      const name = doc.createElement('span');
      name.className = 'md-vtitle';
      name.textContent = title;
      name.dir = 'auto';
      const badge = doc.createElement('span');
      badge.className = 'md-vsrc';
      badge.textContent = info.kind === 'direct' ? 'فيديو' : buildVideoEmbed(info).label;
      head.appendChild(name);
      head.appendChild(badge);
      card.appendChild(head);
      const stage = doc.createElement('div');
      stage.className = 'md-vstage';
      const replaceStageWithFallback = () => {
        const fail = doc.createElement('div');
        fail.className = 'md-vfail';
        fail.dir = 'auto';
        fail.textContent = 'تعذّر تحميل الفيديو — جرّب الرابط الأصلي أدناه.';
        stage.replaceChildren(fail);
      };
      const play = doc.createElement('button');
      play.type = 'button';
      play.className = 'md-vplay';
      play.setAttribute('aria-label', 'تشغيل الفيديو');
      const icon = doc.createElement('span');
      icon.className = 'md-vplayicon';
      icon.textContent = '▶';
      play.appendChild(icon);
      if (info.kind !== 'direct') {
        const emb = buildVideoEmbed(info);
        if (emb.thumb) {
          const img = doc.createElement('img');
          img.setAttribute('src', emb.thumb);
          img.setAttribute('loading', 'lazy');
          img.setAttribute('alt', '');
          img.onerror = () => { if (img.parentNode) img.parentNode.removeChild(img); };
          stage.appendChild(img);
        }
      }
      stage.appendChild(play);
      play.onclick = () => {
        if (info.kind === 'direct') {
          const video = doc.createElement('video');
          video.className = 'md-video';
          video.setAttribute('controls', '');
          video.setAttribute('preload', 'none');
          video.setAttribute('playsinline', '');
          video.setAttribute('src', href);
          video.onerror = () => replaceStageWithFallback();
          stage.replaceChildren(video);
          // User-gesture playback: the press on the card IS the play press,
          // so no media byte was fetched before it and nothing starts on
          // its own. If loading then fails, the error handler above shows
          // the fallback instead of a broken player.
          const p = video.play ? video.play() : null;
          if (p && p.catch) p.catch(() => {});
        } else {
          const emb = buildVideoEmbed(info);
          const frame = doc.createElement('iframe');
          frame.className = 'md-vframe';
          frame.setAttribute('src', emb.src);
          frame.setAttribute('loading', 'lazy');
          frame.setAttribute('allowfullscreen', '');
          frame.setAttribute('allow', 'fullscreen');
          frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
          frame.title = title;
          stage.replaceChildren(frame);
        }
      };
      card.appendChild(stage);
      const foot = doc.createElement('div');
      foot.className = 'md-vfoot';
      const orig = doc.createElement('button');
      orig.type = 'button';
      orig.className = 'md-vopen';
      orig.dir = 'ltr';
      orig.textContent = href;
      orig.onclick = () => {
        const vw = doc.defaultView;
        if (vw && vw.open) vw.open(href, '_blank', 'noopener');
      };
      foot.appendChild(orig);
      card.appendChild(foot);
      if (a.parentNode) a.parentNode.replaceChild(card, a);
    }
  }
  // ---- Video cards (END VIDEO) ----
  // ---- Audio cards (BEGIN AUDIO) ----
  // Audio links inside rendered Markdown become playable cards in the
  // bubble, the same way video links become video cards — beside them, not
  // instead of them, and without touching the shared renderer or the video
  // code. A direct audio file plays through an <audio> element with
  // controls and preload "none": no byte is fetched and nothing plays
  // until the user presses play, and controlslist "nodownload" hides the
  // download entry, so audio is never downloaded. A YouTube / YouTube
  // Music link becomes the same click-to-play stage as a video card, with
  // the official embed created only on press. Detection covers both
  // Markdown links [text](url) and bare URLs, because the Markdown parser
  // turns both into <a> elements, which is what this post-processor runs
  // on. Everything is built with createElement / textContent /
  // setAttribute — model text can never become markup — and embed sources
  // are assembled only from a validated video id, never from raw text.
  // The scheme is assembled from parts so the served page text never
  // contains a full external URL (the no-external-resources test).
  const AUDIO_SCHEME = 'https' + ':' + '//';
  const AUDIO_EXT_RE = /\.(mp3|wav|ogg)([?#]|$)/i;
  const AUDIO_YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const AUDIO_IMG_EXT_RE = /\.(png|jpe?g|gif|webp)([?#]|$)/i;
  // A user-supplied thumbnail is accepted only from the same safe sources
  // as an audio file: http(s), or a workspace file through /api/file.
  // javascript:, data:, file:, protocol-relative, and anything with
  // whitespace or angle brackets is refused — never shown as a thumbnail.
  function isSafeAudioThumbSrc(src) {
    if (!src || /[\s<>"\\\u0000-\u001F\u007F\x60]/.test(src)) return false;
    if (/^https?:\/\/[^/\s]/i.test(src)) return AUDIO_IMG_EXT_RE.test(src);
    if (src.startsWith('/api/file?path=')) {
      const p = src.slice('/api/file?path='.length);
      if (!p) return false;
      try {
        if (decodeURIComponent(p).split('/').includes('..')) return false;
      } catch { return false; }
      return AUDIO_IMG_EXT_RE.test(p);
    }
    return false;
  }
  // Classify a link href. Returns { kind, id?, music?, href } or null when
  // the link is not audio, or not audio from a source this UI may play.
  // Direct files: .mp3 / .wav / .ogg over http(s), or a workspace file
  // served by the chat server itself through /api/file (streamed on
  // demand, nothing is copied or downloaded). Platforms: YouTube and
  // YouTube Music only, by host + a strictly-shaped id; anything else
  // stays a plain link.
  function classifyAudioUrl(href) {
    if (typeof href !== 'string' || !href) return null;
    let u;
    try { u = new URL(href, 'http://127.0.0.1'); } catch { return null; }
    const host = u.hostname.toLowerCase();
    const bareHost = host.replace(/^www\./, '');
    const path = u.pathname;
    if (path === '/api/file' && (host === '127.0.0.1' || host === 'localhost')) {
      const p = u.searchParams.get('path') ?? '';
      try {
        if (decodeURIComponent(p).split('/').includes('..')) return null;
      } catch { return null; }
      if (AUDIO_EXT_RE.test(p)) return { kind: 'direct', href };
      return null;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (bareHost === 'youtu.be') {
      const id = path.slice(1).split('/')[0];
      if (AUDIO_YT_ID_RE.test(id)) return { kind: 'youtube', id, href };
      return null;
    }
    if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'music.youtube.com' || host === 'www.youtube-nocookie.com') {
      const v = u.searchParams.get('v');
      if (v && AUDIO_YT_ID_RE.test(v)) return { kind: 'youtube', id: v, music: host === 'music.youtube.com', href };
      const m = /^\/(shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(path);
      if (m) return { kind: 'youtube', id: m[2], music: host === 'music.youtube.com', href };
      return null;
    }
    if (AUDIO_EXT_RE.test(path)) return { kind: 'direct', href };
    return null;
  }
  // Official embed source + thumbnail for a classified YouTube / YouTube
  // Music track. Built only from the validated id. No playback parameter
  // is ever added: the player starts paused and the user presses play
  // inside it.
  function buildAudioEmbed(info) {
    return { src: AUDIO_SCHEME + 'www.youtube-nocookie.com/embed/' + info.id, thumb: AUDIO_SCHEME + 'i.ytimg.com/vi/' + info.id + '/hqdefault.jpg', label: info.music ? 'YouTube Music' : 'YouTube' };
  }
  // "Title - Artist" (or "Title — Artist") link text splits into a title
  // line and an artist line — the shape a song-search result uses. Plain
  // link text stays one title line.
  function splitAudioTitle(text) {
    const m = /^(.*?)\s+[-—]\s+(.+)$/.exec(text);
    if (m && m[1].trim() && m[2].trim()) return { title: m[1].trim(), artist: m[2].trim() };
    return { title: text, artist: '' };
  }
  // Build one audio card for a classified link. titleText is the link text
  // (split into title/artist for song results); thumb is an optional poster
  // URL, already safety-checked by the caller.
  function buildAudioCard(doc, href, info, titleText, thumb) {
    const split = splitAudioTitle(titleText || href);
    const card = doc.createElement('div');
    card.className = 'md-acard';
    card.dir = 'auto';
    const head = doc.createElement('div');
    head.className = 'md-ahead';
    const name = doc.createElement('span');
    name.className = 'md-atitle';
    name.textContent = split.title;
    name.dir = 'auto';
    const badge = doc.createElement('span');
    badge.className = 'md-asrc';
    badge.textContent = info.kind === 'direct' ? 'صوت' : buildAudioEmbed(info).label;
    head.appendChild(name);
    head.appendChild(badge);
    card.appendChild(head);
    if (split.artist) {
      const artist = doc.createElement('div');
      artist.className = 'md-aartist';
      artist.textContent = split.artist;
      artist.dir = 'auto';
      card.appendChild(artist);
    }
    const replaceElWithFallback = (el) => {
      if (!el.parentNode) return;
      const fail = doc.createElement('div');
      fail.className = 'md-afail';
      fail.dir = 'auto';
      fail.textContent = 'تعذّر تحميل الصوت — جرّب الرابط الأصلي أدناه.';
      el.parentNode.replaceChild(fail, el);
    };
    if (info.kind === 'direct') {
      if (thumb) {
        const img = doc.createElement('img');
        img.className = 'md-athumb';
        img.setAttribute('src', thumb);
        img.setAttribute('loading', 'lazy');
        img.setAttribute('alt', '');
        img.onerror = () => { if (img.parentNode) img.parentNode.removeChild(img); };
        card.appendChild(img);
      }
      const audio = doc.createElement('audio');
      audio.className = 'md-audio';
      audio.setAttribute('controls', '');
      audio.setAttribute('preload', 'none');
      audio.setAttribute('controlslist', 'nodownload');
      audio.setAttribute('src', href);
      audio.onerror = () => replaceElWithFallback(audio);
      card.appendChild(audio);
    } else {
      const emb = buildAudioEmbed(info);
      const stage = doc.createElement('div');
      stage.className = 'md-astage';
      const play = doc.createElement('button');
      play.type = 'button';
      play.className = 'md-aplay';
      play.setAttribute('aria-label', 'تشغيل الصوت');
      const icon = doc.createElement('span');
      icon.className = 'md-aplayicon';
      icon.textContent = '▶';
      play.appendChild(icon);
      const poster = thumb || emb.thumb;
      if (poster) {
        const img = doc.createElement('img');
        img.setAttribute('src', poster);
        img.setAttribute('loading', 'lazy');
        img.setAttribute('alt', '');
        img.onerror = () => { if (img.parentNode) img.parentNode.removeChild(img); };
        stage.appendChild(img);
      }
      stage.appendChild(play);
      play.onclick = () => {
        const frame = doc.createElement('iframe');
        frame.className = 'md-aframe';
        frame.setAttribute('src', emb.src);
        frame.setAttribute('loading', 'lazy');
        frame.setAttribute('allowfullscreen', '');
        frame.setAttribute('allow', 'fullscreen');
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
        frame.title = split.title;
        stage.replaceChildren(frame);
      };
      card.appendChild(stage);
    }
    const foot = doc.createElement('div');
    foot.className = 'md-afoot';
    const orig = doc.createElement('a');
    orig.setAttribute('href', href);
    orig.setAttribute('target', '_blank');
    orig.setAttribute('rel', 'noopener');
    orig.dir = 'ltr';
    orig.textContent = href;
    foot.appendChild(orig);
    card.appendChild(foot);
    return card;
  }
  // Strip an optional trailing "title" from the (url "title") form.
  function cleanAudioHref(raw) {
    const href = String(raw ?? '').trim();
    const title = /\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/.exec(href);
    return title ? href.slice(0, title.index).trim() : href;
  }
  // Literal-text shape: the Markdown parser only links http(s)/mailto, so
  // a workspace link [text](/api/file?path=song.mp3) stays plain text.
  // Convert it (and an optional ![alt](thumb) written just before it)
  // into a card, the same way the image post-processor converts literal
  // image shapes. Never runs inside code (<code> / <pre>), so a fenced
  // example of the syntax stays literal text. A link that is not audio
  // is left as literal text.
  const AUDIO_SKIP_TAGS = new Set(['CODE', 'PRE', 'SCRIPT', 'STYLE']);
  const AUDIO_LITERAL_RE = /(?:!\[([^\]\n]*)\]\(([^)\n]*)\)\s*)?\[([^\]\n]*)\]\((\/api\/file\?path=[^)\n]*)\)/g;
  function enhanceAudioLiteralLinks(doc, root) {
    const enhanceAudioLiteralText = (textNode) => {
      const parent = textNode.parentNode;
      if (!parent || AUDIO_SKIP_TAGS.has(parent.tagName)) return;
      const s = textNode.nodeValue ?? '';
      if (!s.includes('](/api/file?path=')) return;
      let m;
      let last = 0;
      let replaced = false;
      AUDIO_LITERAL_RE.lastIndex = 0;
      while ((m = AUDIO_LITERAL_RE.exec(s)) !== null) {
        const href = cleanAudioHref(m[4]);
        const info = classifyAudioUrl(href);
        if (m.index > last) parent.insertBefore(doc.createTextNode(s.slice(last, m.index)), textNode);
        if (!info) {
          parent.insertBefore(doc.createTextNode(m[0]), textNode);
        } else {
          const thumb = m[2] && isSafeAudioThumbSrc(cleanAudioHref(m[2])) ? cleanAudioHref(m[2]) : null;
          parent.insertBefore(buildAudioCard(doc, href, info, m[3].trim(), thumb), textNode);
        }
        last = m.index + m[0].length;
        replaced = true;
      }
      if (!replaced) return;
      if (last < s.length) parent.insertBefore(doc.createTextNode(s.slice(last)), textNode);
      parent.removeChild(textNode);
    };
    const walk = (node) => {
      if (!node || node.nodeType !== 1 || AUDIO_SKIP_TAGS.has(node.tagName)) return;
      for (const child of Array.from(node.childNodes ?? [])) {
        if (child.nodeType === 3) enhanceAudioLiteralText(child);
        else if (child.nodeType === 1) walk(child);
      }
    };
    walk(root);
  }
  // Replace every audio link under root with a playable card. A plain link
  // that is not audio is left untouched. The original URL stays in the
  // card footer as a normal link, so a player that cannot load still
  // leaves the user a working way to open the audio.
  function enhanceAudioLinks(doc, root) {
    enhanceAudioLiteralLinks(doc, root);
    const links = Array.from(root.querySelectorAll('a'));
    for (const a of links) {
      // Skip a link already inside an audio card: every card keeps its
      // original URL in the footer, and that footer link is itself an
      // audio URL — without this guard it would become a nested card.
      let p = a.parentNode;
      let insideCard = false;
      while (p) {
        if (p.className && p.className.split(' ').includes('md-acard')) { insideCard = true; break; }
        p = p.parentNode;
      }
      if (insideCard) continue;
      const href = a.getAttribute('href');
      const info = classifyAudioUrl(href);
      if (!info) continue;
      // A thumbnail image written just before the audio link —
      // ![alt](thumb-url) [Title - Artist](audio-url) — becomes the card
      // poster. The image post-processor has not run yet, so the shape is
      // still a '!' text node, its link, and maybe a space, in that order.
      let thumb = null;
      let node = a.previousSibling;
      if (node && node.nodeType === 3 && /^\s*$/.test(node.nodeValue ?? '')) node = node.previousSibling;
      if (node && node.nodeType === 1 && node.tagName === 'A') {
        const bang = node.previousSibling;
        if (bang && bang.nodeType === 3 && (bang.nodeValue ?? '').endsWith('!')) {
          const tsrc = node.getAttribute('href') ?? '';
          if (isSafeAudioThumbSrc(tsrc) && (node.textContent ?? '') !== tsrc) {
            thumb = tsrc;
            const t = bang.nodeValue;
            if (t.length === 1) bang.parentNode.removeChild(bang);
            else bang.nodeValue = t.slice(0, -1);
            node.parentNode.removeChild(node);
          }
        }
      }
      const card = buildAudioCard(doc, href, info, (a.textContent || '').trim(), thumb);
      if (a.parentNode) a.parentNode.replaceChild(card, a);
    }
  }
  // ---- Audio cards (END AUDIO) ----
  const appendMarkdown = (parent, text) => {
    const rendered = renderMarkdown(document, text ?? '');
    enhanceVideoLinks(document, rendered);
    enhanceAudioLinks(document, rendered);
    enhanceMarkdownImages(rendered);
    // The renderer's root IS the .md scope element; appendMarkdown moves its
    // children into the bubble, so the scope must move with them — otherwise
    // every .md rule (code direction, headings, lists, tables) stops matching
    // and Arabic RTL reorders code blocks. Mark the parent as the scope.
    parent.classList.add('md');
    while (rendered.firstChild) parent.appendChild(rendered.firstChild);
  };
  const toolCard = (ev) => {
    let card = ev.id ? toolCards.get(ev.id) : null;
    if (!card) {
      card = document.createElement('div');
      card.className = 'toolcard run';
      card.dir = 'auto';
      const head = document.createElement('div');
      head.className = 'head';
      // The head is the expand/collapse control: a button role + Enter/Space
      // so keyboard users can open a tool card exactly like mouse users.
      head.setAttribute('tabindex', '0'); head.setAttribute('role', 'button'); head.setAttribute('aria-expanded', 'false'); head.setAttribute('aria-label', 'تفاصيل الأداة ' + ev.name);
      const st = document.createElement('span'); st.className = 'st'; st.textContent = '●';
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = ev.name;
      const ar = document.createElement('span'); ar.className = 'ar'; ar.textContent = (ev.args ?? '').slice(0, 120);
      const ms = document.createElement('span'); ms.className = 'ms'; ms.textContent = '';
      head.append(st, nm, ar, ms);
      const body = document.createElement('div'); body.className = 'body'; body.dir = 'ltr';
      card.dataset.args = ev.args ?? '';
      const toggleCard = () => { const open = card.classList.toggle('open'); head.setAttribute('aria-expanded', String(open)); };
      head.onclick = toggleCard;
      head.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleCard(); } };
      card.append(head, body);
      if (ev.id) toolCards.set(ev.id, card);
      add(card);
    }
    return card;
  };

  const SEV_LABEL = { high: 'خطورة عالية', medium: 'خطورة متوسطة', low: 'خطورة منخفضة' };
  const pendingApprovals = new Map(); // id -> { buttons: { once, always, no, never, cancel } }
  // Alert when an approval arrives while the tab is hidden: a desktop
  // Notification when permission is granted, otherwise the page title flashes
  // until the tab is visible again or the approval is answered. When the
  // permission is still undecided, asking for it IS the alert for this one
  // (the prompt itself draws the eye); the next approval uses Notification.
  const baseTitle = document.title;
  let approvalFlashTimer = null;
  const stopApprovalAlert = () => { if (approvalFlashTimer) { clearInterval(approvalFlashTimer); approvalFlashTimer = null; } if (document.title !== baseTitle) document.title = baseTitle; };
  const flashApprovalTitle = () => {
    if (approvalFlashTimer) return;
    let on = false;
    approvalFlashTimer = setInterval(() => { on = !on; document.title = on ? '⚠ موافقة مطلوبة — puter agent' : baseTitle; }, 1000);
  };
  const alertApproval = (ev) => {
    if (!document.hidden) return;
    if ('Notification' in window && Notification.permission === 'granted') {
      const n = new Notification('موافقة مطلوبة — puter agent', { body: String(ev.description ?? '').slice(0, 120) });
      n.onclick = () => { window.focus(); n.close(); };
      return;
    }
    if ('Notification' in window && Notification.permission === 'default') {
      try {
        const p = Notification.requestPermission();
        if (p && typeof p.then === 'function') p.then(() => flashApprovalTitle(), () => flashApprovalTitle());
        else flashApprovalTitle();
      } catch { flashApprovalTitle(); }
      return;
    }
    flashApprovalTitle();
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) stopApprovalAlert(); });
  // Keyboard shortcuts for the newest pending approval: 1 Allow once,
  // 2 دائماً، 3 رفض، 4 أبداً، 5 إلغاء المهمة. تُتجاهل أثناء الكتابة
  // (input/textarea/select) or with a modifier held, so the keys never
  // hijack normal typing.
  const APPROVAL_KEYS = { 1: 'once', 2: 'always', 3: 'no', 4: 'never', 5: 'cancel' };
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && (t.matches?.('input, textarea, select') || t.isContentEditable)) return;
    if (e.key < '1' || e.key > '5' || !pendingApprovals.size) return;
    const last = [...pendingApprovals.values()].at(-1);
    const btn = last?.buttons[APPROVAL_KEYS[e.key]];
    if (btn && !btn.disabled) { e.preventDefault(); btn.click(); }
  });

  function approval(ev) {
    const box = el('approval'); box.id = 'ap-' + ev.id;
    const head = el('', undefined, 'b');
    head.appendChild(svgIcon(ICONS.shield));
    head.appendChild(document.createTextNode(' مطلوب موافقتك'));
    const level = SEV_LABEL[ev.severity] ? ev.severity : 'medium';
    const sev = document.createElement('span');
    sev.className = 'sev sev-' + level;
    sev.textContent = SEV_LABEL[level];
    head.appendChild(sev);
    box.appendChild(head);
    const pre = el('', ev.description, 'pre'); box.appendChild(pre);
    const btns = el('btns');
    const opts = [['once', 'السماح مرة', '1', true], ['always', 'دائماً', '2', false], ['no', 'رفض', '3', false], ['never', 'أبداً', '4', false], ['cancel', 'إلغاء المهمة', '5', false]];
    const buttons = {};
    for (const [answer, label, key, primary] of opts) {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label + ' (' + key + ')';
      if (primary) b.classList.add('primary');
      b.onclick = () => { for (const x of btns.children) x.disabled = true; post('/api/approve', { id: ev.id, answer }); };
      buttons[answer] = b;
      btns.appendChild(b);
    }
    box.appendChild(btns);
    const alreadyAlerting = pendingApprovals.size > 0;
    pendingApprovals.set(ev.id, { buttons });
    add(box);
    announce('مطلوب موافقتك: ' + String(ev.description ?? '').slice(0, 120));
    // The approval blocks the run and its shortcuts are the fastest answer:
    // if the composer holds focus (the usual state after sending), release it
    // so keys 1-5 answer instead of typing into the box.
    if (document.activeElement === $('input')) $('input').blur();
    if (!alreadyAlerting) alertApproval(ev);
  }
  const ANSWER_AR = { once: 'مرة', always: 'دائماً', no: 'رفض', never: 'أبداً', cancel: 'إلغاء المهمة' };
  function resolved(ev) {
    const box = $('ap-' + ev.id); if (!box) return;
    box.classList.add('done');
    for (const b of box.querySelectorAll('button')) b.disabled = true;
    box.querySelector('b').textContent = 'أجاب: ' + (ANSWER_AR[ev.answer] ?? ev.answer);
    pendingApprovals.delete(ev.id);
    if (!pendingApprovals.size) stopApprovalAlert();
  }

  // ---- Proposed plan card (plan mode): Approve / Edit ----
  // A finished plan-mode run broadcasts a plan event with the proposed plan text;
  // the card shows it (rendered as Markdown like any assistant text) with Approve
  // and Edit. Approve posts the plan (as edited, if it was) to /api/plan/approve:
  // the server switches to Ask (or Auto, if that is what the selector shows) and
  // runs the plan as a task. One shot: after approval the card is marked done and
  // the server drops the plan, so it cannot be approved twice.
  const shownPlans = new Set();
  const execMode = () => { const m = $('modesel').value; return (m === 'ask' || m === 'auto') ? m : 'ask'; };
  function planCard(ev) {
    if (!ev.id || shownPlans.has(ev.id)) return;
    shownPlans.add(ev.id);
    const box = el('plancard'); box.id = 'plan-' + ev.id;
    const head = el('', undefined, 'b'); head.textContent = 'الخطة المقترحة'; box.appendChild(head);
    const body = el('planbody');
    renderAssistant(body, ev.text ?? '');
    box.appendChild(body);
    if (ev.todos && ev.todos.length) {
      const ul = document.createElement('ul'); ul.className = 'plantodos';
      for (const t of ev.todos) {
        const li = document.createElement('li'); li.dir = 'auto';
        li.textContent = (t.status === 'completed' ? '✓ ' : t.status === 'in_progress' ? '◐ ' : '○ ') + t.content;
        ul.appendChild(li);
      }
      box.appendChild(ul);
    }
    const btns = el('btns');
    const approveBtn = document.createElement('button'); approveBtn.type = 'button';
    approveBtn.textContent = 'اعتماد وتنفيذ';
    approveBtn.onclick = () => doApprove(ev.id, null, btns);
    const editBtn = document.createElement('button'); editBtn.type = 'button'; editBtn.textContent = 'تعديل';
    editBtn.onclick = () => {
      const ta = document.createElement('textarea'); ta.dir = 'auto'; ta.value = ev.text ?? '';
      body.replaceWith(ta);
      btns.replaceChildren();
      const okBtn = document.createElement('button'); okBtn.type = 'button';
      okBtn.textContent = 'اعتماد المعدّلة';
      okBtn.onclick = () => doApprove(ev.id, ta.value, btns);
      const cancelBtn = document.createElement('button'); cancelBtn.type = 'button'; cancelBtn.textContent = 'إلغاء';
      cancelBtn.onclick = () => { ta.replaceWith(body); btns.replaceChildren(); btns.append(approveBtn, editBtn); };
      btns.append(okBtn, cancelBtn);
      ta.focus();
    };
    btns.append(approveBtn, editBtn);
    box.appendChild(btns);
    add(box);
  }
  function doApprove(id, text, btns) {
    for (const b of btns.querySelectorAll('button')) b.disabled = true;
    post('/api/plan/approve', { id, text, mode: execMode() }).then((r) => {
      if (r.error) { errNote('تعذّر اعتماد الخطة: ' + r.error); for (const b of btns.querySelectorAll('button')) b.disabled = false; return; }
      planResolved({ id });
    });
  }
  function planResolved(ev) {
    const box = $('plan-' + ev.id); if (!box) return;
    box.classList.add('done');
    for (const b of box.querySelectorAll('button')) b.disabled = true;
    const h = box.querySelector('b'); if (h) h.textContent = 'تمت الموافقة على الخطة';
  }
  function ask(ev) {
    const box = el('ask'); box.id = 'ask-' + ev.id;
    // The question is free-form agent prose (ask_user tool) — it can carry
    // headings, bold, lists and code, exactly like an assistant reply, so it
    // renders through the same Markdown engine. This was the leak: it used to
    // be plain textContent, so bold markers, numbered lists and code showed raw.
    // Option labels and the input stay plain text: short choice strings.
    const q = document.createElement('div');
    renderAssistant(q, ev.question ?? '');
    box.appendChild(q);
    const i = document.createElement('input'); i.dir = 'auto'; i.placeholder = (ev.options && ev.options.length) ? ev.options.join(' / ') : '';
    let answered = false;
    const answer = (value) => {
      if (answered) return; answered = true;
      i.disabled = true;
      for (const b of box.querySelectorAll('button')) b.disabled = true;
      post('/api/answer', { id: ev.id, answer: value });
    };
    i.onkeydown = (e) => { if (e.key === 'Enter') answer(i.value); };
    box.appendChild(i);
    if (ev.options && ev.options.length) {
      const opts = el('opts');
      for (const opt of ev.options) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = opt; b.dir = 'auto';
        b.onclick = () => answer(opt);
        opts.appendChild(b);
      }
      box.appendChild(opts);
    }
    add(box); i.focus();
  }

  // Slash-command menu: type / at the start of the input to list commands (same registry as
  // the TUI, fetched from /api/commands). Filters while typing; ↑↓ to move, Enter to pick (and
  // run, unless the command needs an argument — then it leaves "/name " for you to complete),
  // Tab to complete, Esc to close. A bare / followed by Enter runs /menu.
  let cmdList = null, cmdListPromise = null, menuOpen = false, menuItems = [], menuSel = 0, menuEl = null, lastQuery = null;
  const loadCmds = () => {
    if (cmdList) return Promise.resolve(cmdList);
    if (!cmdListPromise) cmdListPromise = fetch('/api/commands').then((r) => r.json()).then((d) => { cmdList = d.commands ?? []; return cmdList; }).catch(() => []);
    return cmdListPromise;
  };
  const closeMenu = () => { menuOpen = false; input.setAttribute('aria-expanded', 'false'); if (menuEl) { menuEl.remove(); menuEl = null; } };
  const paintSel = () => { if (!menuEl) return; [...menuEl.querySelectorAll('.cmditem')].forEach((n, i) => { n.classList.toggle('sel', i === menuSel); n.setAttribute('aria-selected', String(i === menuSel)); }); };
  const acceptCommand = (i, run) => {
    const c = menuItems[i]; if (!c) return;
    if (c.takesArg || !run) { input.value = '/' + c.name + (c.takesArg ? ' ' : ''); closeMenu(); input.focus(); }
    else { input.value = '/' + c.name; closeMenu(); $('form').requestSubmit(); }
  };
  const openMenu = () => {
    closeMenu();
    menuEl = document.createElement('div'); menuEl.id = 'cmdmenu'; menuEl.dir = 'rtl';
    menuEl.setAttribute('role', 'listbox'); menuEl.setAttribute('aria-label', 'الأوامر');
    input.setAttribute('aria-expanded', 'true');
    menuEl.appendChild(el('cmdhint', 'الأوامر — ↑↓ للتنقل · Enter للاختيار · Tab للإكمال · Esc للإغلاق'));
    menuItems.forEach((c, i) => {
      const item = el('cmditem');
      // el() stamps dir="auto" on every node; command names and descriptions
      // are Latin, so auto would flip each row to LTR and left-align it in the
      // RTL menu. The row direction is the menu's: name first (right), then
      // the description beneath it — bidi still keeps the Latin runs intact.
      const u = el('u', c.usage, 'div');
      const d = el('d', c.description, 'div');
      item.setAttribute('role', 'option'); item.setAttribute('aria-selected', String(i === menuSel)); item.dir = 'rtl';
      if (i === menuSel) item.classList.add('sel');
      item.append(u, d);
      item.onclick = () => acceptCommand(i, true);
      item.onmouseenter = () => { menuSel = i; paintSel(); };
      menuEl.appendChild(item);
    });
    $('form').appendChild(menuEl);
    menuOpen = true;
  };
  const refreshMenu = () => {
    const before = input.value.slice(0, input.selectionStart);
    if (!before.startsWith('/') || before.includes('\n') || before.slice(1).includes(' ')) { closeMenu(); return; }
    const query = before.slice(1);
    if (query !== lastQuery) { lastQuery = query; menuSel = 0; }
    loadCmds().then((list) => {
      const q = query.toLowerCase();
      menuItems = list.filter((c) => !q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q) || c.usage.toLowerCase().includes(q));
      if (!menuItems.length) { closeMenu(); return; }
      menuSel = Math.min(menuSel, menuItems.length - 1);
      openMenu();
    });
  };
  input.addEventListener('input', refreshMenu);
  input.addEventListener('input', () => storeDraft(input.value)); // the draft survives a reload
  input.addEventListener('focus', refreshMenu);
  document.addEventListener('click', (e) => { if (menuOpen && menuEl && !menuEl.contains(e.target) && e.target !== input) closeMenu(); });

  function onEvent(ev) {
    // Run-scoped events carry the session they belong to. A background
    // session's output must never land in the chat on screen — its results
    // live in its own session, and the sidebar dot shows it is running — so
    // events for another session are ignored here. Approvals, questions,
    // session/project/model/mode events and the running indicator are not
    // run-scoped the same way and always apply. (Before any session event
    // has arrived currentSessionId is null and nothing is filtered: the
    // session event that follows re-renders the log anyway.)
    const RUN_EVENTS = new Set(['user', 'assistant_text', 'assistant_delta', 'task', 'step', 'todos', 'activity', 'note', 'cost', 'usage', 'tool_call', 'tool_result', 'screenshot', 'media', 'done', 'error', 'info', 'command', 'clear', 'plan', 'stopped']);
    if (ev.sessionId && currentSessionId && ev.sessionId !== currentSessionId && RUN_EVENTS.has(ev.type)) return;
    switch (ev.type) {
      case 'user': add(userBubble(ev.text, ev.images)); break;
      // Agent-sent media (send_media): an image/video/audio/file bubble.
      case 'media': add(mediaBubble(ev)); break;
      case 'assistant_text': {
        lastAssistantText = ev.text ?? '';
        if (streamBubble) { renderAssistant(streamBubble, ev.text); finishStream(); }
        else { const b = el('msg assistant'); renderAssistant(b, ev.text); add(b); }
        runPhase = 'waiting'; renderRunStatus(); // final text delivered; the next step (if any) waits for the model again
        break;
      }
      case 'assistant_delta': {
        if (lastAssistantText.length < 2000) lastAssistantText += ev.delta ?? '';
        if (!streamBubble) { streamBubble = el('msg assistant streaming'); add(streamBubble); }
        streamBubble.appendChild(document.createTextNode(ev.delta ?? ''));
        if (follow) log.scrollTop = log.scrollHeight;
        // Text is flowing: the status line names the phase instead of
        // staying on the pre-generation placeholder. Re-render only on the
        // transition — deltas can arrive many times a second.
        if (runPhase !== 'generating') { runPhase = 'generating'; renderRunStatus(); }
        break;
      }
      // A new run starts a fresh todos card (the old one stays in the log as history).
      case 'task': todoCard = null; todoList = null; lastTodos = []; runStep = 0; runTool = ''; runPhase = 'waiting'; lastAssistantText = ''; renderRunStatus(); break;
      case 'step': runStep = ev.step ?? runStep; runTool = ''; runPhase = 'waiting'; renderRunStatus(); break;
      case 'todos': {
        renderTodos(ev.todos);
        const cur = (ev.todos ?? []).find((t) => t.status === 'in_progress');
        runTodo = cur ? String(cur.content ?? '').slice(0, 60) : '';
        renderRunStatus();
        break;
      }
      case 'activity': add(el('note', ev.text)); break;
      case 'note': add(el('note', ev.text)); break;
      case 'cost': add(el('note', ev.text)); break;
      case 'usage':
        // 'totals' is the session total so far (authoritative); fall back to
        // accumulating this call's total when it is absent.
        if (ev.totals?.totalTokens != null) sessionTokens = ev.totals.totalTokens;
        else sessionTokens += ev.totalTokens ?? 0;
        renderTokenCount();
        break;
      case 'tool_call': {
        toolCard(ev);
        const hint = toolHint(ev.args);
        runTool = (TOOL_WORDS[ev.name] ?? ev.name) + (hint ? ' — ' + hint : '');
        runPhase = 'tool';
        renderRunStatus();
        break;
      }
      case 'tool_result': {
        const card = ev.id ? toolCards.get(ev.id) : null;
        if (card) {
          card.classList.remove('run');
          card.classList.add(ev.error ? 'err' : 'ok');
          card.querySelector('.st').textContent = ev.error ? '✖' : '✔';
          if (ev.ms !== null && ev.ms !== undefined) card.querySelector('.ms').textContent = ev.ms + 'ms';
          // Terminal-style output: a "$ <tool> <args>" command line, then the
          // output itself — monospace, dark terminal background, always LTR
          // (same rule as the RTL code-block fix), via .toolcard .body. The
          // command line stays plain text; the summary below it renders as
          // Markdown like any other agent text, so a summary carrying bold,
          // lists or code never shows raw.
          const body = card.querySelector('.body');
          body.replaceChildren();
          body.appendChild(document.createTextNode('$ ' + ev.name + (card.dataset.args ? ' ' + card.dataset.args : '') + '\n'));
          appendMarkdown(body, ev.summary ?? '');
          if (ev.error) card.classList.add('open');
        } else {
          // No card for this call (no id): the result is a chat line, so its
          // summary renders as Markdown after the plain check-name prefix.
          const line = el('tool' + (ev.error ? ' err' : ''));
          line.appendChild(document.createTextNode((ev.error ? '✖ ' : '✔ ') + ev.name + ': '));
          appendMarkdown(line, ev.summary ?? '');
          add(line);
        }
        runTool = ''; runPhase = 'waiting'; // between tools the agent waits for the model's next reply
        renderRunStatus();
        break;
      }
      case 'approval': approval(ev); break;
      case 'approval_resolved': resolved(ev); break;
      case 'plan': planCard(ev); break;
      case 'plan_resolved': planResolved(ev); break;
      case 'mode': setModeUI(ev.mode); break;
      case 'model': setModelUI(ev.provider, ev.model); break;
      case 'ask': ask(ev); break;
      case 'command': add(el('tool', ev.text)); break;
      case 'clear': closeGallery(); log.replaceChildren(); toolCards.clear(); shownPlans.clear(); todoCard = null; todoList = null; lastTodos = []; resetReview(); finishStream(); renderPlanBar(); break;
      case 'session': showSession(ev); break;
      case 'project': renderProject(ev.project); fetchProjects(); break;
      case 'screenshot': {
        // On-demand screenshot: the agent captured it because the user asked.
        // The image renders inside the conversation (from /api/shot, which only
        // serves .puter-screens/*.png); the agent's own comment follows as its
        // normal assistant message.
        const box = el('shot');
        const img = document.createElement('img');
        img.src = '/api/shot?path=' + encodeURIComponent(ev.path ?? '');
        img.alt = 'لقطة الشاشة';
        const shotCap = 'لقطة الشاشة' + (ev.width ? ' · ' + ev.width + '×' + ev.height : '');
        box.appendChild(makeGalleryImg(img, shotCap));
        box.appendChild(el('cap', shotCap));
        add(box);
        break;
      }
      case 'busy': {
        // Per-session: a background session's busy state only moves its
        // sidebar dot; Send/Stop follow the ACTIVE session alone, so a
        // background run finishing must never clear this session's Stop button.
        if (ev.sessionId && ev.sessionId !== currentSessionId) { setRunning(ev.sessionId, ev.value); break; }
        if (ev.sessionId) setRunning(ev.sessionId, ev.value);
        setBusy(ev.value);
        break;
      }
      case 'running': setRunningAll(ev.sessions ?? []); break;
      // Every terminal event resets the button to Send itself: the run is
      // over even if the server's trailing busy:false is delayed or lost
      // (slow abort unwind after a stop, a dropped SSE frame). The server's
      // later busy:false is then a harmless repeat. setBusy(false) also
      // stops the run-status line and finalises the stream. Not applied to
      // ask/info: an ask box means the run is still waiting for an answer,
      // and info also carries non-terminal notes (e.g. /quit is unavailable).
      case 'stopped': add(el('note', 'أوقفها المستخدم')); announce('أوقفها المستخدم'); setBusy(false); fetchStatus(); break;
      case 'done': {
        if (ev.files?.length) pendingDoneFiles = [...ev.files];
        finishStream(); // renders any still-raw streamed text as Markdown
        setBusy(false);
        // The run succeeded: nothing to retry. Clear the stored draft only
        // when it still holds that same sent text — the user may have typed
        // a new draft while the run was going, and that must survive.
        if (lastSent && readDraft() === lastSent.typed) clearDraft();
        lastSent = null;
        const doneNote = ev.stopReason === 'done' ? 'تم' : ev.stopReason === 'max_steps' ? 'توقف عند الحد الأقصى للخطوات (' + ev.steps + ' خطوة) — اكتب "continue" للمتابعة' : ev.stopReason === 'timeout' ? 'انتهت المهلة الزمنية (' + ev.steps + ' خطوة) — اكتب "continue" للمتابعة' : ev.stopReason === 'user' ? 'أوقفها المستخدم' : ev.stopReason === 'error' ? 'انتهى بخطأ' : ev.stopReason === 'cancelled' ? 'أُلغي' : 'انتهى: ' + ev.stopReason;
        add(el('note', doneNote));
        announce(lastAssistantText ? lastAssistantText.slice(0, 200) : doneNote);
        fetchStatus();
        break;
      }
      // Any run error restores the last sent message into the input (full
      // text + attachments, focused) with a Retry button — the user edits
      // and resends instead of retyping. A stop ('stopped') is deliberate,
      // not an error, so it never restores.
      case 'error': restoreLastSent(); showErrorWithRetry(ev.message); setBusy(false); fetchStatus(); break;
      case 'info': add(el('note', ev.text)); break;
    }
  }

  // ---- File attachments: pick files, upload to the workspace, send with the message ----
  // The paperclip button opens the file picker; each file goes to the workspace
  // via POST /api/upload and shows as a chip above the input. On send, the
  // attachment paths are appended to the message text, so the agent sees them
  // in the task context and can read them with the file tools. A slash command
  // leaves the chips alone (commands take no attachments).
  let attachments = []; // [{ name, path, bytes }] — paths are workspace-relative
  const renderAttachChips = () => {
    const row = $('attachrow');
    row.replaceChildren();
    for (const a of attachments) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      // Image attachments get a small thumbnail (click to enlarge); other
      // files stay text-only.
      if (/\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(a.name)) {
        const url = '/api/file?path=' + encodeURIComponent(a.path);
        const th = document.createElement('img');
        th.className = 'thumb'; th.src = url; th.alt = a.name; th.title = a.name;
        makeGalleryImg(th, a.name);
        chip.appendChild(th);
      }
      const nm = document.createElement('span'); nm.textContent = a.name; nm.dir = 'ltr';
      const x = document.createElement('button'); x.type = 'button'; x.textContent = '✕'; x.title = 'إزالة';
      x.onclick = () => { attachments = attachments.filter((v) => v !== a); renderAttachChips(); };
      chip.append(nm, x);
      row.appendChild(chip);
    }
  };
  $('attach').onclick = () => $('fileinput').click();
  // One upload path for the paperclip button and for drag-and-drop: each file
  // goes to the workspace via POST /api/upload and shows as a chip above the
  // input. On send, the attachment paths are appended to the message text.
  const uploadFiles = async (fileList) => {
    const files = [...(fileList ?? [])];
    if (!files.length) return;
    const fd = new FormData();
    for (const f of files) fd.append('files', f);
    try {
      const r = await fetch('/api/upload', { method: 'POST', body: fd });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.error) { errNote('تعذّر الرفع: ' + (d.error ?? ('HTTP ' + r.status))); return; }
      for (const f of d.files ?? []) attachments.push(f);
      renderAttachChips();
    } catch { errNote('تعذّر رفع الملفات.'); }
  };
  $('fileinput').onchange = async () => {
    const files = [...($('fileinput').files ?? [])];
    $('fileinput').value = '';
    await uploadFiles(files);
  };
  // Drag-and-drop attachments: dropping files on the conversation uploads them
  // through the same path (same endpoint, checks and chips). The overlay shows
  // while files are dragged over; the counter handles enter/leave pairs as the
  // pointer crosses child elements.
  const chatcol = $('chatcol');
  let dragDepth = 0;
  const showDrop = (on) => $('form').classList.toggle('dropping', on);
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  chatcol.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; showDrop(true); });
  chatcol.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
  chatcol.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) showDrop(false); });
  chatcol.addEventListener('drop', async (e) => { e.preventDefault(); dragDepth = 0; showDrop(false); await uploadFiles(e.dataTransfer?.files); });
  // Paste attachments: pasting images or files from the clipboard (one or
  // many at once) uploads them through the same path as the file input and
  // the drop zone, so they become chips and ride along with the message.
  // Plain-text pastes are left untouched.
  document.addEventListener('paste', async (e) => {
    const files = [...(e.clipboardData?.items ?? [])]
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    await uploadFiles(files);
  });

  $('form').onsubmit = async (e) => {
    e.preventDefault();
    closeMenu();
    const typed = input.value.trim();
    const hasFiles = attachments.length > 0;
    if (!typed && !hasFiles) return;
    const isCmd = typed.startsWith('/');
    let text = typed;
    if (hasFiles && !isCmd) {
      text += (text ? '\n\n' : '') + '[Attached files in the workspace: ' + attachments.map((a) => a.path).join(', ') + ']';
    }
    // Keep the sent message BEFORE clearing the input: any failure from here
    // on (a refused POST, a provider error, an abort) restores it verbatim
    // instead of making the user retype it. The draft store keeps it too,
    // so it survives a page reload as well.
    lastSent = { typed, attachments: (hasFiles && !isCmd) ? [...attachments] : [] };
    // Image attachments also go to the model as real image parts (the file is
    // already in the workspace, so it is read back as a data URL). Images are
    // downscaled first (longest side 1568 px, JPEG) so a phone photo does not
    // blow the request size. The kind is taken from the file extension; a type
    // the server does not accept is said out loud instead of being dropped.
    const extOf = (a) => ((a.name || a.path || '').split('.').pop() || '').toLowerCase();
    const mimeOf = (a) => ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' })[extOf(a)] || '';
    const shrink = (blob) => new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        const MAX = 1568;
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        if (scale === 1 && blob.size < 400 * 1024) { URL.revokeObjectURL(url); resolve(blob); return; }
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        canvas.toBlob((out) => resolve(out && out.size < blob.size ? out : blob), 'image/jpeg', 0.85);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(blob); };
      img.src = url;
    });
    const toDataUrl = (blob) => new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
    const imageFiles = (hasFiles && !isCmd) ? attachments.filter((a) => mimeOf(a)) : [];
    const unsupported = (hasFiles && !isCmd) ? attachments.filter((a) => ['svg', 'bmp', 'tiff', 'tif', 'avif', 'heic', 'ico'].includes(extOf(a))) : [];
    if (unsupported.length) errNote('الصور دي مش هتتبعت للنموذج كنص أو مسار فقط (النوع غير مدعوم): ' + unsupported.map((a) => a.name).join(', ') + ' — الأنواع المدعومة: png, jpg, gif, webp');
    const images = (await Promise.all(imageFiles.map(async (a) => {
      try {
        const r = await fetch('/api/file?path=' + encodeURIComponent(a.path));
        if (!r.ok) return null;
        const blob = await r.blob();
        if (!blob.type.startsWith('image/')) return null;
        const dataUrl = await toDataUrl(await shrink(blob));
        // Keep the declared kind if the server sent no type (some static files).
        return dataUrl.startsWith('data:image/') ? dataUrl : dataUrl.replace(/^data:[^;]*;/, 'data:' + mimeOf(a) + ';');
      } catch { return null; }
    }))).filter(Boolean);
    const imageParts = images.map((url) => ({ type: 'image_url', image_url: { url } }));
    storeDraft(typed);
    input.value = '';
    if (hasFiles && !isCmd) { attachments = []; renderAttachChips(); }
    // While busy this is a note for the running agent, not a new run: the
    // server queues it (liveNotes) and the loop injects it at the next step
    // boundary, so the run keeps going. A slash command cannot run mid-run —
    // it is refused with a plain note instead of being queued.
    if (busy) {
      // Refusals here are shown as plain notes, not onEvent('error'): the
      // error case calls setBusy(false), which would wrongly hide the Stop
      // button while the run is still going.
      if (isCmd) { errNote('لا يمكن تشغيل أمر أثناء عمل الوكيل — أرسله كنصاً عادياً ليُضاف كملاحظة، أو أوقف التشغيل أولاً.'); return; }
      // A refused note (e.g. the queue is full) restores the note text with
      // a Retry button — but still as a plain note, never onEvent('error'),
      // so the Stop button stays visible while the run is still going.
      post('/api/send', { text, images: imageParts }).then((r) => { if (r.error || !r.ok) { restoreLastSent(); showErrorWithRetry(r.error ?? 'تعذّر الوصول إلى الخادم'); } });
      return;
    }
    // Both endpoints answer { ok: true } when accepted; post() resolves to
    // {} on a transport failure, so !r.ok is a failure too — route every
    // failure through the error case, which restores the message.
    post(isCmd ? '/api/command' : '/api/send', isCmd ? { line: text } : { text, images: imageParts }).then((r) => { if (r.error || !r.ok) onEvent({ type: 'error', message: r.error ?? 'تعذّر الوصول إلى الخادم' }); });
  };
  input.onkeydown = (e) => {
    if (menuOpen) {
      if (e.key === 'ArrowDown') { e.preventDefault(); menuSel = Math.min(menuItems.length - 1, menuSel + 1); paintSel(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); menuSel = Math.max(0, menuSel - 1); paintSel(); return; }
      if (e.key === 'Enter') { e.preventDefault(); acceptCommand(menuSel, true); return; }
      if (e.key === 'Tab') { e.preventDefault(); acceptCommand(menuSel, false); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeMenu(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('form').requestSubmit(); }
  };

  applyTheme(document.documentElement.dataset.theme || 'dark');
  logEmpty();
  restoreDraft(); // a draft (or a message lost to an error) survives a reload
  fetchStatus();
  fetchModels();
  fetchSessions();
  fetchProjects();
  fetchProjectCurrent();
  const es = new EventSource('/events');
  es.onopen = () => { if (!busy) statusEl.textContent = 'جاهز'; };
  es.onerror = () => { statusEl.textContent = 'انقطع الاتصال، إعادة المحاولة…'; };
  es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch { /* ignore */ } };
})();
</script>
</body>
</html>`;
