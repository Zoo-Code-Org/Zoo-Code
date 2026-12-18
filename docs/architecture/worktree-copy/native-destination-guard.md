# Native copy destination guard

PR #2988 keeps one native copy implementation and one private destination guard. Before each selected item is copied, `WorktreeIncludeService` checks the worktree root and walks that item's existing destination tree with `lstat`. Missing destinations are accepted. Links, junctions, multiply linked files, special files, and inspection errors refuse that item. Other selected items can still copy. Worktree creation keeps its existing failure handling.

Resolve the target root once per call and recheck it before each item. Do not scan unrelated tracked files. A stack avoids recursive JavaScript calls. No engine interface, manifest, or generic walker is needed. The size helpers follow copied content with `stat`; the guard inspects links with `lstat`. [Node documents this distinction](https://nodejs.org/docs/latest-v22.x/api/fs.html#fslstatpath-options-callback). Keep these policies separate. This follows [YAGNI guidance](https://martinfowler.com/bliki/Yagni.html): add abstractions when current callers need them.

The native `cp` and `robocopy` arguments remain unchanged. [Robocopy documents its link and junction options](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/robocopy). The rejected Node candidate is not used in production.

## Limits

The caller has just created the worktree. The check assumes that no other local writer changes destinations during validation or copy. It does not close the race between inspection and use. The maintainer accepted this limit. Source-link behavior is unchanged.

Existing destination names containing a Unicode replacement character are refused because decoding can hide a different native entry. This also refuses a literal replacement character. Dependency resolution and package-manager setup are separate work in [#3107](https://github.com/Zoo-Code-Org/Zoo-Code/issues/3107).

## Validation

Real filesystem tests cover ordinary fresh and existing destinations, safe sibling items, links, hard links, root aliases, inspection errors, and invalid-byte names. The decision model derives its verdict from eight input classes. Its base passes eight states; all three omitted-check faults fail. The model checks policy, not filesystem execution or race containment. Real regression tests check that refusal happens before copy.

The completed engine comparison, report machinery, benchmark job, and their models are removed. The existing Ubuntu and Windows test matrix still runs the security regressions. The experiment does not need a permanent CI job or a separate reporting architecture.

## Completed guard-cost measurement

Measured at `d870e90bbedf6d8eb08bc7920653e1300b9f22a5` with Node 22.23.4: 1,000 package-shaped directories, each with 100 files of 1,024 bytes. The test verifies 100,000 copied files and 102,400,000 bytes. Each guard median uses three direct samples. Native command time excludes the extension's progress polling. These are synthetic traversal measurements, not dependency-resolution results.

| Runner  | Fresh guard median | Populated guard median | Native command |
| ------- | -----------------: | ---------------------: | -------------: |
| Ubuntu  |           0.123 ms |                3.331 s |        3.837 s |
| Windows |           0.131 ms |                4.529 s |      102.588 s |

[Runner logs and raw reports](https://github.com/Zoo-Code-Org/Zoo-Code/actions/runs/50229588928) record both successful measurements. A populated destination requires a full scan. The normal new-worktree case has no existing copied dependency tree. There is no performance threshold or claim about a real dependency graph.

To repeat the completed measurement, use Node 22.23.4 and a disposable checkout of the measured commit:

```sh
git worktree add --detach ../zoo-copy-measure d870e90bbedf6d8eb08bc7920653e1300b9f22a5
cd ../zoo-copy-measure
corepack pnpm install --frozen-lockfile
corepack pnpm --dir packages/core test:native-guard-cost
```

Reports are written under `packages/core/test-results/native-guard-cost/` in that checkout. The earlier engine comparison remains at `87fad12364219e81506668e56f3df80f13413f43`; it did not include the destination guard. The guard's traversal policy is unchanged by the simplification.
