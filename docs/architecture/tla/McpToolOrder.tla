---- MODULE McpToolOrder ----
\* Source: Task.attachedMcpToolNames and McpHub.getServers order. Sink: buildNativeToolsArrayWithRestrictions.
\* Failure 1: a server reconnect reorders the MCP definitions for the same attached set.
\* Failure 2: an append moves definitions that the previous build already sent.
\* Invariant: AppendKeepsPrefix. Within a generation, the previous build is a prefix of the next build.
\*   Each build is an order of the attached set. So for the same set, the two builds are equal.
\* Oracle: McpHub returns the catalog in any order. Reconnect picks a new order.
\* Review: PR 2323 Linked Issues check, #580 stable order. 0 covered, 1 added, 0 gap.
\* Gap in the first version: McpToolSelectionLifecycle.tla said that build-tools filters in a fixed order.
\*   McpHub.restartConnection appends the connection again, so the catalog order can change.
\* Expect: Catalog, the code before this fix, and Name, a sort by tool name, fail. Fixed, the attach order, holds.
\*   Condense starts a new generation, so the order can change there.
\* Not modeled: reload. The saved order restores the set, and a new process has no warm prompt cache.
\* First result: Fixed held in 390 states. Catalog failed StableOrder. Name failed AppendKeepsPrefix.
\* Trace (Catalog): attach 1 and 2, build, a reconnect reorders the catalog, build sends <<2, 1>>.
\* Replay: on the unfixed code, all 12 attach-order cases in build-tools-dynamic-load.integration.spec.ts fail.
\* Findings: the review defect reproduces. The "then by tool name" rule of #580 cannot apply, because names are unique.
\* Simplified: StableOrder follows from AppendKeepsPrefix, so it is removed. The last build is one sequence.
\*   Its set and a built flag were derived values. The empty sequence stands for no build.
\* Result: Fixed holds in 294 states (was 390). Catalog and Name fail. The shortest Catalog trace is now an
\*   append before a tool that is earlier in the catalog. The reconnect trace above is a longer counterexample.
\* Cost: each TLC config takes under 1 second. Agent time was not measured.
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS Variant, Tools

VARIABLES catalog, attached, sent

vars == <<catalog, attached, sent>>

Range(s) == {s[i] : i \in DOMAIN s}

Orders == {p \in [1..Cardinality(Tools) -> Tools] : Range(p) = Tools}

Order ==
    CASE Variant = "Catalog" -> SelectSeq(catalog, LAMBDA t : t \in Range(attached))
      [] Variant = "Name" -> SortSeq(attached, <)
      [] OTHER -> attached

Init ==
    /\ catalog \in Orders
    /\ attached = <<>>
    /\ sent = <<>>

Attach ==
    /\ \E t \in Tools \ Range(attached) : attached' = Append(attached, t)
    /\ UNCHANGED <<catalog, sent>>

Reconnect ==
    /\ catalog' \in Orders
    /\ UNCHANGED <<attached, sent>>

Condense ==
    /\ attached' = <<>>
    /\ sent' = <<>>
    /\ UNCHANGED catalog

Build ==
    /\ sent' = Order
    /\ UNCHANGED <<catalog, attached>>

Next == Attach \/ Reconnect \/ Condense \/ Build

Spec == Init /\ [][Next]_vars

AppendKeepsPrefix == [][Build => SubSeq(sent', 1, Len(sent)) = sent]_vars
====
