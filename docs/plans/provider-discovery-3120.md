# Skeleton: work item 2 of 3 - Isolate draft model discovery requests and results

> Placeholder file. The implementation for #3120 replaces or removes this file.

Parent tracker: #3118 (isolated draft model discovery; follows PR #3016).

## Stack position

PR 2 of 3 in the draft-discovery stack (#3118). Order per the tracker: the Poe pairing fix first, then request ownership, then the Poe settings editor.

- Stacked on: `feat/3119-poe-paired-settings`
- Next in stack: `feat/3121-poe-editor-isolated-discovery`

## Scope (from #3120)

- Add internal support for identifying a draft discovery request and storing its result in the owning draft.
- This issue owns request and result handling only; settings editor integration follows separately.

## Acceptance criteria (from #3120)

- [ ] Requests and results carry the same identifier and draft scope.
- [ ] A stale result cannot replace a newer result or update the saved catalog.
- [ ] Focused tests cover out-of-order completion, separate draft scopes, and invalidation.

## Implementation entry points

Pending. The implementing agent starts from the acceptance criteria in #3120 and keeps tests in this issue per the tracker. Review any slice that exceeds 500 changed runtime lines before expanding it.
