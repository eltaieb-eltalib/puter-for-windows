# WordCraft inside puter-agent (private)

This directory is a copy of the private repo `eltaieb-eltalib/instinct-word-craft` (working tree only, no git history,
no CI files, logs, reports or test corpus). The source commit is recorded in `EMBEDDED-FROM.txt`.

- puter-agent only CALLS it: `documents/renderer.js` runs `wordcraft-cli convert <in.docx> <out.pdf>`.
- Nothing here is loaded by Node. Without a binary puter-agent falls back to LibreOffice.
- This repo must stay PRIVATE while this directory exists. Do not make it public.
- Windows fonts (Simplified Arabic, Times New Roman) are not in this repo; WordCraft uses the ones installed on the machine.
- Muse's fork (`muse-word-craft`) is a different project and is never touched or copied here.
- To refresh the copy: `node scripts/sync-wordcraft.js /path/to/instinct-word-craft` (see scripts/).

Binary: `vendor/wordcraft/bin/<platform>-<arch>/wordcraft-cli[.exe]` (built by `.github/workflows/wordcraft-build.yml` or by `node scripts/build-wordcraft.js`).

Built and verified on Linux (Rust 1.100, release, 92 MB, ~0.8 s for a 10-page file). Binaries are not committed (size); GitHub Actions is blocked on this account (billing), so build with `node scripts/build-wordcraft.js` (needs Rust; first build takes ~10 min on 2 cores) or copy a wordcraft-cli binary to `vendor/wordcraft/bin/<platform>-<arch>/`. Windows (win32-x64) build is still to do.
