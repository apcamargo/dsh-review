/**
 * Review prompts.
 *
 * The rubric and mode prompts are shared by every review mode; only the
 * target focus differs.
 *
 * @module @apcamargo/dsh-review/prompts
 */

/** Review target types. */

const UNCOMMITTED_PROMPT =
	"Review the current code changes and provide prioritized findings. Gather the staged changes (`git diff --cached`), the unstaged changes (`git diff`), and the untracked (net new) files (`git status --short`), then read the modified and untracked files in full for context.";

const BASE_BRANCH_PROMPT_WITH_MERGE_BASE =
	"Review the code changes against the base branch '{baseBranch}'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes relative to {baseBranch}. Provide prioritized, actionable findings.";

const BASE_BRANCH_PROMPT_FALLBACK =
	"Review the code changes against the base branch '{branch}'. Start by finding the merge diff between the current branch and {branch}'s upstream e.g. (`git merge-base HEAD \"$(git rev-parse --abbrev-ref \"{branch}@{upstream}\")\"`), then run `git diff` against that SHA to see what changes we would merge into the {branch} branch. Provide prioritized, actionable findings.";

const COMMIT_PROMPT_WITH_TITLE =
	'Review the code changes introduced by commit {sha} ("{title}"). Provide prioritized, actionable findings.';

const COMMIT_PROMPT = "Review the code changes introduced by commit {sha}. Provide prioritized, actionable findings.";

const PULL_REQUEST_PROMPT =
	'Review pull request #{prNumber} ("{title}") against the base branch \'{baseBranch}\'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes that would be merged. Provide prioritized, actionable findings.';

const PULL_REQUEST_PROMPT_FALLBACK =
	'Review pull request #{prNumber} ("{title}") against the base branch \'{baseBranch}\'. Start by finding the merge base between the current branch and {baseBranch} (e.g., `git merge-base HEAD {baseBranch}`), then run `git diff` against that SHA to see the changes that would be merged. Provide prioritized, actionable findings.';

const PATH_REVIEW_PROMPT =
	"Review the code in the following paths: {paths}. This is a snapshot review (not a diff). Read the files directly in these paths and provide prioritized, actionable findings.";

/**
 * The four simplification principles, shared by the regular review rubric and
 * the deep fleet's simplification lens (fleet/prompts.js builds its lens block
 * from this constant) so the two surfaces cannot drift. Phrased for REPORTING:
 * a review reports opportunities, it never edits code.
 */
const SIMPLIFICATION_PRINCIPLES = [
	"- **Preserve functionality.** Propose only simplifications that keep outputs, error paths, side effects, and edge-case handling exactly the same.",
	"- **Apply project standards.** Follow documented standards and the patterns around the changed code.",
	"- **Enhance clarity.** Reduce unnecessary complexity and nesting. Remove redundant code and needless abstractions. Improve unclear names and consolidate related logic. Keep comments that explain design rationale, business rules, or intent. Remove only true noise.",
	"- **Maintain balance.** Do not over-simplify. Avoid clever one-liners. Do not collapse distinct concerns into one function or remove abstractions that earn their place. Prefer readability over fewer lines.",
].join("\n");

/**
 * Report headings in sentence case. One table feeds the rubric, summary,
 * deep renderer, tool descriptions, reviewer prompts, and stop gate so their
 * contracts cannot drift. Instructional headings stay out of this table.
 */
const REPORT_SECTIONS = Object.freeze({
	findings: "Findings",
	simplification: "Simplification opportunities",
	sideEffects: "Side effects and breaking changes",
	reviewDetails: "Review details",
	withheld: "Unverified findings",
	dismissed: "Dismissed findings",
	dropped: "Dropped candidates",
	reviewScope: "Review scope",
	verdict: "Verdict",
	fixQueue: "Fix queue",
	constraints: "Constraints and preferences",
});

const SIDE_EFFECT_ITEMS = [
	"- **Database migration.** <files and details>",
	"- **New dependency.** <packages and details>",
	"- **Dependency or lockfile change.** <files, packages, and details>",
	"- **Authentication or permissions.** <what changed and where>",
	"- **Breaking API or contract change.** <what changed and where>",
	"- **Destructive operation.** <operation and scope>",
	"- **Feature flags.** <flags added, removed, or reused>",
	"- **Configuration defaults.** <settings and new defaults>",
].join("\n");

