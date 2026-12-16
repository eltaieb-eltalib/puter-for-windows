---
name: vm
description: Drive the QEMU virtual machine (Windows 7 / ReactOS) purely from the outside — start/stop/snapshot via QMP, observe the screen, click and type — never with a helper program inside the guest.
triggers: vm, virtual machine, qemu, guest, windows 7, win7, reactos, spss, الجهاز الافتراضي, جهاز افتراضي, محاكي, ويندوز 7, الضيف
---

# VM — drive the virtual machine from the outside only

## The rule that overrides everything else in this skill

**Control is purely external, at QMP/VNC level. NEVER install, run or rely on a
helper program inside the guest.** That means: do NOT use `vm_guest` (ping / run /
read_file through an in-guest agent) and do NOT use `puter-vm guest ...` (rejected by
design). If a task cannot be done from the outside, say so plainly instead of
installing something in the guest. The standalone command is `scripts/puter-vm.js`;
the agent tools are `vm_manage` plus the `screen_*` tools.

Why: the guest is the user's real Windows 7 workstation (Office 2013 + SPSS 25,
snapshot `office-spss-ready`). Anything installed inside it pollutes that disk and
does not survive a snapshot restore anyway.

## Tools that exist

| Tool / command | What it does |
| --- | --- |
| `vm_manage` | `list` / `status` / `start` / `stop` / `snapshot_save` / `snapshot_load`. `start` boots via `boot.sh`, from a snapshot tag when given. `stop` and `snapshot_load` throw away the running state — the user confirms each time. |
| `screen_observe` | Screenshot of the VM screen (QMP `screendump`) + OCR to text with coordinates. |
| `screen_find` / `screen_zoom` | Find text on screen / zoom a region (OCR when the accessibility tree has no text). |
| `screen_act` / `screen_invoke` | Click / type / key presses, sent as QMP input events (absolute pointer, physical keys). |
| `window_manage` / `clipboard` | Window operations / clipboard through the external backend. |
| `scripts/puter-vm.js` | Standalone equivalent (`puter-vm vm start|stop|screenshot|do ...`); the QEMU backend shells out to it. Same external-only rule. |

## Workflow

1. **Snapshot before risky work.** `vm_manage snapshot_save` before anything that
   could break the guest, so `snapshot_load` can undo it. Always boot from the
   `office-spss-ready` snapshot unless the user explicitly says otherwise — a restore
   rolls the disk back, so pull any newer files out of the guest BEFORE restoring.
2. **Start, then wait, then observe.** Boot takes ~60 s (TCG, no KVM on this host).
   After `vm_manage start`, wait, then `screen_observe` — never assume the desktop
   is ready. A boot from `office-spss-ready` returns the guest to English-only (the
   snapshot predates the Arabic install): run the Arabic setup macro (`vm start` runs
   it automatically when `settings.qemu.setupArabic` is true) before typing Arabic.
3. **Arabic typing is external, not a guest program.** `puter-vm` sends the PHYSICAL
   keys whose positions hold the Arabic letters (QEMU `ar` keymap) after switching the
   guest layout to Arabic with Alt+Shift. The layout is tracked in
   `/tmp/puter-vm-<name>-layout.json` and starts as `en`. Prerequisite: the Arabic
   layout must be INSTALLED in the guest (a one-time guest setting, not a program).
   If it is not installed, Alt+Shift does nothing and Arabic comes out as Latin
   letters — say so, do not work around it with a guest helper.
4. **Observe → act → verify, one step at a time.** After every click or keypress,
   re-observe before the next step. The screen inside the VM can be small and slow
   (TCG): wait after each action, then check the diff. "NO VISIBLE CHANGE" means the
   action probably did not work.
5. **Prefer files over clicks.** For Word/SPSS work, prefer the `docx_*` tools on the
   host (see the `docx` skill) and file transfer over driving the GUI. Use the GUI
   only for what has no file-level route (e.g. running SPSS itself, Word's own PDF
   export for exact page numbers).
6. **Stop cleanly.** `vm_manage stop` (QMP `system_powerdown`); never kill QEMU
   mid-write. `stop` and `snapshot_load` discard the running state — confirm first.

## What this skill does NOT cover

- Installing or configuring software inside the guest (that is the user's job, or a
  separate explicit order — and it is done by hand in the guest, not by an agent).
- `vm_guest` / any in-guest agent: forbidden by the rule above, even though the tool
  exists in the registry. If you see a plan that needs it, stop and tell the user.
- Booting anything other than the configured VM (default `win7`, snapshot
  `office-spss-ready`) without the user saying so.
- A skill the user did not explicitly request must not modify files outside the workspace.
