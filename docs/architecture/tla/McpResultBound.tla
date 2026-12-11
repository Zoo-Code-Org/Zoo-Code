---- MODULE McpResultBound ----
(*
 * Models the model-facing bound of MCP tool result text.
 *
 * Source: processToolContent and executeToolAndProcessResult
 * (src/core/tools/UseMcpToolTool.ts), and execute
 * (src/core/tools/accessMcpResourceTool.ts). An MCP call returns text of
 * any size. The code builds the result text and pushes it with
 * pushToolResult.
 * Sink: pushToolResult in presentAssistantMessage feeds
 * Task.pushToolResultToUserContent. The tool_result text then lives in
 * userMessageContent and enters every later API request.
 * Oracle: the MCP transport, JSON parsing, and the webview display paths
 * are not modeled. The model covers only the size rule at this one edge.
 *
 * Failure 1 (issue 648, MCP half): an MCP result larger than the
 * model-facing ceiling reaches API history unchanged. One result can then
 * exceed the provider context window. Condensation fails with a 400 error
 * and the session is stuck.
 * Failure 2: a truncated result reaches history without a marker that
 * reports the true original and retained sizes.
 * Failure 3: the bound clears the error state. A failed MCP call then
 * looks like a successful one.
 * Failure 4: the bound breaks the tool_use_id pairing of the result.
 *
 * Each invariant below is the opposite of one failure:
 * - BoundedInHistory: text at the sink is never above the ceiling.
 * - MarkerReportsSizes: a truncated result carries a marker with the
 *   true original and retained sizes.
 * - ErrorStaysError: the error state at the sink equals the error state
 *   at the source.
 * - PairingPreserved: the tool id at the sink equals the source id.
 *
 * Modes: Fixed applies the ceiling and marks truncation (the fix).
 * Unbounded keeps the source size (the code before the fix). SilentCut
 * truncates without a marker. WrongKept truncates and reports the source
 * size as the retained size. ErrorDrop clears the error state. IdDrop
 * replaces the tool id with 0.
 *
 * Expected before the run: Unbounded breaks BoundedInHistory when the
 * source size exceeds the ceiling. This failure is the reproduction of
 * the defect, because Unbounded models the current code. SilentCut and
 * WrongKept break MarkerReportsSizes only for truncated results.
 * ErrorDrop breaks ErrorStaysError only for error results. IdDrop breaks
 * PairingPreserved. Fixed holds every invariant and is the no-defect
 * control.
 *
 * Not modeled: token counts (the ceiling is one unit-based constant),
 * the head and tail split of the retained text, image content, the webview
 * payload, and multiple results per turn. One push models the edge.
 *
 * Cost: one run takes under 2 seconds. Agent time is not measured.
 * Result: McpResultBound.cfg (Fixed) holds with 40 distinct states.
 * Unbounded fails BoundedInHistory with 33 states. SilentCut and WrongKept
 * fail MarkerReportsSizes with 33 states each. ErrorDrop fails
 * ErrorStaysError with 23 states. IdDrop fails PairingPreserved with 21
 * states. Each sabotage cfg lists TypeOK plus its named invariant, so each
 * failure is attributed to that invariant alone.
 * Replay: the Unbounded counterexample is Add a source of size 4 over the
 * ceiling 3, then Push. The sink holds ret 4 with no marker. That is the
 * current code: executeToolAndProcessResult pushes the full joined text of
 * processToolContent with no size check. Fixed is the no-defect control
 * and holds every invariant.
 * Findings: none yet (first version, no review round).
 *)

EXTENDS Naturals, FiniteSets

CONSTANTS MaxSize, Ceiling, MaxId, BoundMode

VARIABLES size, isErr, rid, entered, ret, mk, sinkErr, sinkId
vars == <<size, isErr, rid, entered, ret, mk, sinkErr, sinkId>>

\* The marker state before a result reaches the sink.
NoMarker == [present |-> FALSE, orig |-> 0, kept |-> 0]

\* The retained size per mode. Fixed bounds a result above the ceiling.
\* Unbounded keeps the source size. This is the code before the fix.
RetainedOf(mode, sz) ==
    IF mode = "Unbounded" THEN sz
    ELSE IF sz > Ceiling THEN Ceiling
    ELSE sz

\* The marker per mode. Fixed marks a truncated result with both sizes.
\* SilentCut truncates without a marker. WrongKept truncates and reports
\* the source size as the retained size. Every mode reports the true
\* original size, so a cfg fails one named invariant only.
MarkerOf(mode, sz, r) ==
    IF mode = "SilentCut" THEN [present |-> FALSE, orig |-> sz, kept |-> r]
    ELSE IF mode = "WrongKept" THEN [present |-> TRUE, orig |-> sz, kept |-> sz]
    ELSE [present |-> r < sz, orig |-> sz, kept |-> r]

\* The error state at the sink. ErrorDrop clears it.
SinkErrOf(mode, err) == IF mode = "ErrorDrop" THEN FALSE ELSE err

\* The tool id at the sink. IdDrop replaces it with 0.
SinkIdOf(mode, id) == IF mode = "IdDrop" THEN 0 ELSE id

Init ==
    /\ size \in 1..MaxSize
    /\ isErr \in BOOLEAN
    /\ rid \in 1..MaxId
    /\ entered = FALSE
    /\ ret = 0
    /\ mk = NoMarker
    /\ sinkErr = FALSE
    /\ sinkId = 0

\* The push of one MCP result to model-facing history. The bound mode
\* decides the retained size, the marker, the error state, and the id.
Push ==
    /\ ~entered
    /\ entered' = TRUE
    /\ ret' = RetainedOf(BoundMode, size)
    /\ mk' = MarkerOf(BoundMode, size, ret')
    /\ sinkErr' = SinkErrOf(BoundMode, isErr)
    /\ sinkId' = SinkIdOf(BoundMode, rid)
    /\ UNCHANGED <<size, isErr, rid>>

Next == Push

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ size \in 1..MaxSize
    /\ isErr \in BOOLEAN
    /\ rid \in 1..MaxId
    /\ entered \in BOOLEAN
    /\ ret \in Nat
    /\ sinkErr \in BOOLEAN
    /\ sinkId \in 0..MaxId
    /\ mk \in [present: BOOLEAN, orig: Nat, kept: Nat]

\* A truncated result has less text at the sink than at the source.
Truncated == entered /\ ret < size

\* Failure 1: an oversized result reaches history unchanged.
BoundedInHistory == ~entered \/ ret <= Ceiling

\* Failure 2: a truncated result lacks a marker with the true sizes.
MarkerReportsSizes ==
    ~entered \/ ~Truncated \/ (mk.present /\ mk.orig = size /\ mk.kept = ret)

\* Failure 3: the bound clears the error state.
ErrorStaysError == ~entered \/ sinkErr = isErr

\* Failure 4: the bound breaks the tool pairing.
PairingPreserved == ~entered \/ sinkId = rid

====