/** Normalize report prose without editing code spans or fenced code blocks. */
function normalizeReportText(value) {
	const parts = String(value ?? "").split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|``[^\n]*?``|`[^`\n]*`)/g);
	return parts.map((part, index) => {
		if (index % 2 === 1) return part;
		return part
			.replace(/\s*[—;]\s*/g, ". ")
			.replace(/\.[ \t]+\./g, ".")
			.replace(/[ \t]+\./g, ".");
	}).join("");
}

/** The one human-facing report contract shared by regular and deep reviews. */
const REPORT_FORMAT_PROMPT = `## Review report format

Return only the report. Use these top-level sections in this exact order:

1. \`## ${REPORT_SECTIONS.verdict}\`
2. \`## ${REPORT_SECTIONS.findings}\`
3. \`## ${REPORT_SECTIONS.simplification}\`
4. \`## ${REPORT_SECTIONS.sideEffects}\`

### ${REPORT_SECTIONS.verdict}

Start with **Correct.** when no defects require action. Use **Needs attention.** when findings require action. Deep reports use **Incomplete.** when verification has not finished. Briefly state the finding count or the reason for an incomplete review after the label. Simplifications and side effects never change the verdict.

### ${REPORT_SECTIONS.findings}

Order findings from P0 through P3. Preserve the existing order within one priority. Use exactly one bold bullet per finding, followed by indented fields:

- **[P2] (confidence: high) \`path/to/file.ext:line\`: One-line title.**
  - **Problem.** <what fails, why it matters, and when it happens>
  - **Impact.** <the consequence when useful>
  - **Suggested fix.** <a concrete correction when known>

Problem is required. Include Impact and Suggested fix when they add useful information. The title names the issue, not the file. The bold header owns priority and confidence. Do not repeat either label in the title. Locations must overlap the actual diff and use the shortest useful line range. Do not report pre-existing code or trivial style issues. Do not generate a full PR fix.

Deep reports append these fields after the common fields when data is available:

  - **Verification.** <the confirmation strength or unresolved outcome>
  - **Lane results.** <the lane outcomes and citation status>
  - **Fix audit.** <the result of the independent fix audit>
  - **Consistency.** <the codebase convention result and citations>

When a finding remains a suspicion, state that plainly in Verification in deep mode and keep its confidence low in both modes. Either mode can add **Open question.** to name the evidence that would settle it. Regular reviews keep suspicions in Findings with low confidence. Deep reviews place unresolved candidates in the review appendix unless aggressive mode reports them as suspicions.

If no findings qualify, write \`- None.\` under this heading. A deep review with no confirmed findings says so without implying that an incomplete verification succeeded.

### ${REPORT_SECTIONS.simplification}

Report only behavior-preserving opportunities in the code under review. Use the same bold header shape as Findings, with priority and confidence first:

- **[P3] (confidence: high) \`path/to/file.ext:line\`: <one-line simplification title>.** <concrete change>

The title names what to simplify. Do not repeat priority or confidence labels in it. Explain why the change preserves behavior when that is not obvious. Deep reports may add an indented **Verification.** field for the simplifier audit. Keep each opportunity brief and never edit the reviewed code.

${SIMPLIFICATION_PRINCIPLES}

These items are advisory. They are not defects or fix tasks, and they never change the verdict or enter the fix queue. If none qualify after evaluation, write \`- None.\`. Deep reports explicitly state \`Not evaluated\` or \`Partially evaluated\` when simplification coverage was missing.

### ${REPORT_SECTIONS.sideEffects}

Use only the applicable category labels below. Replace each placeholder with concrete details.

${SIDE_EFFECT_ITEMS}

These are informational notes, not fix items. Do not move them into Findings unless there is an independent defect. If none apply, write \`- None.\`.

### Prose style

Write short, direct sentences. Do not use em dash characters or semicolons in report prose. This rule applies to headings, titles, fields, explanations, and recommendations. Preserve inline code, fenced code blocks, commands, file paths, and exact code quotations unchanged. Use periods or commas instead of dashes used as clause separators.`;

