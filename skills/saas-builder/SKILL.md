---
name: saas-builder
description: Build a SaaS / Django web app with a weak model — scaffold first, then small verified units in parallel, never open-ended design. Use for any "build a SaaS / web app / Django project" request.
triggers: saas, django, web app, build a website, build an app, تطبيق ويب, مشروع ويب, موقع إلكتروني, منصة, باك اند, backend, اشتراك, subscription
---

# SaaS Builder — building a SaaS with a weak model

A weak model fails at a big open project for three reasons: it designs from
scratch with no structure, its steps are too big so it loses track, and
errors pile up until everything breaks. This skill fixes all three with
three layers that already exist in this repo — **use them, do not rebuild
them, and never design project structure by hand.**

## Layer 1 — Scaffold first, always

**NEVER start a SaaS by writing `settings.py` or a project layout yourself.**
First call, no exceptions:

```
saas_scaffold { name: "<project>", app: "core" }
```

It copies a ready, working Django template (project + app + login/logout
auth + public home + protected dashboard + SQLite + 4 smoke tests), renames
the placeholders, generates a fresh SECRET_KEY, and proves the result with
`python manage.py check` + the smoke tests. **Do not build any unit until
the scaffold reports check-passed AND tests-passed.** If Python or Django is
missing it says so plainly — install them (`pip install -r requirements.txt`)
and re-run the checks; do not pretend the scaffold works.

## Layer 2 — One small unit at a time, with contracts

A **unit** is one feature slice: one model + its views + its template + its
test. Examples: "notes CRUD", "subscription flag on the user",
"dashboard list page". A unit is small enough to fit in ONE model reply.

1. **Decompose first:** `batch_decompose { description: "<the SaaS in the user's words>" }`.
   It returns units with contracts: `task, allowed_paths, success_criteria,
   budget, dependsOn, verifyCommand`. Units the validator rejects are listed
   with a reason — do them directly instead, still one at a time.
2. **Run independent units in parallel:** `batch_run { goal, units }` (max 3
   workers — `settings.parallel.maxParallel`). Dependent units wait for their
   `dependsOn`. Never put two workers on the same files.
3. **After EVERY unit, verify before the next one:**
   `verify_deliverables` + `python manage.py check` + `python manage.py test`.
   After any model change, generate the migration with the app label —
   `python manage.py makemigrations <app>` — because bare `makemigrations`
   silently reports "No changes detected" for an app that has no migrations
   package yet (Django treats it as unmigrated and creates its tables
   directly). A unit is done ONLY when its tests pass. A "done" with failing
   tests is a lie — report the failure instead.
4. **Before any merge, the independent reviewer runs** (rule-based, on by
   default — `settings.parallel.reviewer.enabled`): an out-of-scope file or a
   leaked secret blocks the merge. Do not bypass it.

## Layer 3 — When a unit fails

1. **Retry once with compact context** (recovery is on by default —
   `settings.parallel.recovery.enabled`): the same unit, smaller scope.
2. **Second failure → escalate:** `settings.parallel.escalation` is OFF by
   default and needs a stronger model configured
   (`strongerModel`, `attemptsBeforeEscalation: 2`, `maxEscalations: 1`). If a
   stronger model IS configured, one attempt with it under the token cap. If
   it is NOT configured, do not guess — **stop and report** the exact error,
   what was tried, and which unit is blocked.
3. **A second model can review the plan first** (`settings.parallel.advisor`,
   off by default): send the batch plan to a reviewer model; a blocking
   objection stops the batch early, before any code is written.

## Stop rules — report instead of guessing

Stop the run and tell the user plainly when you hit any of these:

- **Real payment processing** (Stripe checkout, webhooks, subscriptions that
  charge money). A boolean `is_subscribed` flag on a model is a unit; a live
  payment flow is NOT — it needs the user's keys, a real provider account,
  and supervision. Say so.
- **Complex third-party integration** (OAuth provider, email/SMS delivery,
  file storage) without the user's credentials and explicit go-ahead.
- **Two failures on the same unit** with no stronger model configured.
- **A check or test that fails and you cannot name the cause.** Never
  "fix" it by deleting the test, weakening the assertion, or editing the
  scaffold's auth/settings to make the error go away.

## Guardrails

- Work only inside the workspace (and inside the scaffolded project directory); a skill the user did not explicitly request must not modify files outside the workspace. Never touch the
  template in `templates/saas-django/` — it is the source of every scaffold.
- Secrets never go in code: `SECRET_KEY` comes from the environment in
  production; API keys live in the user's settings, never in a file you
  commit.
- Never write a throwaway script for a job a composite tool already does
  (`docx_build_analysis_chapter` is the pattern — one tool, two calls, no
  scripts). If no composite tool exists for the step, write the smallest
  script that does ONLY that step, then delete it.
- Never claim a SaaS "works" until `manage.py check` passes, the tests pass,
  and you have loaded the home page and one logged-in page. "It should work"
  is not a result.
- Run the server only when the user asks to see it (`python manage.py
  runserver`); the scaffold + tests are the proof, the running server is the
  demo.

## Honest limits (say these out loud, do not hide them)

- A weak model CAN build: auth, CRUD, list/detail pages, forms, flags like
  subscriptions, dashboards, tests — one unit at a time, verified.
- A weak model CANNOT alone: design a real payment system, build a complex
  integration unsupervised, or hold a whole SaaS architecture in its head.
  That is what the scaffold + decomposition + parallel units + verification
  are for — they shrink the job until it fits the model, and they catch the
  errors while they are still small.
