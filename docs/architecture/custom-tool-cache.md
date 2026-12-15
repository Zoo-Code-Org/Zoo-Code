# Custom tool cache

`CustomToolRegistry` compiles TypeScript tools into a private cache. JavaScript tools load from their source files.

On POSIX systems, the default root is `<os.tmpdir()>/dynamic-tools-cache-<uid>`.
On Windows, the default root is `<os.homedir()>/dynamic-tools-cache-user`.
Windows rejects an explicit `cacheDir` because this implementation cannot verify its ACLs.

The root, entry directories, and bundles must pass the ownership, mode, type, and link checks before reuse.
The registry also checks ancestors. A root-owned ancestor is allowed. Writable ancestors require the sticky bit.
Unsafe roots fail closed. The registry does not change their permissions or delete their contents.

The source path and source mtime determine each entry path. The key starts with `v2:`.
This version excludes older entries that can contain a bundle without complete environment files.
Older entries stay on disk until `clearCache()` removes them from a validated root.

The registry uses one disk lookup path. It does not keep a second map of bundle paths.
Node already caches imported ES modules by URL. Deleting a disk entry causes the next load to rebuild it.
The rebuild does not clear Node's module cache or rerun an already imported module.
`clearCache()` followed by a reload does not force code to run again at the same URL.
A source mtime change produces a new bundle URL. Restarting the process also clears Node's module cache.

A build writes the bundle under a unique temporary name. Each environment file uses a temporary name too.
The registry copies each environment file, sets mode `0600`, validates it, and renames it.
During a build, an unreadable `.env` or `.env.*` file now fails the tool load.
The old code logged a warning and continued. This is an intentional behavior change.
A directory without environment files can still load.
The registry publishes `bundle.mjs` only after all required copies succeed.
The bundle rename is the commit marker. Failed attempts remove their temporary files.
A stopped process can leave temporary files. The next attempt uses new temporary names.
These rules cover process interruption. They do not guarantee durability after power loss.
The review concern G3 about Windows rename failures remains unverified. No Windows reproduction was supplied.
This change adds no Windows-specific rename retry or replacement fallback. Rename errors fail the load.

Each directory load records a fingerprint and its failed rows.
The fingerprint holds the ctime of the directory and of each tool and `.env*` file in it.
A stale-load call with an unchanged fingerprint returns the recorded result and does not start the compiler.
A ctime changes on an edit and on `chmod`, so fixing an unreadable `.env` file starts a reload.
A change outside the tools directory does not start a reload.
Examples are a fixed helper in a subdirectory, an installed dependency, or a repaired cache root.
For these, the user runs Refresh, which always loads the directory again.
A recognized syntax diagnostic in the entry source is recorded against that file's mtime.
An unchanged source returns the same failure without another compiler call, also through Refresh.
The registry checks cache paths before it uses a recorded source failure.
The compiler classification uses uncolored CLI diagnostics. An unrecognized diagnostic is not recorded.
`clearCache()` clears the fingerprints and recorded source failures. It continues after an entry fails to delete.
A concurrent clear can still fail an active build. Publication checks the directory again and fails closed.
A later load can retry after the root is safe. The registry does not repair unsafe permissions automatically.
Refresh always posts a load report to the settings view. Both paths record the last error they posted.
The task path posts only when its error text differs from that record, including a change to no error.

The older `<os.tmpdir()>/dynamic-tools-cache` root is not used or removed automatically.
It can contain old environment file copies. After all older extension versions stop, the user can remove that root.
The registry does not follow an unverified legacy path to delete those files.

The design follows these references:

- [Node ESM caching](https://nodejs.org/download/release/v23.11.1/docs/api/esm.html): Node caches modules by URL.
- [Node filesystem API](https://nodejs.org/api/fs.html): `copyFile` does not guarantee an atomic copy.
- [SQLite atomic commit](https://sqlite.org/atomiccommit.html): a final commit point separates preparation from committed state.

The SQLite reference guides the commit-marker design. This cache does not implement SQLite's durability or locking protocol.
`CustomToolCache.tla` checks publication. `CustomToolCacheRecovery.tla` checks disk recovery, cleanup, and source-error memoization.
Runtime tests check the cache path rules. The message-handler and build-tools tests check load-error reporting.
These models check abstractions. The filesystem tests check their correspondence with the runtime.

The recovery model changes the bundle, environment, and freshness state before it evaluates a later request.
It has no separate state that records the expected review result.
Source-error requests run in the same spec but share no variable with disk recovery.
The publication model keeps pending files separate from writer phases so a failed cleanup can violate its invariant.

This model structure follows [Specifying Systems](https://lamport.azurewebsites.net/tla/book-02-02-27.pdf), sections 3.1 and 3.4.
Those sections explain state abstraction and definitions. The separate models describe different contracts.
[The Module Structure of TLA+](https://lamport.azurewebsites.net/tla/newmodule.html) explains how modules group specifications.
