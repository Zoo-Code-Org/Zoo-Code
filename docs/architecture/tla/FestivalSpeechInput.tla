---- MODULE FestivalSpeechInput ----
(* PR #3045: playTts sends text to say.speak and Festival's string reader.
   Expect Linux quotes and backslashes to stay data. Preserve other OS input. *)
(* The expectation preceded review. Review found long and other-OS test gaps.
   Added input cases and tests. Runtime code has no new reported defect. *)
(* Symbolic reader contract, not a parser or proof of native Festival behavior.
   Long input and control characters have byte-level tests, not model tokens. *)
(* Ratchet: zero covered, two added (platform and escape guards), one gap
   (native Festival execution). Eight public tests pass. *)
(* Cost: about 20 minutes. Five TLC configs run by hand. *)
(* Result: 12 states pass and four fault configs fail. Generated tests use 258 texts
   per platform and fail for each of two code faults. *)
EXTENDS Sequences
CONSTANTS EscapeQuotes, EscapeSlashes, LinuxOnly
VARIABLE input
Texts == {<<"plain">>, <<"quote">>, <<"slash">>, <<"slash", "quote">>}
Init == input \in [os : {"linux", "darwin", "win32"}, text : Texts]
Next == UNCHANGED input
Escape(c) == IF c = "quote" /\ EscapeQuotes THEN "escapedQuote"
             ELSE IF c = "slash" /\ EscapeSlashes THEN "escapedSlash" ELSE c
Output == IF input.os = "linux" \/ ~LinuxOnly
          THEN [i \in DOMAIN input.text |-> Escape(input.text[i])]
          ELSE input.text
Read(c) == CASE c = "escapedQuote" -> "quote"
            [] c = "escapedSlash" -> "slash"
            [] c = "quote" -> "stringEnded"
            [] c = "slash" -> "escapeStarted"
            [] OTHER -> c
ReadOutput == [i \in DOMAIN Output |-> Read(Output[i])]
LinuxTextIsData == input.os = "linux" => ReadOutput = input.text
OtherTextUnchanged == input.os # "linux" => Output = input.text
====
