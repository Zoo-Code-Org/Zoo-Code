# Zoo Code Roadmap

Our roadmap is a platform roadmap. It defines contribution buckets. It also defines the platform work that helps contributors submit changes and get feedback fast.

Feature ideas stay welcome. A feature idea fits into a bucket. It does not become a roadmap line.

## Contribution buckets

Find your bucket. Claim an issue in it. Follow the feedback path for that bucket.

| Bucket | Scope | Code entry points | Feedback path |
|---|---|---|---|
| Task engine and orchestration | Task lifecycle, delegation, persistence, checkpoints | `src/core/task/`, `src/core/task-persistence/`, `src/core/message-manager/`, `src/core/message-queue/`, `src/core/checkpoints/`, `packages/ipc/` | Unit tests. Persistence and interruption tests. |
| Context pipeline | Condensation, context tracking, prompts, token cost | `src/core/condense/`, `src/core/context-management/`, `src/core/context-tracking/`, `src/core/prompts/` | Token and cost evals on a standard task set. |
| Code intelligence | Indexing, search, semantic retrieval, memory | `src/services/code-index/`, `src/services/search/`, `src/services/tree-sitter/`, `src/services/ripgrep/`, `src/services/glob/` | Retrieval fixtures with known answers. |
| Providers and models | Provider APIs, model configuration, tool calling, error recovery | `src/api/`, `src/services/language-models/`, `packages/cloud/` | Provider conformance tests. |
| Tools, MCP, and integrations | Built in tools, MCP, terminal, workspace, web access | `src/core/tools/`, `src/services/tools/`, `src/services/mcp/`, `src/integrations/` | Tool contract tests. |
| Editor and UI experience | Webview UI, modes system, settings | `webview-ui/src/`, `src/core/webview/`, `src/integrations/editor/` | E2E tests in `apps/vscode-e2e/`. Screenshots for UI changes. |
| Safety and guardrails | Auto approval, protected files, destructive command guard, diff safety | `src/core/auto-approval/`, `src/core/protect/`, `src/services/destructive-command-guard/`, `src/core/diff/` | Mutation tests with Stryker. Small focused changes. |

Cross cutting lanes:

- Docs and i18n: Zoo-Code-Docs, `locales/`, `src/i18n/`. A behavior changing PR pairs with a docs PR.
- CLI and standalone: `apps/cli/`. Open to contributors today. A first class CLI target needs a core team decision.

## Platform workstream

This workstream improves the feedback loop for every bucket.

### Phase 1: route and set expectations

- Add bucket labels to issues and pull requests.
- Require one line in each PR. The line names the bucket it targets.
- Map buckets to CODEOWNERS. GitHub then requests the right reviewer on day zero.
- Document one focused test command per bucket in CONTRIBUTING.md.
- Maintain this roadmap as the visible project direction.

### Phase 2: environments and scoped CI

- Ship a devcontainer or compose setup. New contributors start in minutes, not days.
- Tag tests by bucket. Run only the affected bucket tests on PRs.
- Check the docs pairing rule with a bot comment.
- Run issue triage automation for faster first responses.

### Phase 3: measurable feedback and ownership

- Add one eval per bucket where quality is measurable. Post results on PRs. Feedback becomes a number.
- Name an owner or a small team per bucket.
- Publish a response time expectation per bucket.
- Put open product decisions to community votes. Record outcomes in this roadmap.

## Rules for changes

- Every PR states its bucket and its goal.
- Automated review starts when CI passes.
- A bucket reviewer responds within the stated window.
- The `community-approved` label marks community approval for maintainer review.

## Source

This roadmap came out of the maintainer and community discussion in the Zoo Code Discord. See the proposal and audit in #2807.
