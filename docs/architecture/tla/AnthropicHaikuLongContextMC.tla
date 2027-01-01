---- MODULE AnthropicHaikuLongContextMC ----
\* Each fault changes one catalog field. The base config uses Fault = "none".
EXTENDS AnthropicHaikuLongContext
CONSTANT Fault

Catalog ==
    [threshold |-> IF Fault = "threshold" THEN 99999 ELSE 100000,
     mult |-> IF Fault = "mult"
              THEN [input |-> 1, output |-> 1, writes |-> 1, reads |-> 1]
              ELSE [input |-> 5, output |-> 5, writes |-> 5, reads |-> 5],
     base |-> IF Fault = "rates"
              THEN [input |-> 100, output |-> 500, writes5m |-> 125, writes1h |-> 100, reads |-> 10]
              ELSE [input |-> 100, output |-> 500, writes5m |-> 125, writes1h |-> 200, reads |-> 10]]

\* Requests cover the billing boundary and both write TTLs. totalInput matches
\* the code: fresh input plus cache writes plus cache reads.
RequestSet ==
    {[totalInput |-> 100000, input |-> 99999, writes |-> 0, writes1h |-> 0, reads |-> 1, output |-> 10],
     [totalInput |-> 100001, input |-> 100000, writes |-> 0, writes1h |-> 0, reads |-> 1, output |-> 10],
     [totalInput |-> 110000, input |-> 60000, writes |-> 40000, writes1h |-> 10000, reads |-> 10000, output |-> 1000],
     [totalInput |-> 50000, input |-> 40000, writes |-> 9000, writes1h |-> 9000, reads |-> 1000, output |-> 100]}
====
