# Native copy destination guard

PR #2988 keeps the native `cp` and `robocopy` commands. Before each selected item is copied, `WorktreeIncludeService` checks the worktree root and walks that item's existing destination tree with `lstat`. Missing destinations are accepted. Names with a Unicode replacement character are refused because decoding can hide a different native entry. This conservative check also refuses a literal replacement character. Links, junctions, multiply linked files, special files, and inspection errors refuse that item. Other selected items can still copy. Worktree creation keeps its existing failure handling.

The check does not follow links and does not scan unrelated tracked files. A stack avoids recursive JavaScript calls. No manifest, copy abstraction, or replacement engine is needed. Node's [lstat documentation](https://nodejs.org/docs/latest-v22.x/api/fs.html#fslstatpath-options-callback) distinguishes inspecting a link from following its target. [Robocopy documentation](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/robocopy) describes its link and junction options. The native arguments remain unchanged to preserve the measured copy behavior.

The caller has just created the worktree. The check assumes that no other local process changes destinations during validation or copy. It does not close the race between inspection and use. The user accepted this limit for this flow. Source-link semantics remain unchanged.

The earlier engine spike is preserved at commit `87fad12364219e81506668e56f3df80f13413f43`. Its native comparison did not include this guard. The Node candidate is not used in production. Dependency resolution and package-manager setup are separate work in [#3107](https://github.com/Zoo-Code-Org/Zoo-Code/issues/3107).

## Validation

Six real destination-alias regression cases fail on the old implementation. With the guard, all 31 focused tests pass, including fresh and existing ordinary destinations and safe sibling items. The small decision model checks acceptance and refusal, with links and inspection results as oracles. Its base passes eight states; all three omitted-check faults fail. This is a model of the known bug, not an independent security proof.

Run `pnpm --dir packages/core test:native-guard-cost` for the cost measurement. It builds 1,000 package-shaped directories with 100 files of 1,024 bytes each, copies them with the production native arguments, and verifies the copied file and byte totals. Reports use a unique directory under `packages/core/test-results/native-guard-cost/`. Three direct guard samples are measured before and after copy. Native command time excludes the extension's progress polling. The synthetic tree measures traversal cost; it does not validate a real dependency graph.

Initial local Linux result, Node 22.23.4: 100,000 files, 102,400,000 bytes. Fresh-destination guard samples: 0.580, 0.159, 0.207 ms. Populated-destination samples: 4,987.9, 5,110.2, 5,114.5 ms. Native copy: 2,279.8 ms. Populated preflight can cost more than the copy. The normal new-worktree case has no copied dependency tree to scan. CI measures Ubuntu and Windows without a performance threshold. Runner results must be reported before this PR is called ready.

## Simplification

Keep one native copy implementation and one destination guard. The guard has one caller, so it stays private to the service. It uses `lstat` to inspect links; the size helpers use `stat` to follow copied content. Their policies differ, so they do not share a generic walker. This follows [YAGNI guidance](https://martinfowler.com/bliki/Yagni.html): add abstractions when current callers need them.

The rejected Node candidate, comparison harness, report state machine, extra dependency, and their models are removed. They remain available at historical commit `87fad12364219e81506668e56f3df80f13413f43`. Keep the destination model, job isolation model, security regressions, and focused guard-cost benchmark. The target root is normalized once per invocation and checked again before each selected item. The security policy and accepted race limit stay the same.

The destination model derives its verdict from eight input classes; it needs no separate check stage. The job model derives QA cancellation from terminal results. Its nine states stay the same. These models check decision and scheduling policies; real filesystem tests check guard placement and copy behavior.
