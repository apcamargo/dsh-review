# dsh-review

`dsh-review` adds `/review` and `/end-review` commands to DeepSeek Harness.

You can review uncommitted changes, a branch diff, one commit, a GitHub pull request checked out through `gh`, or a snapshot of specific paths. Each finding has a priority from P0 to P3 and a confidence label.

Deep review runs several reviewers in parallel, then has independent verifiers challenge their findings. `--aggressive` also includes unresolved findings, labeled as suspicions.

## Install

```bash
dsh plugin --profile web add https://github.com/apcamargo/dsh-review.git
```

To enable the plugin manually, add this to `$DSH_HOME/profiles/web/cordis.patch.yml`:

```yaml
- id: review
  name: "@apcamargo/dsh-review"
```

Restart the harness after installing. This release supports DSH 0.3.0-rc.2 and later 0.3.x releases. DSH 0.2.x is not supported. If your installation provides its own Node runtime, use Node 24.22.3 or newer in the 24.x line, or Node 26.13.1 or newer.

## Commands

Diff modes need a git repository. You can combine flags with any mode, as in `/review pr 123 --deep --aggressive`.

| Command | Description |
| --- | --- |
| `/review` or `/review uncommitted` | Reviews staged, unstaged and untracked changes in the working tree. |
| `/review branch [<name>]` | Reviews changes against a named branch, or the repository's default. |
| `/review commit <sha> [<title>]` | Reviews one commit. Text after the SHA becomes the review title. |
| `/review pr <number\|url>` | Checks the PR out through `gh` and reviews it against its base branch. You need `gh` installed and signed in. The command refuses to run with uncommitted changes to tracked files. |
| `/review path <paths...>` | Reviews a snapshot of the paths, not a diff. Skips hidden files except `.agents`, plus `node_modules`, `dist`, `build`, `coverage`, `vendor`. |
| `/review <focus text>` | Treats any other text as the focus. The reviewer decides what to inspect. |
| `/review instructions <text>` | Adds instructions to every review in this session. Use `clear` to remove them, or quote it to store the literal word. |
| `/review status` | Shows whether a review is active, its target, and the stored instructions. |

Composer file attachments become snapshot targets. You can combine them with `/review path`, but not with diff modes or focus text. Image attachments are not supported.

| Flag | Description |
| --- | --- |
| `--aggressive` | Reports unresolved candidates as suspicions, with confidence labels and references to the diff. |
| `--deep` | Runs the deep review described below. |
| `--timeout <seconds>` | With `--deep`, sets both worker time limits for this run. |
| `--concurrency <workers>` | Limits workers or ordinary subagents for this run, without changing other sessions. The harness's active-subagent limit still applies. |
| `--retries <n>` | With `--deep`, sets retries per failed reviewer or verifier. `0` disables retries, but workers still run once. |

### `/end-review [summarize|fix|done]`

- `summarize` (the default) queues a handoff covering the scope, verdict, findings and ordered fixes.
- `fix` queues a follow-up turn to fix findings in priority order.
- `done` ends the review and returns the session to ordinary coding work.
- `status` shows the review state without finishing it.

The reviewer responds in chat, and you can send messages while it works.

## Report format

The report opens with a verdict, followed by findings sorted from P0 to P3, simplification opportunities, and side effects or breaking changes. Each finding shows its confidence, location, problem, impact and suggested fix.

Simplifications and side effects are advisory. They don't change the verdict, and `/end-review fix` ignores them.

Deep reports add verification results and a `Review details` appendix for unverified, dismissed or dropped candidates. Both report types warn you about incomplete verification and working-tree problems.

## Deep review (`--deep`)

By default, deep review can use up to 15 reviewers and 40 verifier runs. Expect much higher costs and a longer wait than with a regular review.

1. **Scan.** Reviewers check correctness, failure paths, security, contracts, consistency, propagation and simplification. Performance review is opt-in. Large diffs are split into file shards.
2. **Consolidate.** The plugin groups duplicate findings by root cause.
3. **Verify.** Independent lanes test each finding's reproducibility, validity, consistency, provenance, impact and suggested fix.

Only confirmed findings reach `Findings` by default. `Review details` keeps contested and unverified candidates, along with findings rejected because they predate the change or describe intentional behavior. With `--aggressive`, unresolved candidates appear as labeled suspicions.

Workers see the project's `REVIEW_GUIDELINES.md` and your stored instructions. If you send a message during a deep review, workers started afterward see that too.

### Deep review config

Configure deep review in the profile patch or your `cordis.yml`:

```yaml
- insert:
    - id: review
      name: "@apcamargo/dsh-review"
      config:
        deep:
          concurrency: 6
          callBudgetMs: 900000
```

| Field | Default | Meaning |
| --- | --- | --- |
| `deep.reviewerProvider` | `spawn` | Subagent provider for reviewers and verifiers. |
| `deep.reviewerAgentOptions` / `verifierAgentOptions` | none | Model and route per role. Using different models for reviewers and verifiers makes verification more independent. |
| `deep.lenses` | all seven | Reviewer lenses to run. |
| `deep.reviewerTools` | `bash, read, grep, glob` | Tools workers may use. |
| `deep.maxReviewers` | `15` | Reviewer runs per scan. |
| `deep.shardThresholdLines` | `1500` | Changed lines above which file-local lenses split the diff into shards. |
| `deep.concurrency` | `4` | Maximum concurrent workers across both phases. The harness cap still applies. |
| `deep.reviewerTimeoutMs` / `verifierTimeoutMs` | `1200000` / `600000` | Per-worker time limits. `--timeout` overrides both for one review. |
| `deep.callBudgetMs` | `2400000` | Time budget for one scan or verification call. Per-run `--timeout` and `--retries` may raise it to fit the requested attempts. |
| `deep.maxFindingsPerReviewer` / `maxVerifications` / `maxVerifierRuns` | `15` / `30` / `40` | Cost caps for one review. |
| `deep.minReviewerSuccess` | `0.5` | Minimum share of reviewers that must finish successfully. |
| `deep.reviewerRetries` / `verifierRetries` | `1` | Retries per failed worker. `--retries` overrides both for one review. |
| `deep.retryBackoffMs` / `retryBackoffCapMs` | `500` / `8000` | Base and maximum delay between retries. Set both to `0` to retry immediately. |
| `deep.twoStageVerify` | off | Runs advisory verification only for defect findings that the initial checks haven't settled. |
| `deep.lanes.<id>.{enabled, chunkSize, agentOptions}` | none | Per-lane settings. You can't disable the reproducer, skeptic or simplifier lanes. |
| `deep.maxSteeringEntries` / `maxSteeringChars` | `8` / `1500` | Maximum number of user messages and characters forwarded to workers. |

For a cheaper review, lower `deep.maxReviewers`, raise `deep.shardThresholdLines`, or use a faster reviewer model. The trade-off is less depth and possibly a worse verdict. Raising concurrency can save time, provided your provider doesn't throttle the extra requests.

## Web UI

The Web UI color-codes finding priorities and shows each review's progress in a card. You can stop a review from the session-header job list. This also stops all workers in a deep review. Use `/end-review done` to clear a stopped review.

Reloading the page won't lose the progress card for an active review. `/review status` also reports live progress, and the final report arrives as an assistant message.
