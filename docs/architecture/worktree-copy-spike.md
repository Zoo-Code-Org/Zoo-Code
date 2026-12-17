# Worktree copy engine spike

PR #2988 compares the native copy baseline with the proposed Node copy engine. It does not select a production engine. Review the Windows and Ubuntu reports before choosing option B (`fs.cp`), option A (native tools with guards), or neither.

Run this command from the repository root with the pinned Node and pnpm versions:

```sh
pnpm --dir packages/core exec vitest run --config vitest.integration.config.ts src/worktree/__tests__/copy-engine-spike.integration.spec.ts
```

The test writes Markdown and JSON reports to `packages/core/test-results/worktree-copy-spike/`. Code QA runs this command directly on both runners, outside the Turbo cache, and uploads the reports as `worktree-copy-spike-<runner>` artifacts. The JSON includes output manifests, content hashes, errors, capability limits, module resolution, and source independence. A copy error can leave a partial tree. An unsupported case is not a pass.

The native baseline uses the arguments from `copyDirectoryWithProgress` at `18e05e1337c7aa9e08604f5694e465c5d8b61fa7`. The Node candidate uses the options at `54bbb6619d9ae37d78752ab8beb5837982db9d0e`. Neither command changes the production engine. The fixtures use real files, directory junctions on Windows, file links where the runner permits them, and a real offline pnpm workspace install. The public service has a separate check for failure reporting.

Small-file and large-file timings have one warm-up and three measured copies on fresh targets. They exclude the service's 500 ms progress polling. The native baseline has no new destination guards, so its timing does not measure the cost of option A. Do not use these results as an absolute CI performance gate or as a full worktree latency comparison.

Node documents explicit controls for link resolution, overwrite behavior, and filters in [`fs.cp`](https://nodejs.org/docs/latest-v22.x/api/fs.html#fspromisescpsrc-dest-options). Microsoft documents different junction, symbolic-link, and retry defaults for [`robocopy`](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/robocopy). This is why the report records observed behavior on each platform instead of assuming that the tools are equivalent. The native baseline has a 10 second test timeout; a timeout is recorded as an error, not a completed copy.

A local Linux run is early evidence only. The Node candidate rejected the measured destination links; the native baseline wrote through a destination file link and a linked destination root. Both preserved the measured pnpm workspace's module resolution and source independence. Copies of absolute source links remained tied to their external targets. The small-file fixture showed a material Node overhead. These observations do not establish Windows compatibility or justify a production choice.
