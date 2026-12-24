---- MODULE MutationPreflight ----
\* Source: scripts/stryker-diff.mjs runStryker and discoverRelatedTestFiles
\* spawn a child process to launch Stryker and vitest.
\* Sink: runManifest routes every child error into an advisory row and
\* returns, so main exits 0 even when the tool never started.
\* Failure: a launch failure (the tool never started) is recorded as an
\* advisory and the gate exits 0, so an author trusting the exit code
\* believes mutant verdicts exist. On Windows the extension-less
\* node_modules/.bin/stryker shim cannot spawn at all, so every run of
\* an installed Stryker degrades to that silent path.
\* Invariants: LaunchFailureNotSilent says a finished gate that saw a
\* failed launch exits non-zero. InstalledStrykerStarts says an
\* installed Stryker starts on every platform under the fixed launcher.
\* Expected: base (resolved entry launcher, loud routing) passes on both
\* platforms. Swallowed (advisory routing, the shipped defect) violates
\* LaunchFailureNotSilent on a broken install. Shim (direct shim spawn,
\* the shipped launcher) violates InstalledStrykerStarts on its win32
\* states while the posix states pass, which validates the platform
\* sensitivity of the spawn oracle inside the same run.
\* Config modes: base=ResolvedEntry+Loud, Swallowed=ResolvedEntry+Swallow,
\* Shim=ShimDirect+Loud. Platform and installed are chosen in Init and
\* never change, so every cfg checks both platforms and both installs.
\* Reproduction: Shim with platform="win32" and installed=TRUE is the
\* issue trace; the launch fails though Stryker is installed.
\* Findings: expected the routing defect in Swallowed and the launcher
\* defect in Shim; found exactly those, no additional defect. The first
\* invariant version read the pinned Launcher constant and passed the
\* launcher sabotage vacuously; reading only variable state fixed it.
\* The first cfg set pinned Platform="win32" everywhere, so the posix
\* half of SpawnWorks was never evaluated; platform is now a variable.
\* The first draft declared VARIABLES below SpawnWorks, a forward
\* reference TLC rejects at parse time; the declaration moved above it
\* before any run, so the results below are the first measured runs.
\* Ratchet: issue #2715 body 0 (filed from this model), issue comment 1
\* covered: its Linux "::warning ... /tmp/stryker-launch-*" lines are
\* the mutation-ci suite's own exercise of the old advisory fixture
\* (an empty temp repo under that exact prefix), which this PR rewrites
\* to the loud LaunchError path; the routing failure class it observed
\* is the one LaunchFailureNotSilent names.
\* Results: base passes 20 states; Swallowed fails LaunchFailureNotSilent
\* (17 states); Shim fails InstalledStrykerStarts (11 states). Runs take
\* under five seconds.
\* Code checks: node --test scripts/stryker-diff.test.mjs asserts the
\* gate throws on a missing binary, that a started-but-buffer-exceeded
\* run stays advisory, and that a real resolved-launcher run succeeds on
\* a non-executable shim fixture (the Windows failure class).
\* Not modeled: mutant counts, report formats, child exit codes after a
\* start (advisory findings stay advisory), timeouts, git diff selection,
\* discovery outputs, per-package launch order effects. Package order is
\* an oracle: routing does not depend on it.
\* Cost: about twenty-five agent minutes to write and check.
EXTENDS Naturals, FiniteSets

CONSTANTS MaxPackages, Launcher, SwallowLaunch

Packages == 1..MaxPackages

VARIABLES toRun, failed, advisory, gateFailed, exitCode, finished, installed, platform
vars == <<toRun, failed, advisory, gateFailed, exitCode, finished, installed, platform>>

\* Oracle: the measured spawnSync results in issue #2715. The
\* extension-less .bin shim direct spawn runs on posix only. The
\* resolved package entry spawned with node runs on both platforms.
SpawnWorks == platform = "posix" \/ Launcher = "ResolvedEntry"

\* The gate attempts one package launch. A launch failure either ends
\* the gate loudly or, with the shipped swallow routing, becomes an
\* advisory and the gate keeps going.
Attempt(p) ==
    /\ p \in toRun
    /\ toRun' = toRun \ {p}
    /\ IF SpawnWorks /\ installed
          THEN /\ failed' = [failed EXCEPT ![p] = FALSE]
               /\ gateFailed' = gateFailed
               /\ advisory' = advisory
          ELSE /\ failed' = [failed EXCEPT ![p] = TRUE]
               /\ IF SwallowLaunch
                     THEN /\ advisory' = advisory \cup {p}
                          /\ gateFailed' = gateFailed
                     ELSE /\ advisory' = advisory
                          /\ gateFailed' = TRUE
    /\ UNCHANGED <<exitCode, finished, installed, platform>>

\* All packages processed: the exit code settles.
Finish ==
    /\ toRun = {}
    /\ ~finished
    /\ finished' = TRUE
    /\ exitCode' = IF gateFailed THEN 1 ELSE 0
    /\ UNCHANGED <<toRun, failed, advisory, gateFailed, installed, platform>>

Init ==
    /\ toRun = Packages
    /\ failed = [p \in Packages |-> FALSE]
    /\ advisory = {}
    /\ gateFailed = FALSE
    /\ exitCode = 0
    /\ finished = FALSE
    /\ installed \in BOOLEAN
    /\ platform \in {"posix", "win32"}

Next == (\E p \in Packages : Attempt(p)) \/ Finish

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ toRun \subseteq Packages
    /\ failed \in [Packages -> BOOLEAN]
    /\ advisory \subseteq Packages
    /\ gateFailed \in BOOLEAN
    /\ exitCode \in {0, 1}
    /\ finished \in BOOLEAN
    /\ installed \in BOOLEAN
    /\ platform \in {"posix", "win32"}

\* The opposite of the failure: a finished gate that saw any failed
\* launch exits non-zero. A missing run is not an advisory finding.
LaunchFailureNotSilent ==
    finished =>
        (\/ exitCode = 1
         \/ \A p \in Packages : ~failed[p])

\* The opposite of the second failure: an installed Stryker starts on
\* every platform. Reads only variable state, so each cfg's pinned
\* constants cannot satisfy it vacuously. The shipped direct shim spawn
\* on win32 violates it; the resolved entry launcher keeps it.
InstalledStrykerStarts ==
    installed => \A p \in Packages : ~failed[p]

====
