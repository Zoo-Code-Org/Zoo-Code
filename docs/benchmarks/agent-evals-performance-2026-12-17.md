# Local performance calibration

Date: 2026-12-17. Raw samples are in
[the JSON record](./agent-evals-performance-2026-12-17.json).

The pilot used identical copied build outputs. Their compiled extension digest
is in the record. The source checkout contained uncommitted implementation work.
These records are local calibration evidence. They are not approved baselines.
All provider responses came from a local mock.

The runner used Linux x64 and an Intel i7-12700K with 20 logical cores.
The pilot recorded the configured VS Code target, 1.100.0, instead of the actual
override runtime. That runtime identity was not captured. These historical rows
cannot establish runtime compatibility. The corrected harness records the actual
VS Code, Electron, and Node versions. Each session used fresh storage. The driver alternated side order. The
first part overlapped repository tests on the development machine. This activity
limits the timing conclusions.

## Same-build variability

Three repetitions per workload and side produced twelve complete samples.
The table shows candidate-minus-baseline differences during conversation loading.
SE is the sample standard error of the paired mean difference.

| Workload        | Update latency delta ms |   SE ms | Host user CPU delta ms |  SE ms |
| --------------- | ----------------------: | ------: | ---------------------: | -----: |
| Repeated output |                 -82.395 | 108.422 |                -10.501 |  7.233 |
| Unique output   |                 -39.424 |  58.945 |                -14.929 | 24.516 |

These differences show substantial variability in this environment. Do not use
this pilot to claim a small improvement or select a narrow regression threshold.

## Periodic sampler calibration

Two repetitions per workload and side produced eight complete samples. The
baseline disabled periodic sampling. Both sides retained boundary counters and
the same UI handshake. The candidate enabled 50 ms host RSS and renderer heap
sampling.

| Workload        | Update latency difference ms |  SE ms | Host user CPU difference ms |  SE ms |
| --------------- | ---------------------------: | -----: | --------------------------: | -----: |
| Repeated output |                      -31.457 | 66.677 |                    -105.627 | 75.940 |
| Unique output   |                       32.824 | 10.196 |                      39.173 | 22.397 |

The small sample does not isolate a stable sampler cost. Negative differences
remain valid observations. They do not establish a negative instrumentation cost.
This comparison does not measure the full cost of test hooks or React profiling.
Peak memory comparisons are unavailable when periodic sampling is disabled.

## Initial policy

Keep results advisory. Start CI comparisons with five repetitions per workload
and side. Increase that count when uncertainty exceeds the change under study.
Repeat the same-build calibration on a quiet runner before selecting thresholds.
No automatic performance gate is enabled.

The pilot also verified the complete-generation reader, paired JSON and Markdown
reports, context condensation, task switching, streaming, and storage cleanup.
Correctness and real provider cache behavior require the coding evaluation lane.

## Review validation

After PR #3066 review, both workloads passed all five stages with a visible
condensation result. The corrected collector recorded VS Code 1.101.2, Electron
35.5.1, and Node 22.15.1. A later smoke run checked that the seed and measurement
runtimes match. These smoke runs are separate from the pilot samples.
