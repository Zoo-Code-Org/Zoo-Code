---- MODULE TitleBarCommandTarget ----
\* Purpose: which instance a title-bar command targets when a tab and the sidebar coexist.
\* Source: the four *InTab command ids (packages/types/src/vscode.ts) and the commandPalette

\*   when-clauses (src/package.json) are branch-only (vps2/f0-button-targeting @ 8f5737858a, PR #1528).
\* Sink: the setPanel slot assignment in registerCommands (no-wipe, branch-only; main wipes the

\*   other slot), ClineProvider.getInstanceForView (branch-only; main resolves through the
\*   surface-blind getVisibleInstance), and the focusInput post target.

\*  F1 A surface-blind dispatch sends a title-bar command to the instance not clicked.
\*  F2 setPanel wipes the other surface slot, leaving a stale reference for a later command.

\*  F3 The palette offers a variant for a different surface than the user is on.
\* Invariants: DispatchHitsClickOrigin (F1), NoWipe (F2), PaletteMatchesSurface (F3).

\* EXPECTED: base cfg passes; SurfaceBlind violates DispatchHitsClickOrigin; Wipe violates
\*   NoWipe. Null result: no failure beyond F1-F3.

\* Configs: TitleBarCommandTarget.cfg must pass; .SurfaceBlind and .Wipe each fail exactly
\*   their assigned invariant; PaletteMatchesSurface holds structurally, sabotage named.

\* Ratchet: 0 covered, 0 added, 0 gap; the PR's 12 unresolved threads map: covered 4, gap 8.
\* Result: base PASS (6601 states, 600 distinct); SurfaceBlind FAIL DispatchHitsClickOrigin (20/11);

\*   Wipe FAIL NoWipe (15/8). Cost: 3 runs, each under 2 seconds on TLC 2.19, 1 worker.
\* Adjacency: RunStateKernel.tla (instance family), EvalWorkflow.tla (pipeline precedent);

\*   batch-1 siblings ChatDiffDefault.tla, LabelReviewState.tla, ThinkingEffortPrecedence.tla (PR 2969).

EXTENDS Integers

Mode == "Fixed"

Instances == {"p1", "p2"}
Surfaces == {"sidebar", "tab"}
PaletteSurfaces == Surfaces \union {"editor"}
Slots == Instances \union {"none"}
Targets == Instances \union {"none"}
Owners == Instances \union {"none"}
Offer == {"InTab", "sidebar"}
States == {"none", "dispatched", "staleNoop"}

VARIABLES active, sSlot, tSlot, surface, paletteOffer, wipedSlot,
          lastState, originOwner, lastTarget
vars == <<active, sSlot, tSlot, surface, paletteOffer, wipedSlot,
         lastState, originOwner, lastTarget>>

Init ==
  /\ active = {}
  /\ sSlot = "none"
  /\ tSlot = "none"
  /\ surface = "editor"
  /\ paletteOffer = "sidebar"
  /\ wipedSlot = "none"
  /\ lastState = "none"
  /\ originOwner = "none"
  /\ lastTarget = "none"

Create(i) ==
  /\ i \in Instances
  /\ active' = active \union {i}
  /\ UNCHANGED <<sSlot, tSlot, surface, paletteOffer, wipedSlot, lastState, originOwner, lastTarget>>

Dispose(i) ==
  /\ i \in Instances
  /\ active' = active \ {i}
  /\ UNCHANGED <<sSlot, tSlot, surface, paletteOffer, wipedSlot, lastState, originOwner, lastTarget>>

\* No-wipe setPanel: each branch assigns only its own slot (branch-only; main wipes the
\* other slot). Wipe mode reproduces the main shape and records the slot the sibling cleared.

SetPanel(s, i) ==
  /\ s \in Surfaces
  /\ i \in active
  /\ (s = "sidebar" =>
      /\ sSlot' = i
      /\ (Mode = "Wipe" => /\ tSlot' = "none" /\ wipedSlot' = "tab")
      /\ (Mode # "Wipe" => /\ tSlot' = tSlot /\ wipedSlot' = wipedSlot))
  /\ (s = "tab" =>
      /\ tSlot' = i
      /\ (Mode = "Wipe" => /\ sSlot' = "none" /\ wipedSlot' = "sidebar")
      /\ (Mode # "Wipe" => /\ sSlot' = sSlot /\ wipedSlot' = wipedSlot))
  /\ UNCHANGED <<active, surface, paletteOffer, lastState, originOwner, lastTarget>>

\* The user focuses a surface; the palette when-clauses read it.
Focus(s) ==
  /\ s \in PaletteSurfaces
  /\ surface' = s
  /\ paletteOffer' = IF s = "tab" THEN "InTab" ELSE "sidebar"
  /\ UNCHANGED <<active, sSlot, tSlot, wipedSlot, lastState, originOwner, lastTarget>>

\* A title-bar command click on surface s. Fixed and Wipe: the click-origin lookup, a stale
\* owner is a safe no-op. SurfaceBlind: the surface-blind visible-instance heuristic.

Command(s) ==
  /\ s \in Surfaces
  /\ originOwner' = IF s = "tab" THEN tSlot ELSE sSlot
  /\ (Mode = "SurfaceBlind" =>
      /\ lastTarget' \in active \union {"none"}
      /\ lastState' = IF lastTarget' = "none" THEN "none" ELSE "dispatched")
  /\ (Mode # "SurfaceBlind" =>
      /\ lastTarget' = IF originOwner' \in active THEN originOwner' ELSE "none"
      /\ lastState' = IF originOwner' \in active THEN "dispatched" ELSE "staleNoop")
  /\ UNCHANGED <<active, sSlot, tSlot, surface, paletteOffer, wipedSlot>>

Next ==
  (\E i \in Instances : Create(i))
  \/ (\E i \in Instances : Dispose(i))
  \/ (\E s \in Surfaces : \E i \in active : SetPanel(s, i))
  \/ (\E s \in PaletteSurfaces : Focus(s))
  \/ (\E s \in Surfaces : Command(s))

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ active \subseteq Instances
  /\ sSlot \in Slots
  /\ tSlot \in Slots
  /\ surface \in PaletteSurfaces
  /\ paletteOffer \in Offer
  /\ wipedSlot \in {"none", "sidebar", "tab"}
  /\ lastState \in States
  /\ originOwner \in Owners
  /\ lastTarget \in Targets

\* F1: the dispatch reached the instance the click origin names, or it is a safe no-op
\* because the named owner is no longer live.

DispatchHitsClickOrigin ==
  lastState = "none" \/
  ((lastState = "dispatched" => lastTarget = originOwner) /\
   (lastState = "staleNoop" => lastTarget = "none"))

\* F2: no sibling setPanel ever cleared a tracked slot.
NoWipe == wipedSlot = "none"

\* F3: the palette offers the variant for the surface the user is on.
PaletteMatchesSurface == paletteOffer = IF surface = "tab" THEN "InTab" ELSE "sidebar"
====
