---- MODULE TraceabilityManifest ----
\* Models the validator in scripts/check-traceability-manifest.mjs and
\*   scripts/check-traceability-manifest-lib.mjs.
\* Source: a manifest file (docs/architecture/traceability-manifest.json) that a change edits.
\* Sink: the validator verdict. A bad verdict lets drift into CI and into the docs.
\* Failure 1: the validator reports a clean manifest that misses a register row, names a
\*   missing file, or lists a duplicate owner. Drift then ships as green.
\* Failure 2: the validator rejects a clean manifest. A false red blocks every later lane.
\*
\* Invariants (each is the opposite of one failure sentence):
\*   Complete: every register row has a manifest entry. Membership reads the register.
\*   SoundRefs: every manifest path exists and every symbol is found in its file.
\*   UniqueOwner: no gap id has two rows, and no two checker ids share one script.
\*   DepthGate: a turn is recorded only if the gap is closed and has a checker.
\*   NoStaleBound: a documented bound equals the checker constant for that checker.
\*   NoGhost: a manifest gap id exists in the register. A ghost entry also implies MISSING.
\*   ReportMatches: the report equals what the validator derives from the manifest.
\*
\* Expected: .MissingEntry violates Complete. WrongBound violates NoStaleBound.
\*   OffByOne violates ReportMatches. The other sabotages violate their named
\*   invariants. The Clean cfg holds all seven.
\* Result: TraceabilityManifest.cfg passes (1 state). Each sabotage cfg fails its named
\*   invariant in 2 states. Gate time is 14 seconds on this machine.
\* Review ratchet: 0 covered, 0 added, 1 gap. The repository-wide symbol scan is a
\*   gap: the validator scans each named file only. It does not scan the whole tree.
\* Not modeled: filesystem read errors, JSON parse errors, JSON schema versioning,
\*   and the webview.
\* Configs: TraceabilityManifest.cfg (Clean) must pass. Must fail: .MissingEntry,
\*   .MissingPath, .MissingSymbol, .DuplicateOwner, .DuplicateChecker, .WrongBound,
\*   .OffByOne, .StaleBound, .GhostEntry, .DepthOnly.
\* Cost: 1 clean state, 2 states per sabotage, 14 seconds gate time.

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Mode, NumEntries, NumPaths

VARIABLES gaps, owners, checkers, scripts, rows, paths, symbols, bounds, docBounds, report

vars == <<gaps, owners, checkers, scripts, rows, paths, symbols, bounds, docBounds, report>>

\* The register holds NumEntries gap ids. Entry i owns gap i and cites checker i.
\* Path i exists. Symbol i is found in its file. Bound i is 12. The doc bound i is 12.
\* The report counts NumEntries entries. NumPaths is the number of distinct paths.
Init ==
    /\ gaps = 1..NumEntries
    /\ owners = [i \in gaps |-> i]
    /\ checkers = [i \in gaps |-> i]
    /\ scripts = [i \in gaps |-> i]
    /\ rows = [i \in gaps |-> 1]
    /\ paths = 1..NumPaths
    /\ symbols = [i \in 1..NumPaths |-> i]
    /\ bounds = [i \in gaps |-> 12]
    /\ docBounds = [d \in gaps |-> 12]
    /\ report = NumEntries

\* A clean edit changes nothing. The clean model holds every invariant.
Hold == UNCHANGED vars

\* Sabotage: entry NumEntries has no owner. The register row exists but the manifest omits it.
MissingOwner ==
    /\ owners' = [owners EXCEPT ![NumEntries] = 99]
    /\ UNCHANGED <<gaps, rows, checkers, scripts, paths, symbols, bounds, docBounds, report>>

\* Sabotage: entry 1 names a gap outside the register (id NumEntries + 1 never joins gaps).
GhostOwner ==
    /\ owners' = [owners EXCEPT ![1] = NumEntries + 1]
    /\ UNCHANGED <<gaps, rows, checkers, scripts, paths, symbols, bounds, docBounds, report>>

\* Sabotage: entry NumEntries has no path to cite. A file was deleted or never created.
DeletePath ==
    /\ paths' = paths \ {NumPaths}
    /\ UNCHANGED <<gaps, rows, owners, checkers, scripts, symbols, bounds, docBounds, report>>

