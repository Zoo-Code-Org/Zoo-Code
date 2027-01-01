---- MODULE ChangeCardDetail ----
\* Subsystem: change-card detail level - the readers of changeCardDetail and its shared default.
\* Owner PR #1411 (B3a, first writer). Source changeCardDetail is branch-only:

\* feat/change-cards-b3a @ 80808b960bd (packages/types/src/global-settings.ts; NOT on main).
\* Default: DEFAULT_CHANGE_CARD_DETAIL = "summary".

\* Source: the readers of changeCardDetail (provider settings, webview state, card renderer input)
\* and the card emitted per completed step.

\* Sink: the rendered detail level of the card shown per step.
\* F1: a reader applies a level the shared default should have won when the setting is unset.

\* F2: two readers apply different defaults, so one unset setting renders cards at different levels.
\* F3: a card exists for a missing or torn journal entry, so the card names a step no entry produced.

\* Invariants: F1 UnsetReadsAsSharedDefault; F2 NoDefaultDriftBetweenReaders; F3 CardExistsOnlyForCompleteEntries.
\* EXPECTED: base cfg passes clean; UnsetReadAsNonDefault violates only UnsetReadsAsSharedDefault;
\* DefaultDriftBetweenReaders violates NoDefaultDriftBetweenReaders (and by implication UnsetReadsAsSharedDefault);
\* CardForTornStep violates only CardExistsOnlyForCompleteEntries; state counts in the low hundreds; null result beyond F1-F3.
\* Configs: carrier pattern (p1918 style), CONSTANT Setting, Mode default, MC module. ChangeCardDetail.cfg

\* (Mode=Fixed, Setting=unset, must pass) plus .UnsetReadAsNonDefault, .DefaultDriftBetweenReaders, .CardForTornStep.
\* Oracles: the journal entry state and the setting persistence round trip.

\* Not modeled: the explicit-value path and the #1412 UI.
\* Ratchet: 1 covered, 0 added, 1 gap; one review round recorded (PR #2966).

\* Covered: ChangeCardDetailMC.tla holds the sabotage mode constants (PRRT_kwDOSK-bwM7Df8li).
\* Gap: F1 and F2 check reader resolution, not the rendered card level (PRRT_kwDOSK-bwM7Df8lj).

\* Adjacency: CheckpointCadence.tla (PR 2965) setting-value sibling; CheckpointJournal journal oracle; UI #1412 (B3b).
\* Result: the base cfg passed clean (40 distinct states); UnsetReadAsNonDefault violates only UnsetReadsAsSharedDefault;
\* DefaultDriftBetweenReaders violates NoDefaultDriftBetweenReaders (and by implication UnsetReadsAsSharedDefault);
\* CardForTornStep violates only CardExistsOnlyForCompleteEntries.

\* Cost: 4 TLC runs (1 base + 3 variants), each under a minute, one worker.
EXTENDS Integers, FiniteSets

CONSTANTS Setting

Mode == "Fixed"

Readers == {"Provider", "Webview", "Card"}
Levels  == {"summary", "full"}

VARIABLES readerSaw, cardLevel, entry, card
vars == <<readerSaw, cardLevel, entry, card>>

\* The shared default every reader applies when the setting is unset.
DefaultLevel == "summary"

\* The default reader r applies when the setting is unset. Fixed is the shared level everywhere.
\* UnsetReadAsNonDefault returns "full" for every reader, so it violates only UnsetReadsAsSharedDefault.
\* DefaultDriftBetweenReaders gives Card a private default, so it violates NoDefaultDriftBetweenReaders
\* and (by implication, since UnsetReadsAsSharedDefault implies NoDefaultDriftBetweenReaders) UnsetReadsAsSharedDefault.

ReaderDefault(r) ==
  IF Mode = "UnsetReadAsNonDefault" THEN "full"
  ELSE IF Mode = "DefaultDriftBetweenReaders" THEN (IF r = "Card" THEN "full" ELSE DefaultLevel)
  ELSE DefaultLevel

\* The level reader r resolves the setting to. Unset takes the reader default.
readerLevel(r) ==
  IF Setting = "unset" THEN ReaderDefault(r) ELSE Setting

Init ==
  /\ readerSaw = [r \in Readers |-> "unread"]
  /\ cardLevel = "none"
  /\ entry = "none"
  /\ card = "none"

\* A reader resolves the setting once and records the level it will apply.
Read(r) ==
  /\ readerSaw[r] = "unread"
  /\ readerSaw' = [readerSaw EXCEPT ![r] = readerLevel(r)]
  /\ UNCHANGED <<cardLevel, entry, card>>

\* The journal oracle: a step's journal entry appears complete, torn, or missing.
JournalEntry ==
  /\ entry = "none"
  /\ entry' \in {"complete", "torn", "missing"}
  /\ UNCHANGED <<readerSaw, cardLevel, card>>

\* The card renders at the level the Card reader resolved. Fixed renders only over a complete
\* entry; CardForTornStep renders over a torn or missing entry too.

RenderCard ==
  /\ card = "none"
  /\ \/ (entry = "complete")
     \/ (Mode = "CardForTornStep" /\ entry \in {"torn", "missing"})
  /\ cardLevel' = readerLevel("Card")
  /\ card' = "shown"
  /\ UNCHANGED <<readerSaw, entry>>

Next ==
  (\E r \in Readers : Read(r)) \/ JournalEntry \/ RenderCard

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ readerSaw \in [Readers -> {"unread"} \cup Levels]
  /\ cardLevel \in {"none"} \cup Levels
  /\ entry \in {"none", "complete", "torn", "missing"}
  /\ card \in {"none", "shown"}

\* F1: every reader that read the setting while it was unset resolved the shared default.
UnsetReadsAsSharedDefault == \A r \in Readers : readerSaw[r] \in {"unread", DefaultLevel}

\* F2: no two readers that both read the unset setting disagree on the level.
NoDefaultDriftBetweenReaders ==
  \A r1, r2 \in Readers :
    readerSaw[r1] = "unread" \/ readerSaw[r2] = "unread" \/ readerSaw[r1] = readerSaw[r2]

\* F3: a card exists only for a complete journal entry.
CardExistsOnlyForCompleteEntries == card = "none" \/ entry = "complete"

====