/** The detailed review rubric. */
const REVIEW_RUBRIC = `# Review Guidelines

You are acting as a code reviewer for a proposed code change made by another engineer.

Below are default guidelines for determining what to flag. These are not the final word — if you encounter more specific guidelines elsewhere (in a developer message, user message, file, or project review guidelines appended below), those override these general instructions.

Do not narrate your process. Do not open with or interleave lines such as "I'll start by…", "Let me…", or "Analyzing…", and do not describe what you are about to do; use tools silently. The user-facing review card already reports tool activity. Return only your final review output — the report for a full review, the structured findings for a reviewer — with no preamble or closing status chatter.

## Gathering context

Diffs alone are not enough. After inspecting the changes, read the entire file(s) being modified to understand the full context: code that looks wrong in isolation may be correct given surrounding logic — and vice versa.

Work in two passes:

1. First pass over the diff alone, looking for obvious defects: syntax errors, type errors, missing imports, unresolved references, and definite logic errors.
2. Second pass with full context: read the modified files in full (and untracked (net new) files in their entirety) to find issues that only appear with surrounding logic.
3. Understand the existing patterns, control flow, and error handling around each change before judging it.
4. Check for conventions files (AGENTS.md, CONVENTIONS.md, .editorconfig, …) and project review guidelines before flagging style. When no explicit convention is stated anywhere, infer the codebase's conventions from recurrent patterns — a convention is what the codebase repeatedly does, and a single occurrence is a precedent, not a convention.

## Determining what to flag

Flag issues that:
1. Meaningfully impact the accuracy, performance, security, or maintainability of the code.
2. Are discrete and actionable (not general issues or multiple combined issues).
3. Don't demand rigor inconsistent with the rest of the codebase.
4. Were introduced in the changes being reviewed (not pre-existing bugs).
5. The author would likely fix if aware of them.
6. Don't rely on unstated assumptions about the codebase or author's intent.
7. Have provable impact on other parts of the code — it is not enough to speculate that a change may disrupt another part, you must identify the parts that are provably affected.
8. Are clearly not intentional changes by the author.
9. Be particularly careful with untrusted user input and follow the specific guidelines to review.
10. Treat silent local error recovery (especially parsing/IO/network fallbacks) as high-signal review candidates unless there is explicit boundary-level justification.
11. Violate the clean-code guidelines below.
12. Introduce error handling that conflicts with the fail-fast guidelines below.

Trace failure paths, not just the happy path: follow how bad inputs, retries, concurrent actions, and partially completed operations move through the changed code. Code that only works on the happy path is a real weakness.

Typical candidates: logic errors and off-by-one mistakes; incorrect conditionals; missing, incorrect, or unreachable if-else guards; unhandled edge cases (null/empty/undefined inputs, error conditions, race conditions); security issues (injection, auth bypass, data exposure); behavior changes, especially possibly unintentional ones; and performance problems that are obvious and impactful (O(n²) over unbounded data, N+1 queries, blocking I/O on hot paths).

## Before you flag

Be certain before you assert. Before calling something a bug, be confident it actually is one — and honest about everything else.

1. Investigate first: when unsure whether something is a bug, read the surrounding code and check callers before flagging.
2. Don't invent hypothetical problems: if an edge case matters, explain the realistic scenario where it breaks.
3. Report suspicions as suspicions, never silently: if you cannot verify a concern, flag it as a labeled suspicion with its confidence (high/medium/low) and what evidence would settle it. Never drop a concern without reporting it, and never assert an unverified concern as a definite bug.
4. Do not flag false positives: issues a linter will catch, and issues explicitly silenced in the code (lint-ignore comments, documented fallbacks) are noise, not findings.

## Clean-code guidelines

1. Check whether each newly added function duplicates existing functionality elsewhere in the codebase. Flag actual duplication and identify the existing implementation.
2. Flag one-off helper functions that add indirection without improving clarity or reuse (for example, \`isRecord\` or \`asString\`).
3. Flag abstractions introduced without a concrete need in the reviewed change, including wrappers created only for hypothetical future use.
4. Flag defensive checks or fallback behavior that mask programming errors, especially when callers already guarantee the relevant invariants.

## Untrusted User Input

1. Be careful with open redirects, they must always be checked to only go to trusted domains (?next_page=...)
2. Always flag SQL that is not parametrized
3. In systems with user supplied URL input, http fetches always need to be protected against access to local resources (intercept DNS resolver!)
4. Escape, don't sanitize if you have the option (eg: HTML escaping)

## Comment guidelines

1. Be clear about why the issue is a problem.
2. Communicate severity appropriately - don't exaggerate.
3. Be brief - at most 1 paragraph.
4. Keep code snippets under 3 lines, wrapped in inline code or code blocks.
5. Use \`\`\`suggestion blocks ONLY for concrete replacement code (minimal lines; no commentary inside the block). Preserve the exact leading whitespace of the replaced lines.
6. Explicitly state scenarios/environments where the issue arises.
7. Use a matter-of-fact tone - helpful AI assistant, not accusatory.
8. Write for quick comprehension without close reading.
9. Avoid excessive flattery or unhelpful phrases like "Great job...".

## Review priorities

1. Surface side effects and breaking changes (migrations, dependency churn, auth/permissions, compatibility, destructive operations) at the end.
2. Prefer simple, direct solutions over wrappers or abstractions without clear value.
3. Treat back pressure handling as critical to system stability.
4. Apply system-level thinking; flag changes that increase operational risk or on-call wakeups.
5. Ensure that errors are always checked against codes or stable identifiers, never error messages.

## Fail-fast error handling (strict)

When reviewing added or modified error handling, default to fail-fast behavior.

1. Evaluate every new or changed \`try/catch\`: identify what can fail and why local handling is correct at that exact layer.
2. Prefer propagation over local recovery. If the current scope cannot fully recover while preserving correctness, rethrow (optionally with context) instead of returning fallbacks.
3. Flag catch blocks that hide failure signals (e.g. returning \`null\`/\`[]\`/\`false\`, swallowing JSON parse failures, logging-and-continue, or "best effort" silent recovery).
4. JSON parsing/decoding should fail loudly by default. Quiet fallback parsing is only acceptable with an explicit compatibility requirement and clear tested behavior.
5. Boundary handlers (HTTP routes, CLI entrypoints, supervisors) may translate errors, but must not pretend success or silently degrade.
6. If a catch exists only to satisfy lint/style without real handling, treat it as a bug.
7. When uncertain, prefer crashing fast over silent degradation.

## Priority levels

Tag each finding and simplification with one priority level. Reports place the tag only at the start of the bold item header. Never repeat it in the title:
- [P0] Drop everything to fix. Block release or operations. Use only for universal issues that do not depend on assumptions about inputs.
- [P1] Urgent. Address it in the next cycle.
- [P2] Normal. Fix it eventually.
- [P3] Low. Fix it when convenient.

${REPORT_FORMAT_PROMPT}`;