\* Sabotage: a symbol in path 1 is renamed in production. The manifest text stays.
DeleteSymbol ==
    /\ symbols' = [i \in 1..NumPaths |-> IF i = 1 THEN 0 ELSE symbols[i]]
    /\ UNCHANGED <<gaps, rows, owners, checkers, scripts, paths, bounds, docBounds, report>>

\* Sabotage: entry 2 claims gap 1 as well as gap 2. One gap has two owners.
DuplicateOwner ==
    /\ rows' = [rows EXCEPT ![1] = 2]
    /\ UNCHANGED <<gaps, owners, checkers, scripts, paths, symbols, bounds, docBounds, report>>

\* Sabotage: two entries cite one checker. The checker map is not a bijection.
DuplicateChecker ==
    /\ scripts' = [scripts EXCEPT ![2] = scripts[1]]
    /\ UNCHANGED <<gaps, rows, owners, checkers, paths, symbols, bounds, docBounds, report>>

\* Sabotage: the checker bound is raised to 13; the doc bound stays 12.
RaiseBound ==
    /\ bounds' = [bounds EXCEPT ![1] = 13]
    /\ UNCHANGED <<gaps, rows, owners, checkers, scripts, paths, symbols, docBounds, report>>

\* Sabotage: the doc bound is raised to 13; the checker bound stays 12.
RaiseDocBound ==
    /\ docBounds' = [docBounds EXCEPT ![1] = 13]
    /\ UNCHANGED <<gaps, rows, owners, checkers, scripts, paths, symbols, bounds, report>>

\* Sabotage: the summary counts one entry too few. The count drifts from the manifest.
Undercount ==
    /\ report' = NumEntries - 1
    /\ UNCHANGED <<gaps, rows, owners, checkers, scripts, paths, symbols, bounds, docBounds>>

\* Sabotage: a turn is recorded with no closed gap and no checker.
DepthOnly ==
    /\ owners' = [owners EXCEPT ![1] = 0]
    /\ checkers' = [checkers EXCEPT ![1] = 0]
    /\ UNCHANGED <<gaps, rows, scripts, paths, symbols, bounds, docBounds, report>>


Next ==
    \/ (Mode = "Clean" /\ Hold)
    \/ (Mode = "MissingEntry" /\ MissingOwner)
    \/ (Mode = "MissingPath" /\ DeletePath)
    \/ (Mode = "MissingSymbol" /\ DeleteSymbol)
    \/ (Mode = "DuplicateOwner" /\ DuplicateOwner)
    \/ (Mode = "DuplicateChecker" /\ DuplicateChecker)
    \/ (Mode = "WrongBound" /\ RaiseBound)
    \/ (Mode = "StaleBound" /\ RaiseDocBound)
    \/ (Mode = "OffByOne" /\ Undercount)
    \/ (Mode = "GhostEntry" /\ GhostOwner)
    \/ (Mode = "DepthOnly" /\ DepthOnly)

Spec == Init /\ [][Next]_vars

Covers(gap) == gap \in gaps /\ owners[gap] \in gaps /\ checkers[gap] \in gaps

TypeOK ==
    /\ gaps \subseteq 1..NumEntries
    /\ (DOMAIN owners) = gaps
    /\ (DOMAIN checkers) = gaps
    /\ (DOMAIN scripts) = gaps
    /\ (DOMAIN rows) = gaps
    /\ (DOMAIN bounds) = gaps
    /\ (DOMAIN docBounds) = gaps
    /\ paths \subseteq 1..NumPaths
    /\ (DOMAIN symbols) = 1..NumPaths
    /\ report \in 0..NumEntries

Complete == \A g \in gaps : Covers(g)

SoundRefs == /\ (\A i \in 1..NumPaths : i \in paths)
             /\ (\A i \in 1..NumPaths : symbols[i] \in paths)

UniqueOwner == /\ (\A g \in gaps : rows[g] = 1)
               /\ (\A g \in gaps :
                       \A h \in gaps :
                         (g # h /\ checkers[g] # 0 /\ checkers[h] # 0)
                           => scripts[checkers[g]] # scripts[checkers[h]])

DepthGate == \A g \in gaps :
               owners[g] = 0 => checkers[g] # 0

NoStaleBound == \A g \in gaps : docBounds[g] = bounds[g]

NoGhost == \A g \in gaps : owners[g] \in gaps /\ checkers[g] \in gaps

ReportMatches == report = Cardinality({g \in gaps : owners[g] # 0})

====
