# Skeleton: work item 1 of 3 - Keep Poe discovery settings paired

> Placeholder file. The implementation for #3119 replaces or removes this file.

Parent tracker: #3118 (isolated draft model discovery; follows PR #3016).

## Stack position

PR 1 of 3 in the draft-discovery stack (#3118). Order per the tracker: the Poe pairing fix first, then request ownership, then the Poe settings editor.

- Stacked on: `main` (stack root)
- Next in stack: `feat/3120-isolated-draft-discovery`

## Scope (from #3119)

- Keep the Poe API key and base URL from the same settings source.
- Preserve the existing discovery flow and its URL defaults.

## Acceptance criteria (from #3119)

- [ ] A complete draft pair is used together. Discovery without a draft override uses the saved pair.
- [ ] An incomplete draft cannot mix saved and draft values. Tests cover cleared fields and the default URL.
- [ ] Focused tests verify the pair used for model fetches and cache refresh.

## Implementation entry points

Pending. The implementing agent starts from the acceptance criteria in #3119 and keeps tests in this issue per the tracker. Review any slice that exceeds 500 changed runtime lines before expanding it.