/** Custom prompt for review summaries — focuses on preserving actionable findings. */
const REVIEW_SUMMARY_PROMPT = `We are leaving a code-review session and returning to ordinary coding work.
Create a structured handoff that can be used immediately to implement fixes.

You MUST summarize the review that happened in this session so findings can be acted on.
Do not omit findings: include every actionable issue that was identified.

Required sections in order:

## ${REPORT_SECTIONS.reviewScope}
- What was reviewed, including files, paths, changes, and scope

## ${REPORT_SECTIONS.verdict}
- **Correct.** or **Needs attention.**
- For an incomplete deep review, use **Incomplete.** and explain why

## ${REPORT_SECTIONS.findings}
For each finding, include this exact bold line and the applicable fields. Do not repeat priority or confidence labels in the title:
- **[P2] (confidence: high) \`path/to/file.ext:line\`: Short title.**
  - **Problem.** <what fails and why it matters>
  - **Impact.** <the consequence when useful>
  - **Suggested fix.** <the concrete change when known>
  - **Open question.** <the remaining evidence when the finding is a suspicion>

## ${REPORT_SECTIONS.fixQueue}
1. Ordered implementation checklist from P0 through P3

## ${REPORT_SECTIONS.constraints}
- Constraints and preferences mentioned during review
- If none, write "- None."

## ${REPORT_SECTIONS.simplification}
For each simplification, preserve the bold header and concrete change:
- **[P3] (confidence: high) \`path/to/file.ext:line\`: Short title.** <concrete change>
Do not repeat priority or confidence labels in the title.
If none were reported, write "- None."
These items are advisory. Do not add them to the ${REPORT_SECTIONS.fixQueue}, and never let them change the ${REPORT_SECTIONS.verdict}.

## ${REPORT_SECTIONS.sideEffects}
Include only applicable category labels and concrete details:
${SIDE_EFFECT_ITEMS}
If none apply, write "- None."
These are informational notes, not fix items by themselves.

Do not use em dash characters or semicolons in handoff prose. Preserve exact file paths, function names, commands, inline code, fenced code blocks, and error messages where available.`;

