# hello-world — the example plugin

The smallest possible plugin: one skill (`SKILL.md`), one tool (`tools.js`,
registered as `plugin_hello_world__greet`) and one command (`/hello`).

Install it with `/plugins install hello-world` or the `plugin_install` tool.
It asks for **no permissions** — it cannot read secrets or anything outside
the workspace, and it needs neither.
