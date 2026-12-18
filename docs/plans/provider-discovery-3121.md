# Skeleton: work item 3 of 3 - Use isolated model discovery in the Poe settings editor

> Placeholder file. The implementation for #3121 replaces or removes this file.

Parent tracker: #3118 (isolated draft model discovery; follows PR #3016).

## Stack position

PR 3 of 3 in the draft-discovery stack (#3118). Order per the tracker: the Poe pairing fix first, then request ownership, then the Poe settings editor.

- Stacked on: `feat/3120-isolated-draft-discovery`
- Next in stack: none (stack end)

## Scope (from #3121)

- Use isolated draft discovery in the Poe settings editor after the pairing fix and the internal request ownership support are available.
- Keep model selection, validation, and profile transitions in the same issue.

## Acceptance criteria (from #3121)

- [ ] The model picker and validation use the same draft catalog.
- [ ] Save, discard, and profile switches handle outstanding responses without changing the wrong profile.
- [ ] Focused integration tests verify draft editing, saved discovery, and late responses across these transitions.

## Implementation entry points

Pending. The implementing agent starts from the acceptance criteria in #3121 and keeps tests in this issue per the tracker. Review any slice that exceeds 500 changed runtime lines before expanding it.