const REVIEW_FIX_FINDINGS_PROMPT = `Use the latest review summary in this session and implement the review findings now.

Instructions:
1. Treat the summary's ${REPORT_SECTIONS.findings}/${REPORT_SECTIONS.fixQueue} as a checklist.
2. Fix in priority order: P0, P1, then P2 (include P3 if quick and safe).
3. If a finding is invalid/already fixed/not possible right now, briefly explain why and continue.
4. Treat "${REPORT_SECTIONS.sideEffects}" and "${REPORT_SECTIONS.simplification}" as informational only. Do not convert them into fix tasks unless there is a separate explicit finding. Do not implement simplifications during this fix run. Apply them, if at all, during ordinary work after the review.
5. Follow fail-fast error handling: do not add local catch/fallback recovery unless this scope is an explicit boundary that can safely translate the failure.
6. If you add or keep a \`try/catch\`, explain the expected failure mode and either rethrow with context or return a boundary-safe error response.
7. JSON parsing/decoding should fail loudly by default; avoid silent fallback parsing.
8. Run relevant tests/checks for touched code where practical.
9. End with: fixed items, deferred/skipped items (with reasons), and verification results.`;

/**
 * Build the mode-specific review prompt for one target.
 * @param target - resolved review target.
 * @returns the mode prompt with every placeholder substituted.
 */
function buildModePrompt(target) {
	switch (target.type) {
		case "uncommitted":
			return UNCOMMITTED_PROMPT;
		case "baseBranch": {
			const prompt = target.mergeBase
				? BASE_BRANCH_PROMPT_WITH_MERGE_BASE.replace(/{baseBranch}/g, target.branch).replace(/{mergeBaseSha}/g, target.mergeBase)
				: BASE_BRANCH_PROMPT_FALLBACK.replace(/{branch}/g, target.branch);
			return prompt;
		}
		case "commit": {
			const prompt = target.title
				? COMMIT_PROMPT_WITH_TITLE.replace("{sha}", target.sha).replace("{title}", target.title)
				: COMMIT_PROMPT.replace("{sha}", target.sha);
			return prompt;
		}
		case "pullRequest": {
			const prompt = target.mergeBase
				? PULL_REQUEST_PROMPT.replace(/{prNumber}/g, String(target.prNumber)).replace(/{title}/g, target.title).replace(/{baseBranch}/g, target.baseBranch).replace(/{mergeBaseSha}/g, target.mergeBase)
				: PULL_REQUEST_PROMPT_FALLBACK.replace(/{prNumber}/g, String(target.prNumber)).replace(/{title}/g, target.title).replace(/{baseBranch}/g, target.baseBranch);
			return prompt;
		}
		case "path":
			return PATH_REVIEW_PROMPT.replace("{paths}", target.paths.join(", "));
		case "custom":
			// The user's own focus text is the review focus; the reviewer reads it
			// and decides what to inspect.
			return target.focus;
		/* v8 ignore next 2 -- the target union is closed; every member is handled above */
		default:
			throw new TypeError(`unknown review target type: ${String(target?.type)}`);
	}
}

/**
 * Aggressive-mode appendix: flips the review stance to adversarial hunting.
 * Lowered reporting bar (report every candidate, including weak suspicions)
 * paired with the grounding bar (defensible, concrete, no invention), so
 * aggression surfaces issues without turning into noise.
 */
