# Worktree copy engine spike

PR #2988 compares the native copy baseline with the proposed Node copy engine. It does not select a production engine. Review the Windows and Ubuntu reports before choosing option B (`fs.cp`), option A (native tools with guards), or neither.

Run this command from the repository root with the pinned Node and pnpm versions:

```sh
pnpm --dir packages/core test:copy-spike
```

The test writes Markdown and JSON reports to `packages/core/test-results/worktree-copy-spike/`. Code QA runs this command directly on both runners, outside the Turbo cache, and uploads the reports as `worktree-copy-spike-<runner>` artifacts. The JSON includes output manifests, content hashes, errors, capability limits, module resolution, and source independence. A copy error can leave a partial tree. An unsupported case is not a pass.

The native baseline uses the arguments from `copyDirectoryWithProgress` at `18e05e1337c7aa9e08604f5694e465c5d8b61fa7`. The production engine remains at the base version in this spike. A test-only snapshot retains the copy methods of the proposal. The Node candidate uses the options at `54bbb6619d9ae37d78752ab8beb5837982db9d0e`. The runtime diff against the base is empty. The fixtures use real files, directory junctions on Windows, file links where the runner permits them, and a real offline pnpm workspace install. The frozen candidate service has separate public-boundary checks for linked roots, directory junctions, nested file links, source link text, and partial-copy reporting. Eight retained methods match the pinned proposal token for token.

Small-file, large-file, and nested-tree timings have one warm-up and three measured copies on fresh targets. Engine order alternates across observations. A benign unfiltered Node control separates filter overhead from other Node copy cost. They exclude the service's 500 ms progress polling. The native baseline has no new destination guards, so its timing does not measure the cost of option A. Option A remains undecided. The spike does not add an unverified native guard merely to estimate its cost. Do not use these results as an absolute CI performance gate or as a full worktree latency comparison.

Node documents explicit controls for link resolution, overwrite behavior, and filters in [`fs.cp`](https://nodejs.org/docs/latest-v22.x/api/fs.html#fspromisescpsrc-dest-options). Microsoft documents different junction, symbolic-link, and retry defaults for [`robocopy`](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/robocopy). This is why the report records observed behavior on each platform instead of assuming that the tools are equivalent. The native baseline has a 10 second test timeout; a timeout is recorded as an error, not a completed copy.

A local Linux run is early evidence only. "Copied" requires the output to contain the source files and directories with matching hashes. Source link semantics and dependency independence remain separate observations. The pnpm probe checks both package resolutions, runs a generated binary, and writes through the copied nested dependency link before checking the source. Unsupported file links, copy errors, timeouts, and partial outputs remain distinct. The synthetic pnpm workspace includes a file dependency and its generated `.pnpm`/`.bin` layout.

A green CI run validates the measurement checks on that runner. It does not choose an engine or establish compatibility for every Windows user. File-link privileges can differ from those on the CI runner. Normal-user Windows validation remains necessary before a production choice. The existing partial-copy warning behavior is measured, not redesigned in this spike.

The corrected Linux observations show the following: The Node candidate rejected the measured destination links; the native baseline wrote through a destination file link and a linked destination root. Both preserved the measured pnpm workspace's module resolution and source independence. Copies of absolute source links remained tied to their external targets. The small-file fixture showed a material Node overhead. These observations do not establish Windows compatibility or justify a production choice.

The node-modules-only worktree case first prepares the tracked package files for a different branch. It then calls the native and frozen candidate public services with only `node_modules` selected. The report separates copy success, dependency resolution, branch selection, and a write through the copied package link. On Linux, both engines copied the directory and preserved source independence, but neither restored a nested workspace dependency link. That existing workflow limit is not repaired by choosing a copy engine. The whole-project copy result must not be used as proof of the node-modules-only workflow.

The outside-tree hash check covers the copy phase. A later write probe deliberately tests whether a copied link still reaches an original file in the disposable fixture. The JSON records the probe path. A `false` independence result is a compatibility finding, even when the file copy completed.
