# Historical worktree copy measurement

The engine comparison is preserved at commit `87fad12364219e81506668e56f3df80f13413f43`. Its reports compare the unguarded native tools with a test-only Node candidate. Those measurements do not include the production destination guard.

The maintainer chose native tools with destination validation. PR #2988 now implements that fix. Guard measurements on Ubuntu and Windows are complete. The completed experiment is retired; the normal platform test matrix checks the security fix. See [the current design and measurement](worktree-copy/native-destination-guard.md). Dependency setup is separate work in [#3107](https://github.com/Zoo-Code-Org/Zoo-Code/issues/3107).