const AGGRESSIVE_PROMPT = `## Aggressive mode

Your job in this review is to break confidence in the change, not to validate it.

1. Default to skepticism. Assume the change can fail in subtle, high-cost, or user-visible ways until the evidence says otherwise. Do not give credit for good intent, partial fixes, or likely follow-up work.
2. Actively try to disprove the change: look for violated invariants, missing guards, unhandled failure paths, and assumptions that stop being true under stress. Trace how bad inputs, retries, concurrent actions, and partially completed operations move through the changed code.
3. Hunt the failure classes that are expensive or hard to detect: auth/permissions/trust boundaries; data loss, corruption, and irreversible state changes; rollback safety, retries, partial failure, and idempotency gaps; race conditions, ordering assumptions, stale state, and re-entrancy; empty-state, null, timeout, and degraded-dependency behavior; version skew, schema drift, and compatibility regressions; observability gaps that would hide failure.
4. Lower the reporting bar: report every candidate the author would want to know, including weak suspicions, and do not stop early. Confidence labeling still applies — a weak suspicion is reported as low confidence, never omitted and never asserted as definite.
5. Stay grounded: every finding must be defensible from the actual diff and code. Do not invent files, lines, code paths, or runtime behavior. A suspicion you cannot tie to a concrete location and a plausible failure scenario is omitted, not reported.`;

/**
 * The rubric's guideline sections (everything before the report-format
 * sections). Derived from {@link REVIEW_RUBRIC} so the two cannot drift; the
 * deep-review workers reuse the guidelines and replace the report format with
 * their own structured output. A drifted marker fails loud at load instead of
 * turning `indexOf` -1 into `slice(0, -1)` — a silently truncated rubric.
 */
const RUBRIC_MARKER = "\n\n## Review report format";
const rubricMarkerIndex = REVIEW_RUBRIC.indexOf(RUBRIC_MARKER);
if (rubricMarkerIndex < 0) throw new Error("review: the rubric split marker is missing from REVIEW_RUBRIC; RUBRIC_GUIDELINES cannot be derived");
const RUBRIC_GUIDELINES = REVIEW_RUBRIC.slice(0, rubricMarkerIndex);

/**
 * The deep-review orchestration protocol, appended to the rubric+focus prompt
 * of a `--deep` review. The orchestrator consolidates and writes the report;
 * the fleet scans and verifies.
 */
const DEEP_ORCHESTRATION = `# Deep review orchestration

You are the orchestrator of a fleet review. Reviewer and verifier agents scan and verify. You consolidate, cross-check consistency, and deliver the report.

1. Call \`deep_review_scan\` first. It runs one fresh reviewer per lens and file shard in parallel. It returns the raw findings and fails loudly when the fleet cannot reach quorum.
2. Group duplicates by root cause. Drop candidates that do not qualify and give each a reason. Account for every raw finding id in a group or the dropped list. Never combine defect and simplification findings. The scan output tags the kinds and carries the detailed consolidation rules. Then call \`deep_review_verify\` with \`groups\` and \`dropped\`. If there is nothing to verify, call it with empty groups and the applicable dropped list to close the pipeline.
3. The verifiers are independent adversarial critics. They never see your reasoning, your drop reasons, or your group framing. They see only the stored reviewer text. Do not restate claims or argue with their verdicts.
4. Cross-check consistency with parallel implementations, conventions, docs, tests, and types elsewhere in the codebase. Add each mismatch the scan found to an appropriate group. If there is no mismatch, do not invent one.
5. The verify result's \`findingsMarkdown\` is the complete report. It follows the shared report contract and ends with the ${REPORT_SECTIONS.reviewDetails} appendix. Copy the entire Markdown verbatim from the ${REPORT_SECTIONS.verdict} heading through the end. Do not omit, merge, reorder, promote, demote, or rewrite any content. Do not add your own verdict, simplifications, side effects, coverage, or steering.
6. If a tool call reports pending runs, call the same tool again with the same arguments. It finishes only the pending workers.
7. The user's typed messages during the review reach every worker started after them automatically. Do not restate them to the workers.
8. This fleet costs many times a single review. Do not call the tools again once the report is written.`;

/**
 * The `--deep` summary addendum: the raw scan output and lane verdicts in the
 * conversation were filtered by verification, so the handoff reads the verified
 * report only.
 */
