# Zoo Code Roadmap

This guide describes the contribution buckets and the platform work that helps contributors get feedback. The [Zoo Code Roadmap project](https://github.com/orgs/Zoo-Code-Org/projects/2) shows accepted features and initiatives. Each item has a contribution bucket and a status.

## Where to start

- Report a reproducible bug with the bug report form.
- Share an early idea or ask for feedback in [Discussions](https://github.com/Zoo-Code-Org/Zoo-Code/discussions).
- Use a feature request issue for a specific change that contributors can scope and track. When maintainers accept the work, add the issue to the Roadmap project and record the next step.
- If an issue still needs open-ended feedback, move the conversation to Discussions. If another issue already tracks the same change, close the duplicate and link to the main issue.

## How to read this roadmap

- The lanes are deliberately broad. They describe intent, not code boundaries.
- Interpretation is expected. If an idea straddles two lanes, pick the closest one. Reviewers help with placement.
- Lane boundaries stay open to change. Propose a split or a merge in a discussion. The community and maintainers decide together.

## Contribution buckets

Find your bucket. State your goal. Follow the feedback path for that bucket.

| Bucket | Covers | Contributions that fit | Feedback path |
|---|---|---|---|
| Task engine and orchestration | How the agent plans, runs, and recovers multi step work. Task lifecycles, delegation, persistence, checkpoints. | New task behaviors. Resumption and interruption handling. Orchestration primitives. | Unit tests. Focused integration tests. |
| Context and memory | What the model sees and remembers. Context assembly, condensation, token cost, long term memory. | Context strategies. Memory designs. Cost reductions. | Token and cost measurements on a shared task set. |
| Code intelligence | How the agent understands a codebase. Indexing, search, retrieval, codebase maps. | Retrieval quality work. New search strategies. Indexing improvements. | Retrieval fixtures with known answers. |
| Providers and models | How the agent talks to models. Provider APIs, configuration, tool calling, error recovery. | New provider support. Conformance fixes. Configuration features. | Provider conformance checks. |
| Tools and integrations | What the agent can do. Built in tools, MCP, terminal, workspace and web access. | New tools. MCP improvements. Integration hardening. | Tool contract checks. |
| Editor and UI experience | How people use the agent. Editor surfaces, modes, settings, chat experience. | UI improvements. New interactions. Settings work. | End to end checks. Screenshots for visible changes. |
| Safety and guardrails | How the agent stays safe. Approvals, protected paths, destructive command guards, diff safety. | Guardrail improvements. Approval flows. Safety tests. | Mutation testing. Small focused changes. |

Cross cutting lanes:

- Docs and internationalization. A behavior change pairs with a docs change.
- CLI and standalone use. Open to contributors today. A first class CLI target needs a core team decision.

## Platform workstream

This workstream improves the feedback loop for every bucket.

### Phase 1: route and set expectations

- Give each bucket a label. Issues and pull requests carry it.
- Ask each pull request to name its bucket.
- Route review by bucket ownership, so the right reviewer joins on day zero.
- Document one focused test command per bucket.

### Phase 2: faster starts and scoped checks

- Ship ready to use development environments. New contributors start in minutes, not days.
- Tag checks by bucket. Run only the checks a pull request can affect.
- Check the docs pairing rule automatically.
- Run issue triage automation for faster first responses.
- Review a batch of existing feature requests. Record the outcome of each request in the roadmap tracking issue.

### Phase 3: measurable feedback and ownership

- Add one evaluation per bucket where quality is measurable. Post results on pull requests. Feedback becomes a number.
- Name an owner or a small team per bucket.
- Publish a response time expectation per bucket.
- Put open product decisions to community votes. Record outcomes in this roadmap.

## Rules for changes

- Every pull request states its bucket and its goal.
- Automated review starts when checks pass.
- A bucket reviewer responds within the stated window.

This roadmap is a living document. Community discussion shapes it. Maintainers keep it current.
