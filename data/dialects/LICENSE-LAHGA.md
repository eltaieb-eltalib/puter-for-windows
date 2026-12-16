# Lahga data: attribution and license

The files in this folder (except this one) are derived from **Lahga: a dictionary of Arabic dialects** (لهجة: معجم اللهجات العربية).

- Source: https://huggingface.co/datasets/lahga/arabic-dialects (site: https://lahga.fyi)
- Snapshot used: 2026-10-02 (`entries.jsonl`, `dialects.jsonl`)
- License: **Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)**, https://creativecommons.org/licenses/by-sa/4.0/
- Lahga builds on Maknuune (NYU Abu Dhabi, CC BY-SA 4.0), Wiktionary via kaikki.org (CC BY-SA), Peace Corps Jordan lessons (public domain) and contributions from speakers.

## Changes made

Reshaped into one compact JSON file per dialect (form, MSA meaning, narrower meaning, usage notes, review flag). Example sentences, definitions and site ids were dropped. Rebuild with `scripts/build-lahga-dialects.py`. No wording was changed.

## ShareAlike

These derived files stay under CC BY-SA 4.0. The rest of this repository keeps its own license. The Sudanese dictionary `data/sudanese-dictionary.json` is the owner's own work and is NOT part of this data and is never merged into it.

## Reliability

More than half of the forms were first drafted by a language model. `needs_review: true` marks forms flagged as unconfirmed; `false` does not mean a native speaker verified it. Treat the data as candidates.