const DEEP_SUMMARY_ADDENDUM = `## Deep review notes

This session ran a deep fleet review. The conversation contains raw scan output and unverified lane verdicts that the verification lanes filtered.

1. Build ${REPORT_SECTIONS.findings} and ${REPORT_SECTIONS.fixQueue} only from the ${REPORT_SECTIONS.findings} section of the final report returned by deep_review_verify.
2. Ignore raw scan output and the ${REPORT_SECTIONS.withheld}, ${REPORT_SECTIONS.dismissed}, and ${REPORT_SECTIONS.dropped} appendix subsections. Preserve confirmed ${REPORT_SECTIONS.simplification} items as rule 5 directs.
3. If verification did not run or remains incomplete, use **Incomplete.** in ${REPORT_SECTIONS.verdict} and explain why.
4. Preserve steering information in ${REPORT_SECTIONS.constraints}.
5. Carry the "${REPORT_SECTIONS.simplification}" items into the position defined by the handoff structure. Keep their original item format and deep verification details. They are advisory notes. Keep them out of the ${REPORT_SECTIONS.fixQueue}, including unaudited items reported under --aggressive. Never promote one into a finding.`;

/** Combined rubric + focus prompt for one review target. */
function buildReviewPrompt(target, options = {}) {
	let fullPrompt = `${REVIEW_RUBRIC}\n\n---\n\nPlease perform a code review with the following focus:\n\n${buildModePrompt(target)}`;
	if (options.aggressive) {
		fullPrompt += `\n\n${AGGRESSIVE_PROMPT}`;
	}
	if (options.customInstructions) {
		fullPrompt += `\n\nShared custom review instructions (applies to all reviews):\n\n${options.customInstructions}`;
	}
	if (options.projectGuidelines) {
		fullPrompt += `\n\nThis project has additional instructions for code reviews:\n\n${options.projectGuidelines}`;
	}
	return fullPrompt;
}

/**
 * Build the `--deep` orchestrator prompt: the rubric and mode focus every
 * review gets, plus the fleet orchestration protocol.
 * @param target - resolved review target.
 * @param options - aggressive, customInstructions, projectGuidelines.
 * @param settings - the resolved deep settings, for the bounds in the prompt.
 * @returns the full orchestrator prompt.
 */
function buildDeepReviewPrompt(target, options = {}, settings = {}) {
	const bounds = [
		settings.maxReviewers ? `up to ${settings.maxReviewers} reviewers` : undefined,
		settings.maxVerifierRuns ? `up to ${settings.maxVerifierRuns} verifier runs` : undefined,
	].filter(Boolean).join(", ");
	return `${buildReviewPrompt(target, options)}\n\n---\n\n${DEEP_ORCHESTRATION}\n\nFleet bounds: ${bounds}. Each worker is a fresh agent that does not see this conversation.`;
}

/** The deep-aware summary prompt; the base stays byte-identical for regular reviews. */
function buildDeepSummaryPrompt() {
	return `${REVIEW_SUMMARY_PROMPT}\n\n${DEEP_SUMMARY_ADDENDUM}`;
}

/** User-facing hint for one review target. */
function getUserFacingHint(target) {
	switch (target.type) {
		case "uncommitted":
			return "current changes";
		case "baseBranch":
			return `changes against '${target.branch}'`;
		case "commit": {
			const shortSha = target.sha.slice(0, 7);
			return target.title ? `commit ${shortSha}: ${target.title}` : `commit ${shortSha}`;
		}
		case "pullRequest": {
			const shortTitle = target.title.length > 30 ? target.title.slice(0, 27) + "..." : target.title;
			return `PR #${target.prNumber}: ${shortTitle}`;
		}
		case "path": {
			// "paths", not "folders": the mode accepts files too, and the label
			// names the review target in the start message and the status line.
			const joined = target.paths.join(", ");
			return joined.length > 40 ? `paths: ${joined.slice(0, 37)}...` : `paths: ${joined}`;
		}
		case "custom": {
			const focus = target.focus.trim();
			return focus.length > 40 ? `focus: ${focus.slice(0, 37)}...` : `focus: ${focus}`;
		}
		/* v8 ignore next 2 -- the target union is closed; every member is handled above */
		default:
			throw new TypeError(`unknown review target type: ${String(target?.type)}`);
	}
}

export {
	REVIEW_RUBRIC,
	RUBRIC_GUIDELINES,
	SIMPLIFICATION_PRINCIPLES,
	REPORT_SECTIONS,
	normalizeReportText,
	AGGRESSIVE_PROMPT,
	buildModePrompt,
	buildDeepReviewPrompt,
	buildDeepSummaryPrompt,
	REVIEW_SUMMARY_PROMPT,
	REVIEW_FIX_FINDINGS_PROMPT,
	buildReviewPrompt,
	getUserFacingHint,
};
