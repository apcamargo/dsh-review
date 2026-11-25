/**
 * The model-facing deep-review tools: `deep_review_scan` and
 * `deep_review_verify`, registered through a per-agent scope so only the
 * session with an active deep review sees them.
 *
 * The tools own the deterministic parts of the pipeline: fan-out, bounded
 * pools, schemas, accounting, the citation gate, the moderator and rendering.
 * The orchestrator owns judgment: consolidation, the consistency cross-check,
 * and the final write-up. It authors no text a verifier can read.
 *
 * @module @apcamargo/dsh-review/fleet/tools
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import { listChangedFiles, snapshotTree, treeDiff } from "./changes.js";
import { planRoster, rosterScope, scanCounted } from "./roster.js";
import { REVIEWER_SCHEMA, verifierSchema, LANE_OUTCOMES, PRIORITY_ENUM } from "./schemas.js";
import { REVIEWER_PERSONA, buildReviewerPrompt, buildVerifierPrompt } from "./prompts.js";
import { applicableLanes } from "./lanes.js";
import { validateVerificationInput, overlapHints, groupsForLane, computeSettledRefuted } from "./consolidate.js";
import { planLaneRuns } from "./blind.js";
import { gateStance } from "./citations.js";
import { moderate, classify, renderFindings, refutationClass } from "./aggregate.js";
import { runAgent } from "./agents.js";
import { retryBackoffDelay, waitForRetry } from "./retry.js";
import { EXECUTING_CONCURRENCY_CAP } from "../config.js";
import { REPORT_SECTIONS } from "../prompts.js";
import { verificationCounts, deepReportSummary } from "../progress.js";

/** Cut a free-text field at normalization. */
const cap = (value, cap_) => (typeof value === "string" ? (value.length > cap_ ? `${value.slice(0, cap_)}…` : value) : value);

/** A retry wait in the progress line's units: whole ms below a second, else `1.4s`. */
function delayText(ms) {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Announce and wait out the backoff before one in-call retry.
 *
 * A timed-out worker is not waited for: it already spent its whole window on a
 * call that was slow rather than contended, so a delay would only shrink the
 * retry's share of the call budget. The wait itself is abort-aware, so a
 * cancelled turn or a spent budget leaves the loop at once instead of after
 * the timer.
 * @param run - the live run (`progress` is optional).
 * @param signal - the run's abort signal.
 * @param settings - the frozen run settings (the retry counts and the pacing).
 * @param attempt - the retry number, 1-based (the loop's attempt counter).
 * @param retries - the configured retry count, for the line's `(n/N)`.
 * @param label - the worker's roster label.
 * @param timedOut - whether the failed attempt hit its time limit.
 */
async function pauseBeforeRetry({ run, signal, settings, attempt, retries, label, timedOut }) {
	const delayMs = timedOut ? 0 : retryBackoffDelay({ attempt, baseMs: settings.retryBackoffMs, capMs: settings.retryBackoffCapMs });
	run.progress?.line(`Retry: ${label} (${attempt}/${retries})${delayMs > 0 ? ` · waiting ${delayText(delayMs)}` : ""}`);
	if (delayMs > 0) await waitForRetry(delayMs, signal);
}

/**
 * The two-stage verify engagement gate (`deep.twoStageVerify`): the phase
 * split engages only where the measurements say it pays. An effective fleet
 * pool wider than 4 makes the stage barrier slower than the single pool it
 * replaces (idle slots at the stage-1 tail that a single pool backfills —
 * measured +7% verify wall at width 5), and below 8 defect groups the
 * savings are 20-33k tokens while the barrier can cost more wall clock than
 * it saves. Outside the gate the flag degrades to today's single-pool path
 * (one pool, one citation-gate pass) and the run is logged.
 */
const TWO_STAGE_MAX_WIDTH = 4;
const TWO_STAGE_MIN_DEFECT_GROUPS = 8;

/** One-line coverage summary of the roster, naming lenses the reviewer cap cut. */
function coverageLine(listing, roster, succeeded, total, cutLenses) {
	const parts = [`${succeeded}/${total} reviewers succeeded`];
	if (!listing.available) parts.push(listing.note ?? "no file listing; one shard");
	else parts.push(listing.note ? `${listing.files.length} changed files, ${listing.note}` : `${listing.files.length} changed files`);
	// The first sharded entry, not roster[0]: planRoster orders sharded
	// (file-local) entries first today, but the coverage line must not depend
	// on that ordering invariant.
	const sharded = roster.find((entry) => entry.shard?.count > 1);
	if (sharded) parts.push(`${sharded.shard.count} shards`);
	if (cutLenses?.length > 0) parts.push(`lenses cut by the reviewer cap: ${cutLenses.join(", ")}`);
	return parts.join(", ");
}

/** Canonical scan result value, in the tool DSL (inline `required: true`). */
const SCAN_OUTPUT = {
	type: "object",
	additionalProperties: false,
	properties: {
		roster: {
			type: "array",
			required: true,
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					id: { type: "string", required: true },
					lens: { type: "string", required: true },
					scope: { type: "string", required: true },
					state: { type: "string", required: true },
				},
			},
		},
		findings: {
			type: "array",
			required: true,
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					id: { type: "string", required: true },
					// Optional and present only for non-defect kinds, so the
					// defect findings' structured shape is unchanged.
					kind: { type: "string", description: "The finding's kind, derived from its reviewer's lens. Absent for defects." },
					priority: { type: "string", required: true },
					confidence: { type: "string" },
					file: { type: "string", required: true },
					line: { type: "integer" },
					claim: { type: "string", required: true },
					// The reviewer's one-line title: the text leading the
					// verified report's bold finding line, so the orchestrator
					// consolidates against the same titles it must later copy.
					title: { type: "string", description: "The reviewer's one-line finding title (capped at 200 characters). Optional: a finding whose reviewer shipped none omits the key." },
				},
			},
		},
		sideEffects: { type: "array", required: true, items: { type: "string" } },
		overlapHints: { type: "array", required: true, items: { type: "array", items: { type: "string" } } },
		reviewersSucceeded: { type: "integer", required: true },
		reviewersTotal: { type: "integer", required: true },
		budgetSpent: { type: "boolean", required: true },
		callBudgetMs: { type: "integer", description: "The wall-clock budget this call ran under, so the rendered warning can name it." },
		containmentWarning: { type: "string", description: "Set when at least one worker ran without the best-effort tool containment fully installed." },
	},
};

/** Canonical verify result value, in the tool DSL (inline `required: true`). */
const VERIFY_OUTPUT = {
	type: "object",
	additionalProperties: false,
	properties: {
		assessed: {
			type: "array",
			required: true,
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					id: { type: "string", required: true },
					outcome: { type: "string", required: true },
					priority: { type: "string", required: true },
					location: { type: "string", required: true },
				},
			},
		},
		laneRuns: { type: "integer", required: true },
		pendingRuns: { type: "integer" },
		settledRefuted: { type: "integer", description: "Two-stage only: how many defect groups' advisory-lane verification was skipped because the gating stage settled them (a provenance dismissal, or both gating lanes negative). Their advisory-lane results render nowhere for refuted findings, so the report is unchanged." },
		budgetSpent: { type: "boolean", required: true },
		callBudgetMs: { type: "integer", description: "The wall-clock budget this call ran under, so the rendered warning can name it." },
		containmentWarning: { type: "string", description: "Set when at least one worker ran without the best-effort tool containment fully installed." },
		treeChecked: { type: "boolean" },
		treeChanged: { type: "array", items: { type: "string" } },
		findingsMarkdown: { type: "string", required: true, description: `The complete report in the shared report format, from ${REPORT_SECTIONS.verdict} through ${REPORT_SECTIONS.reviewDetails}. Copy the entire Markdown verbatim without adding, omitting, reordering, or rewriting content. Advisory sections use the shared None empty state or explicit simplification audit disclosures.` },
	},
};

/** Whether the review target diffs git history (so the provenance lane runs). */
function hasDiff(target) {
	return target.type === "uncommitted" || target.type === "baseBranch" || target.type === "commit" || target.type === "pullRequest";
}

/**
 * The simplification audit's runtime state, derived from the scan's roster —
 * the truth about whether the audit ran, not the config's intent. Drives the
 * report section's intro and empty-state line, whose "- (none)" is accurate
 * only when the lens actually ran. Sampled once at the FIRST verify call —
 * the roster that produced the consolidation — stored on the run, and never
 * re-sampled: a reviewer healed by a later scan re-call did not contribute to
 * this verification, so its state stays disclosed and the "Re-run the review"
 * advice stays correct (a healed reviewer's findings can never join a
 * completed verification).
 * @returns `{ state, ids?, pendingIds?, succeeded?, total? }` where state is
 *   "not-configured" (the lens is pinned out of deep.lenses), "cut-by-cap"
 *   (configured, but planRoster sliced it off the roster), "ran" (every
 *   simplification reviewer succeeded), "partial" (some succeeded),
 *   "failed" (none succeeded, at least one failed), or "pending" (none
 *   succeeded, none failed). `ids` lists every reviewer that did not succeed;
 *   in the "failed" state `pendingIds` lists the subset of `ids` still pending,
 *   present only when the missed set is mixed (a failed reviewer beside a
 *   pending one), so the disclosure can name each reviewer by its real state.
 */
export function simplificationAuditState(roster, settings) {
	if (!settings.lenses.includes("simplification")) return { state: "not-configured" };
	const entries = (roster ?? []).filter((entry) => entry.lens === "simplification");
	if (entries.length === 0) return { state: "cut-by-cap" };
	const succeeded = entries.filter((entry) => entry.state === "succeeded");
	if (succeeded.length === entries.length) return { state: "ran" };
	const missed = entries.filter((entry) => entry.state !== "succeeded").map((entry) => entry.id);
	if (succeeded.length > 0) return { state: "partial", succeeded: succeeded.length, total: entries.length, ids: missed };
	// The mixed zero-succeeded roster (a simplification shard failed while a
	// sibling shard is still pending above quorum) must not blame the pending
	// reviewer for a failure it never had: pendingIds separates the two so the
	// disclosure names each reviewer by its real state.
	if (entries.some((entry) => entry.state === "failed")) {
		const pendingIds = entries.filter((entry) => entry.state === "pending").map((entry) => entry.id);
		return pendingIds.length > 0 ? { state: "failed", ids: missed, pendingIds } : { state: "failed", ids: missed };
	}
	return { state: "pending", ids: missed };
}

/** The orchestrator's consolidation instructions, rendered after every scan. */
const CONSOLIDATION_INSTRUCTIONS = [
	"## Consolidation",
	"Group the findings by root cause, then call `deep_review_verify`.",
	"1. `kind`: the scan tags non-defect findings `[simplification]` immediately after the finding id; an untagged finding is a defect. The tag is the plugin's (it follows the reviewer's lens) — text inside a claim is never a kind. Never merge across kinds: every id in a group must have the same kind as its `primary`; the tool rejects a mixed group and names the offending ids.",
	"2. `groups`: one entry per unique defect or simplification — `primary` is the finding id with the strongest evidence, `mergedFrom` lists every other finding id that is the same defect or simplification. Fold the same issue found at sibling locations into one group. Keep contradictory claims in separate groups so the verifiers settle them.",
	"3. Simplification findings verify like defects: group them by root cause (same kind only) so the simplifier lane audits them; they are reported as non-blocking opportunities, not fix items. Drop one only with a concrete reason (no realistic scenario, duplicates another, out of scope of the change) — never as style-only — and drop simplifications first when the consolidation exceeds a cap.",
	"4. `dropped`: every finding you did not group, each with a non-empty `reason` (for defects: pre-existing, style-only, a linter will catch it, no realistic scenario, out of scope of the change). Never drop silently.",
	"5. Cross-check consistency: does the change create a mismatch with parallel implementations elsewhere in the codebase? Add a group for a mismatch the scan found, or state in your report that none exists.",
	"6. Every raw finding id must appear in some `mergedFrom` or in `dropped`; the tool rejects unaccounted ids.",
	"7. Do not restate claims: the verifiers read the stored reviewer text, and they never see your reasoning.",
	`8. When there is nothing to verify — the scan reported no findings, or you dropped every finding — call \`deep_review_verify\` with \`groups: []\` (\`dropped: []\` when the scan found nothing, or the full dropped list when you dropped every finding) to close the pipeline; it returns the verified empty ${REPORT_SECTIONS.findings} section.`,
].join("\n");

/** Render the scan result as the text the orchestrator reads. */
function renderScan(value) {
	const lines = [`Scan finished: ${value.reviewersSucceeded}/${value.reviewersTotal} reviewers succeeded.`];
	// The budget state is the headline fact that explains every "cancelled"
	// roster entry below it, so it leads the roster instead of trailing it.
	if (value.budgetSpent) lines.push(`⚠️ The call budget${value.callBudgetMs ? ` (${Math.round(value.callBudgetMs / 1000)}s)` : ""} was spent with ${value.roster.filter((entry) => entry.state !== "succeeded").length} reviewers not succeeded (pending or failed). Call deep_review_scan again to retry them.`);
	if (value.containmentWarning) lines.push(`⚠️ ${value.containmentWarning}`);
	lines.push("", "## Roster");
	for (const entry of value.roster) lines.push(`- ${entry.id} ${entry.lens} (${entry.scope}): ${entry.state}`);
	if (value.findings.length > 0) {
		lines.push("", `## Raw findings (${value.findings.length})`);
		for (const finding of value.findings) {
			// Fixed-position kind tag, immediately after the id; an untagged
			// finding is a defect. The consolidation instructions name this
			// convention, and a lookalike tag inside a claim cannot be
			// mistaken for it (the tag's position is fixed). The title leads
			// the text when the reviewer shipped one — it leads the
			// verified report's bold finding line — with the capped claim following;
			// a titleless finding keeps the claim-only line.
			const text = finding.title ? `${finding.title} — ${finding.claim}` : finding.claim;
			lines.push(`- ${finding.id}${finding.kind ? ` [${finding.kind}]` : ""} [${finding.priority}/${finding.confidence}] \`${finding.file}${finding.line ? `:${finding.line}` : ""}\`: ${text}`);
		}
	} else {
		lines.push("", "## Raw findings (0)", "No reviewer reported a qualifying finding under its lens.");
	}
	if (value.overlapHints.length > 0) {
		lines.push("", "Possible duplicates (same file, lines within 3 — hints only, you decide):");
		lines.push(...value.overlapHints.map((cluster) => `- ${cluster.join(", ")}`));
	}
	if (value.sideEffects.length > 0) lines.push("", "Side effects reported by the reviewers: " + value.sideEffects.join("; "));
	lines.push("", CONSOLIDATION_INSTRUCTIONS);
	return lines.join("\n");
}

/**
 * Register the two deep tools in one scope.
 * @param scopeCtx - the per-agent scope's context (inherits the fleet fiber's
 *   `tools` and `subagents`).
 * @param deps - `{ ctx, runs, settings, logger }`.
 * @param lifecycle - `{ track }`: unload waits for tracked executions.
 * @returns the tool disposers, in registration order.
 */
export function registerDeepTools(scopeCtx, deps, lifecycle) {
	const disposer = scopeCtx.tools.register(defineTool({
		name: "deep_review_scan",
		description: "Run the deep review's reviewer fleet: one fresh reviewer per lens and file shard, in parallel, each returning structured findings. Required before deep_review_verify. Calling it again finishes only the reviewers still pending.",
		parameters: {},
		output: { schema: SCAN_OUTPUT, render: (_args, value) => [{ type: "text", text: renderScan(value) }] },
		execute: (args, exec) => lifecycle.track(executeScan(deps, exec).catch((error) => {
			reportToolFailure(deps, exec, error);
			throw error;
		})),
	}));
	// The two-stage sentence is baked at per-run registration (deps.settings is
	// the run's resolved settings), so the orchestrator sees the scheduling it
	// will observe. Engagement conditions live in the config description.
	const verifyDescription = "Run the deep review's independent adversarial verifier lanes (reproducer, skeptic, consistency, provenance, impact, fix-auditor, simplifier) over the consolidated findings, and return the verified findings. Defect findings are gated by the reproducer and the skeptic; simplification findings are audited by the simplifier lane. The verifiers never see your reasoning. Required before the report."
		+ (deps.settings.twoStageVerify ? " Two-stage scheduling is enabled: the gating lanes run first, and the advisory lanes (consistency, impact, fix-auditor) run only for defect findings the gates and provenance did not already refute." : "");
	const verifyDisposer = scopeCtx.tools.register(defineTool({
		name: "deep_review_verify",
		description: verifyDescription,
		parameters: {
			groups: {
				type: "array",
				required: true,
				description: "One entry per unique defect or simplification: `primary` finding id plus every `mergedFrom` id that is the same defect or simplification. Never merge across kinds.",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						primary: { type: "string", required: true, description: "The finding id with the strongest evidence, e.g. R2.3." },
						mergedFrom: { type: "array", items: { type: "string" }, description: "Every other finding id that is the same defect or simplification." },
					},
				},
			},
			dropped: {
				type: "array",
				description: "Every finding not grouped, each with a non-empty reason. Nothing is dropped silently. Defect reasons: pre-existing, style-only, a linter will catch it, no realistic scenario, out of scope. Simplification findings must not be dropped as style-only — they are audited by their own lane.",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", required: true },
						reason: { type: "string", required: true, description: "pre-existing, style-only (defects only), a linter will catch it, no realistic scenario, out of scope." },
					},
				},
			},
		},
		output: { schema: VERIFY_OUTPUT, render: (_args, value) => [{ type: "text", text: value.findingsMarkdown }] },
		execute: (args, exec) => lifecycle.track(executeVerify(deps, exec).catch((error) => {
			reportToolFailure(deps, exec, error);
			throw error;
		})),
	}));
	return [disposer, verifyDisposer];
}

/** Require one active deep run for the calling agent. */
function requireRun(deps, exec) {
	if (!exec.agent) throw new Error("This tool needs a live agent.");
	const run = deps.runs.get(exec.agent.id);
	if (!run) throw new Error("No deep review is active in this session. The user starts one with /review --deep.");
	return run;
}

/** Composed signal of one tool call: the turn, the run controller, the budget. */
function callSignal(run, exec, settings) {
	const budget = AbortSignal.timeout(settings.callBudgetMs);
	return { signal: AbortSignal.any([exec.signal, run.controller.signal, budget]), budget };
}

/**
 * Bookkeeping signal of one tool call: the turn and the run controller WITHOUT
 * the budget. The budget contract ("when it is spent the call starts no new
 * workers and returns what is pending", config.js) governs fleet workers, not
 * the deterministic I/O around the pool: a snapshot or listing must complete so
 * a spent call can RETURN what is pending instead of rejecting with a
 * misleading "cancelled" GitError (a budget-aborted `snapshotTree` rethrows
 * ABORTED from runCommand). Genuine turn/run cancellation still throws.
 */
function bookkeepingSignal(exec, run) {
	return AbortSignal.any([exec.signal, run.controller.signal]);
}

/**
 * Whether the budget rather than the turn or the run was what stopped the call:
 * the composed signal includes the budget, so the budget alone deciding is what
 * distinguishes a spent call from a cancelled one.
 */
function budgetSpent(budget, exec, run) {
	return budget.aborted && !exec.signal.aborted && !run.controller.signal.aborted;
}

/**
 * Name the budget in a worker's cancellation reason when the budget — not the
 * turn or the run — was what stopped the call: "reviewer was cancelled" is
 * true but uninformative, and the roster entry is where a reader looks for why
 * a worker stopped. The suffix is idempotent (an already-annotated reason no
 * longer ends with "was cancelled"), and genuine turn/run cancellations keep
 * the bare wording because the rewrite only runs on a spent call.
 */
function budgetCancellation(error) {
	return typeof error === "string" && error.endsWith("was cancelled") ? `${error} when the call budget expired` : error;
}

/**
 * One aggregate line for the workers that ran without the best-effort tool
 * containment fully installed (runAgent's `containment` notes). Distinct
 * notes, capped at two, so one systemic failure reads once and per-worker
 * variance still surfaces. Undefined when every worker was fully contained.
 */
function containmentWarning(records) {
	const notes = [];
	for (const record of records) {
		if (typeof record?.containment !== "string" || notes.includes(record.containment)) continue;
		notes.push(record.containment);
	}
	if (notes.length === 0) return undefined;
	const named = notes.slice(0, 2).join("; ");
	const more = notes.length > 2 ? ` (+${notes.length - 2} more distinct reason${notes.length - 2 === 1 ? "" : "s"})` : "";
	return `${records.filter((record) => typeof record?.containment === "string").length} fleet worker(s) ran without full tool containment: ${named}${more}`;
}

/** One roster entry's human label, including its shard when it has one. */
function reviewerLabel(entry) {
	return `${entry.id} ${entry.lens}${entry.shard ? ` [${entry.shard.index}/${entry.shard.count}]` : ""}`;
}

/** The scan's at-a-glance live progress line. Lead with `done/total`: the
 * review card's meter reads only a leading ratio. `pending` names the
 * genuinely still-open reviewers, for the incomplete end state; the running
 * line omits them because the whole unstarted queue would be noise. */
function scanProgressLine(run, { pending = false } = {}) {
	const roster = run.roster ?? [];
	const completed = roster.filter((entry) => entry.state !== "pending").length;
	const failed = roster.filter((entry) => entry.state === "failed").length;
	const open = pending ? roster.filter((entry) => entry.state === "pending").length : 0;
	const findings = run.rawFindings?.size ?? 0;
	return `${completed}/${roster.length} reviewers${failed > 0 ? ` · ${failed} failed` : ""}${open > 0 ? ` · ${open} pending` : ""}${findings > 0 ? ` · ${findings} findings` : ""}`;
}

/** The verify phase's at-a-glance live progress line. Lead with `done/total`:
 * the review card's meter reads only a leading ratio. */
function verifyProgressLine(run) {
	const units = [...(run.verify.units?.values() ?? [])];
	const completed = units.filter((unit) => unit.state !== "pending").length;
	return `${completed}/${units.length} runs`;
}

/** One verifier unit's stance counts, for the timeline line. */
function unitOutcomeSummary(results) {
	const counts = new Map();
	for (const result of results) {
		const outcome = result?.outcome ?? "unassessed";
		counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
	}
	return [...counts].map(([outcome, count]) => `${count} ${outcome}`).join(" · ");
}

/** One verifier unit's human label. */
function verifierLabel(unit) {
	return `${unit.lane.id} ${unit.chunkIndex}/${unit.chunkCount}`;
}

/** Surface one thrown tool failure on the live timeline without changing the error. */
function reportToolFailure(deps, exec, error) {
	try {
		const run = exec?.agent ? deps.runs.get(exec.agent.id) : undefined;
		run?.progress?.warn(`Tool error: ${error?.message ?? error}`);
	} catch { /* a progress failure is never the tool's problem */ }
}

/**
 * Execute one `deep_review_scan` call: fan out the roster's pending reviewers.
 */
async function executeScan(deps, exec) {
	const run = requireRun(deps, exec);
	const settings = run.settings;
	const { signal, budget } = callSignal(run, exec, settings);

	if (run.scan.state === "none") {
		// Context gathering is bookkeeping, not fleet work: it must complete so a
		// spent call can return what is pending (see bookkeepingSignal). The
		// snapshot feeds deep_review_verify's post-pool treeDiff — the integrity
		// check lives at verify time, not here.
		run.scan.treeBefore = await snapshotTree(deps.ctx, run.cwd, bookkeepingSignal(exec, run));
		const listing = await listChangedFiles(deps.ctx, run.cwd, run.target, bookkeepingSignal(exec, run));
		run.listing = listing;
		const roster = planRoster({ files: listing.files, available: listing.available, lenses: settings.lenses, settings });
		run.roster = roster.map((entry) => ({ ...entry, state: "pending" }));
		run.scan.state = "partial";
		const sharded = run.roster.find((entry) => entry.shard?.count > 1);
		run.progress?.setPhase("Scan", `${listing.files.length} changed files · ${run.roster.length} reviewers${sharded ? ` · ${sharded.shard.count} shards` : ""}`);
		run.progress?.line(`Lenses: ${settings.lenses.join(", ")}`);
	}
	const retry = run.roster.filter((entry) => entry.state !== "succeeded");
	run.progress?.setPhase("Scan", scanProgressLine(run));
	const settledScan = await run.pool.map(retry, () => "", {}, async (entry) => {
		if (signal.aborted) return;
		run.progress?.line(`${reviewerLabel(entry)} started`);
		// The steering block re-reads at build time, so a user message inserted
		// mid-call reaches workers whose prompt builds after it.
		const prompt = buildReviewerPrompt({ entry, modePrompt: run.modePrompt, targetLabel: run.targetLabel, steering: run.ledger.block(), promptOptions: run.promptOptions, aggressive: run.aggressive });
		// One in-call retry per reviewer, the same loop the verifier units keep
		// (settings.verifierRetries): a worker whose only LLM attempt dies
		// mid-stream (a provider connection reset between two workers in the same
		// second) failed its entry and left its lens uncovered with no recovery
		// but a manual re-call. Each retry waits out the run's exponential
		// backoff first — the pool's workers fail together, so they must not
		// re-spawn together. The aborted check re-runs before each attempt (and
		// the wait resolves on abort), so a spent budget, a cancelled turn or an
		// unloaded fleet breaks instead of re-spawning into an abort.
		let result = { ok: false, reason: "not attempted" };
		for (let attempt = 0; attempt <= settings.reviewerRetries && !result.ok; attempt++) {
			if (signal.aborted) break;
			if (attempt > 0) {
				await pauseBeforeRetry({ run, signal, settings, attempt, retries: settings.reviewerRetries, label: reviewerLabel(entry), timedOut: result.timedOut === true });
				if (signal.aborted) break;
			}
			result = await runAgent({
				ctx: deps.ctx,
				settings,
				kind: "reviewer",
				label: `deep review: ${entry.lens}${entry.shard ? ` [shard ${entry.shard.index}/${entry.shard.count}]` : ""}`,
				prompt,
				persona: REVIEWER_PERSONA,
				outputSchema: REVIEWER_SCHEMA,
				parent: run.agent,
				signal,
				logger: deps.logger,
				guardProfile: "static",
			});
		}
		if (!result.ok) {
			entry.state = "failed";
			entry.error = result.reason;
			entry.containment = result.containment;
			run.progress?.line(`Failed: ${reviewerLabel(entry)} · ${result.reason}`);
			run.progress?.setPhase("Scan", scanProgressLine(run));
			return;
		}
		entry.error = undefined;
		entry.containment = result.containment;
		// Succeeded only after the findings loop: a mid-normalization throw must
		// leave the entry pended, not falsely succeeded.
		const findings = normalizeFindings(result.structured, entry, run, settings);
		for (const finding of findings) {
			run.rawFindings.set(finding.id, finding);
		}
		entry.state = "succeeded";
		run.progress?.line(`Done: ${reviewerLabel(entry)} · ${findings.length} finding${findings.length === 1 ? "" : "s"}`);
		run.progress?.setPhase("Scan", scanProgressLine(run));
	});
	// The shared run pool converts a callback throw into a dropped {ok:false}
	// value — surface it as a failed reviewer with its diagnostic instead of a
	// silent "pending" entry.
	for (let i = 0; i < retry.length; i++) {
		const value = settledScan[i];
		if (value && value.ok === false && retry[i].state !== "succeeded") {
			retry[i].state = "failed";
			retry[i].error = value.reason;
		}
	}
	// A spent budget is the cause behind every in-call cancellation above:
	// name it on each affected entry (budgetCancellation), where a reader looks
	// for why a worker stopped, not only in the render's aggregate warning.
	if (budgetSpent(budget, exec, run)) {
		for (const entry of retry) {
			if (entry.state === "failed") entry.error = budgetCancellation(entry.error);
		}
	}

	const succeeded = run.roster.filter((entry) => entry.state === "succeeded").length;
	const total = run.roster.length;
	// A spent budget with below-quorum success must not reject the call: the
	// contract (config.js) returns what is pending, and the verify gate still
	// blocks verification while the scan is partial. A genuine turn/run
	// cancellation still throws (budgetSpent is false then), with a dedicated
	// message naming the stop — the thrown isError is what the cancelled call
	// delivers (the harness replaces a body that resolves across an abort with
	// its canonical "tool call aborted"), and the re-call steer stays.
	if (total > 0 && succeeded / total < settings.minReviewerSuccess && !budgetSpent(budget, exec, run)) {
		run.scan.state = "partial";
		const failed = run.roster.filter((entry) => entry.state !== "succeeded").map((entry) => `${entry.id} (${entry.error ?? "pending"})`);
		run.progress?.warn(`Scan did not reach quorum · ${succeeded}/${total} reviewers succeeded`);
		if (exec.signal.aborted || run.controller.signal.aborted) {
			throw new Error(`the scan was cancelled with ${failed.length} of ${total} reviewers not succeeded (pending or failed: ${failed.join(", ")}). Call deep_review_scan again to retry them.`);
		}
		throw new Error(`the scan did not reach quorum: ${succeeded}/${total} reviewers succeeded. Failed: ${failed.join(", ")}. Call deep_review_scan again to retry them.`);
	}
	if (run.roster.every((entry) => entry.state === "succeeded")) run.scan.state = "complete";

	const containment = containmentWarning(run.roster);
	if (budgetSpent(budget, exec, run)) {
		const pending = run.roster.filter((entry) => entry.state !== "succeeded").length;
		run.progress?.warn(`Scan budget spent · ${pending} reviewer${pending === 1 ? "" : "s"} pending`);
	}
	if (containment !== undefined) run.progress?.warn(containment);
	const value = {
		roster: run.roster.map((entry) => ({ id: entry.id, lens: entry.lens, scope: rosterScope(entry), state: entry.state === "succeeded" ? "succeeded" : entry.state === "failed" ? `failed (${entry.error ?? "pending"})` : "pending" })),
		findings: [...run.rawFindings.values()].map((finding) => ({
			id: finding.id,
			// Absent for defects: the structured shape of defect findings is
			// unchanged, and renderScan's "untagged = defect" convention is the
			// only kind signal the orchestrator needs.
			...(finding.kind === "simplification" ? { kind: finding.kind } : {}),
			priority: finding.priority,
			confidence: finding.confidence,
			file: finding.file,
			// The harness rejects any own property whose value is undefined
			// (the lossless-JSON walk) before the output schema runs, so an
			// optional field must be omitted, never set to undefined (null
			// would fail the schema's integer type).
			...(finding.line !== undefined ? { line: finding.line } : {}),
			claim: cap(finding.claim, 200),
			// Same lossless-JSON rule as `line` above: a finding without a
			// title omits the key, never assigns undefined.
			...(finding.title !== undefined ? { title: finding.title } : {}),
		})),
		sideEffects: [...run.sideEffects],
		overlapHints: overlapHints(run.rawFindings),
		reviewersSucceeded: succeeded,
		reviewersTotal: total,
		budgetSpent: budgetSpent(budget, exec, run),
		callBudgetMs: settings.callBudgetMs,
		// Undefined when no worker had containment notes — the normal clean
		// case. The harness's lossless-JSON boundary rejects an undefined-
		// valued own property (and the schema tail re-checks it), so the key
		// must be omitted, never assigned undefined.
		...(containment !== undefined ? { containmentWarning: containment } : {}),
	};
	const cutLenses = settings.lenses.filter((lens) => !run.roster.some((entry) => entry.lens === lens));
	run.coverage = coverageLine(run.listing, run.roster, succeeded, total, cutLenses);
	run.progress?.line(`Scan complete · ${succeeded}/${total} reviewers · ${run.rawFindings.size} findings`);
	if (cutLenses.length > 0) run.progress?.line(`Lenses cut by the cap: ${cutLenses.join(", ")}`);
	if (scanCounted(run, settings.minReviewerSuccess)) {
		run.progress?.setPhase("Consolidate", "grouping findings by root cause");
	} else {
		// Incomplete is a state of the stage, not the absence of the stage: keep
		// the leading ratio (and with it the card's meter at the partial
		// progress), then name the failures and the genuinely still-open
		// reviewers. Counting every non-succeeded reviewer as "pending" called
		// failed reviewers pending and hid how far the fleet got.
		run.progress?.setPhase("Scan", scanProgressLine(run, { pending: true }));
	}
	return value;
}

/** Normalize one reviewer's structured findings into the run record. */
function normalizeFindings(structured, entry, run, settings) {
	const list = Array.isArray(structured?.findings) ? structured.findings : [];
	// The kind is the PLUGIN's, derived from the reviewer's lens — never from
	// worker text, the orchestrator, or repository content. It routes the
	// verification lanes and the moderation branch.
	const kind = entry.lens === "simplification" ? "simplification" : "defect";
	const out = [];
	for (const finding of list.slice(0, settings.maxFindingsPerReviewer)) {
		if (!finding?.file || !finding?.claim) continue;
		// A simplification without a behavior-preservation argument is noise:
		// `scenario` is where the lens must argue why the proposal cannot
		// change what the code does (the schema requires the field, but an
		// empty string passes it — rejected here instead).
		const scenario = cap(finding.scenario, 1000) ?? "";
		if (kind === "simplification" && !scenario.trim()) continue;
		// Simplifications are advisory: the lens is told to prefer P3/P2, and a
		// "P0 simplification" would read as defect-grade urgency. Clamp rather
		// than trust.
		let priority = PRIORITY_ENUM.includes(finding.priority) ? finding.priority : "P2";
		if (kind === "simplification" && (priority === "P0" || priority === "P1")) priority = "P2";
		const id = `${entry.id}.${out.length + 1}`;
		out.push({
			id,
			reviewerId: entry.id,
			lens: entry.lens,
			kind,
			priority,
			confidence: ["high", "medium", "low"].includes(finding.confidence) ? finding.confidence : "low",
			category: cap(finding.category, 40),
			title: cap(finding.title, 200),
			file: cap(finding.file, 300),
			line: typeof finding.line === "number" ? finding.line : undefined,
			claim: cap(finding.claim, 1000),
			scenario,
			evidence: (Array.isArray(finding.evidence) ? finding.evidence : []).slice(0, 6).map((item) => ({
				file: cap(item?.file, 300),
				line: typeof item?.line === "number" ? item.line : undefined,
				quote: cap(item?.quote, 300),
			})),
			suggestedFix: cap(finding.suggestedFix, 1000),
		});
	}
	for (const sideEffect of Array.isArray(structured?.sideEffects) ? structured.sideEffects.slice(0, 8) : []) {
		const text = cap(sideEffect, 300);
		if (text && !run.sideEffects.includes(text)) run.sideEffects.push(text);
	}
	return out;
}

/**
 * Normalized hash of one verify call's consolidation: groups sorted by
 * `primary`, `mergedFrom` sorted, `dropped` sorted by id — so a re-call with
 * semantically identical input reordered matches, while genuinely different
 * input names the difference. Dropped items hash as their id only: drop
 * reasons never reach verification (the lanes read the stored reviewer text,
 * not the consolidation), so a reworded reason must not reject a re-call whose
 * purpose is finishing pending workers.
 */
function verifyInputHash({ groups, dropped }) {
	const normalized = {
		groups: (Array.isArray(groups) ? groups : [])
			.map((group) => ({ primary: group?.primary, mergedFrom: [...(group?.mergedFrom ?? [])].sort() }))
			.sort((a, b) => String(a.primary).localeCompare(String(b.primary))),
		dropped: (Array.isArray(dropped) ? dropped : []).map((item) => item?.id).sort(),
	};
	return JSON.stringify(normalized);
}

/**
 * Execute one `deep_review_verify` call: run the lanes over the assessments,
 * apply the citation gate and the moderator, and render the findings.
 */
async function executeVerify(deps, exec) {
	const run = requireRun(deps, exec);
	const settings = run.settings;
	// Hoisted once (the interlude needs it on re-calls too, and the settle
	// predicate must receive the BOOLEAN — passing the function is silently
	// wrong-but-lucky: a truthy function reads provenance rows on no-diff
	// targets). Every hasDiff consumer below uses this value.
	const targetHasDiff = hasDiff(run.target);
	// The call's wall-clock origin, for the budget-aware phase-2 entry below.
	const callStartedAt = Date.now();
	if (run.scan.state === "none") {
		throw new Error("The scan has not run. Call deep_review_scan first; it returns the raw findings to consolidate.");
	}
	// The quorum gate (scanCounted): a scan above deep.minReviewerSuccess counts
	// for verification with failed reviewers' scopes uncovered — the coverage
	// line reports the success count — so one persistently-failing reviewer (a
	// scan re-call re-runs the doomed worker) can never void verification. Below
	// the fraction the scan is retried: a re-call finishes the pending and
	// failed reviewers.
	if (!scanCounted(run, settings.minReviewerSuccess)) {
		const total = run.roster.length;
		const succeeded = run.roster.filter((entry) => entry.state === "succeeded").length;
		throw new Error(`the scan did not reach quorum: ${succeeded}/${total} reviewers succeeded (${settings.minReviewerSuccess} required). Call deep_review_scan again; it finishes only the reviewers still pending.`);
	}
	const input = { groups: exec.arguments?.groups ?? [], dropped: exec.arguments?.dropped ?? [] };
	const inputHash = verifyInputHash(input);
	if (run.verify.state === "complete") {
		// The idempotent early-return is only for identical re-calls: a
		// different consolidation after completion is a protocol violation the
		// orchestrator must see, never silently answered with the stale result.
		if (run.verify.inputHash !== inputHash) {
			throw new Error("This verification is complete: a re-call named different groups. Re-run the review to verify a different consolidation.");
		}
		return run.verify.result;
	}
	if (run.verify.state === "partial" && run.verify.inputHash !== inputHash) {
		throw new Error("This verification is partial: a previous call named different groups. Re-call deep_review_verify with the same groups and dropped findings to finish the pending verifier runs.");
	}
	const { signal, budget } = callSignal(run, exec, settings);
	if (run.verify.state === "none") {
		const lanes = applicableLanes(settings, targetHasDiff);
		const validated = validateVerificationInput(input, run.rawFindings, settings, lanes, targetHasDiff);
		if (!validated.ok) throw new Error(validated.error);
		run.verify.inputHash = inputHash;
		run.verify.assessments = validated.assessments;
		run.verify.lanes = lanes;
		run.verify.dropped = input.dropped;
		// The audit state describes the roster that produced THIS consolidation:
		// sampled once here and stored, so a scan re-call that heals a reviewer
		// after consolidation began can never make the shipped disclosure claim
		// an audit over findings the verification never saw.
		run.verify.simplificationAudit = simplificationAuditState(run.roster, settings);
		run.verify.state = "partial";
	}

	const lanes = run.verify.lanes;
	const assessments = run.verify.assessments;
	const defectGroups = assessments.filter((group) => group.kind === "defect");
	// The two-stage engagement gate: the flag opts in, but the phase split
	// engages only inside the measured envelope (see TWO_STAGE_* above).
	// Decided ONCE per run and stored — a re-call must split identically or
	// the input-hash guard's "same groups" contract breaks; frozen settings
	// make the width stable and the assessments are immutable once validated.
	const stage2Engaged = settings.twoStageVerify === true
		&& settings.concurrency <= TWO_STAGE_MAX_WIDTH
		&& defectGroups.length >= TWO_STAGE_MIN_DEFECT_GROUPS;
	if (run.verify.stage2 === undefined) {
		const declinedReason = settings.twoStageVerify && !stage2Engaged
			? (settings.concurrency > TWO_STAGE_MAX_WIDTH
				? `fleet width ${settings.concurrency} exceeds the ${TWO_STAGE_MAX_WIDTH}-worker maximum`
				: `${defectGroups.length} defect groups is below the ${TWO_STAGE_MIN_DEFECT_GROUPS} minimum`)
			: undefined;
		run.verify.stage2 = { engaged: stage2Engaged, skipped: 0, defectGroups: defectGroups.length, declinedReason };
		if (declinedReason) deps.logger?.info?.(`review: two-stage verify not engaged (${declinedReason}); single-pool verification`);
	}
	const stage1Lanes = stage2Engaged ? lanes.filter((lane) => lane.phase !== 2) : lanes;
	const stage2Lanes = stage2Engaged ? lanes.filter((lane) => lane.phase === 2) : [];
	// One (lane, chunk) = one verifier run, keyed by stable unit ids so a partial
	// re-call re-runs only the failed units. groupsForLane (shared with the
	// plannedRuns mirror in consolidate.js) routes each lane to its groups:
	// defect lanes over defect groups, the simplifier over simplification
	// groups, provenance over all kinds on diff targets. Engaged two-stage
	// plans only the phase-1 lanes here — the interlude plans phase 2 after
	// the gating stage settles. The guard stays the planning backstop
	// (reachable on any re-call whose units were never built — a crash between
	// state=partial and planning must not dead the run on a TypeError), not
	// just a first-call marker.
	if (!run.verify.units) {
		run.verify.units = new Map();
		for (const lane of stage1Lanes) {
			const laneGroups = groupsForLane(lane, assessments, targetHasDiff);
			if (laneGroups.length === 0) continue;
			const configured = settings.lanes[lane.id];
			const runs = planLaneRuns(lane.id, laneGroups, { chunkSize: configured?.chunkSize ?? lane.chunkSize, seed: run.seed });
			runs.forEach((unit, index) => {
				run.verify.units.set(`${lane.id}#${index + 1}`, { lane, ...unit, verifyPhase: 1, state: "pending" });
			});
		}
	}
	const laneResults = run.laneResults;
	const defectCount = defectGroups.length;
	const simplificationCount = assessments.length - defectCount;
	// Lead with the ratio (0/N) so the stage carries its run meter from the
	// first frame, exactly like Scan; the group count stays in the lines below.
	run.progress?.setPhase("Verify", verifyProgressLine(run));
	run.progress?.line(`Defects: ${defectCount} · Simplifications: ${simplificationCount} · Dropped: ${run.verify.dropped.length}`);
	run.progress?.line(`Lanes: ${lanes.map((lane) => lane.id).join(", ")}`);
	if (stage2Engaged) {
		run.progress?.line(`Two-stage verify: gating lanes first · ${defectCount} defect groups`);
	} else if (settings.twoStageVerify) {
		run.progress?.line(`Two-stage verify: not engaged (${run.verify.stage2.declinedReason ?? "outside the engagement gate"})`);
	}

	// One verifier unit's body, shared by both pools: prompt build (steering
	// re-read at build time, so a mid-call user message reaches units whose
	// prompt builds after it), the attempt loop with the per-unit retry, and
	// the accounting discipline (succeeded only after every assigned ref is
	// accounted; an omission marks the unit failed so a re-call retries it).
	const runUnit = async (unit) => {
		if (signal.aborted) return;
		run.progress?.line(`${verifierLabel(unit)} started`);
		const prompt = buildVerifierPrompt({
			lane: unit.lane,
			reports: unit.reports,
			targetDescription: run.targetLabel,
			modeFocus: run.modePrompt,
			steering: run.ledger.block(),
			promptOptions: run.promptOptions,
			chunkIndex: unit.chunkIndex,
			chunkCount: unit.chunkCount,
		});
		let result = { ok: false, reason: "not attempted" };
		for (let attempt = 0; attempt <= settings.verifierRetries && !result.ok; attempt++) {
			if (signal.aborted) break;
			if (attempt > 0) {
				await pauseBeforeRetry({ run, signal, settings, attempt, retries: settings.verifierRetries, label: verifierLabel(unit), timedOut: result.timedOut === true });
				if (signal.aborted) break;
			}
			result = await runAgent({
				ctx: deps.ctx,
				settings,
				kind: "verifier",
				label: `deep verify [${unit.lane.id}] ${unit.chunkIndex}/${unit.chunkCount}`,
				prompt,
				persona: unit.lane.persona,
				outputSchema: verifierSchema(unit.lane.id),
				parent: run.agent,
				signal,
				logger: deps.logger,
				guardProfile: unit.lane.guard,
				options: settings.lanes[unit.lane.id]?.agentOptions,
			});
		}
		if (!result.ok) {
			unit.state = "failed";
			unit.error = result.reason;
			unit.containment = result.containment;
			run.progress?.line(`Failed: ${verifierLabel(unit)} · ${result.reason}`);
			run.progress?.setPhase("Verify", verifyProgressLine(run));
			return;
		}
		unit.error = undefined;
		unit.containment = result.containment;
		// Accounting: every ref the unit was assigned must appear in its results.
		// Succeeded only after the accounting loop: a mid-accounting throw must
		// leave the unit pended, not falsely succeeded.
		const seen = new Set();
		const outcomes = [];
		for (const raw of Array.isArray(result.structured?.results) ? result.structured.results : []) {
			const groupId = unit.refMap.get(raw?.ref);
			if (!groupId) continue;
			seen.add(raw.ref);
			const normalized = normalizeLaneResult(raw, unit.lane.id);
			outcomes.push(normalized);
			setLaneResult(run, groupId, unit.lane, normalized);
		}
		for (const [ref, groupId] of unit.refMap) {
			if (!seen.has(ref)) setLaneResult(run, groupId, unit.lane, "unassessed");
		}
		// A unit that did not return every assigned ref failed: a permanently
		// "unassessed" row withholds the finding forever, and only a failed unit
		// is retried by a re-call.
		if (seen.size < unit.refMap.size) {
			unit.state = "failed";
			unit.error = `omitted ${unit.refMap.size - seen.size} of ${unit.refMap.size} assigned reports`;
			run.progress?.line(`Failed: ${verifierLabel(unit)} · ${unit.error}`);
			run.progress?.setPhase("Verify", verifyProgressLine(run));
			return;
		}
		unit.state = "succeeded";
		run.progress?.line(`Done: ${verifierLabel(unit)}${outcomes.length > 0 ? ` · ${unitOutcomeSummary(outcomes)}` : ""}`);
		run.progress?.setPhase("Verify", verifyProgressLine(run));
	};

	// One shared run-pool mapping over the given units, plus the post-passes:
	// a callback throw becomes a dropped {ok:false} value — surface it as a failed
	// verifier with its diagnostic instead of a silent "pending" entry — and
	// the scan's budget rewrite, verbatim: a spent verify call is what its
	// "verifier was cancelled" unit errors mean, and the unit failure is where
	// the reader looks (the rendered per-finding unverified reasons).
	async function runPool(units) {
		const settledValues = await run.pool.map(units, (unit) => (unit.lane.guard === "executing" ? "executing" : "static"), { perGroup: { executing: EXECUTING_CONCURRENCY_CAP } }, runUnit);
		for (let i = 0; i < units.length; i++) {
			const value = settledValues[i];
			if (value && value.ok === false && units[i].state !== "succeeded") {
				units[i].state = "failed";
				units[i].error = value.reason;
			}
		}
		if (budgetSpent(budget, exec, run)) {
			for (const unit of units) {
				if (unit.state === "failed") unit.error = budgetCancellation(unit.error);
			}
			const pending = [...run.verify.units.values()].filter((unit) => unit.state !== "succeeded").length;
			run.progress?.warn(`Verify budget spent · ${pending} run${pending === 1 ? "" : "s"} pending`);
		}
	}

	// The citation gate over one stage's cited lanes: cited stances without a
	// verifiable citation demote. Stage 1 gates skeptic, provenance and the
	// simplifier BEFORE the interlude (settlement reads the provenance stance,
	// which is only trustworthy once gated); stage 2 gates consistency after
	// its pool. The union over both stages is exactly the single pass the
	// single-pool path runs.
	async function gateCited(selectedLanes) {
		for (const [groupId, rows] of laneResults) {
			for (const lane of selectedLanes) {
				if (!lane.cited) continue;
				const gated = await gateStance(run.cwd, rows[lane.id], lane.cited);
				if (gated) rows[lane.id] = { ...rows[lane.id], outcome: gated.outcome, citationNote: gated.note };
			}
		}
	}

	// Phase 1: the gates, the provenance filter, the simplifier. Not engaged,
	// this is every lane — today's exact single-pool path.
	await runPool([...run.verify.units.values()].filter((unit) => unit.verifyPhase === 1 && unit.state !== "succeeded"));
	await gateCited(stage1Lanes);

	// The interlude — UNCONDITIONAL: not engaged it settles nothing and plans
	// zero phase-2 units, but it ALWAYS sets stage2Planned (as its last
	// write), so the completion guard stays exact on the default path and a
	// between-stages budget cut discloses honest pendingRuns. Engaged, the
	// settle predicate runs over the gate-1-gated rows — the citation gate
	// MUST precede settlement, because a provenance dismissal is only
	// trustworthy once gateStance has verified or demoted it — and phase-2
	// units are planned over the surviving defect groups only.
	if (!run.verify.stage2Planned) {
		if (stage2Engaged) {
			const unitsByGroup = new Map();
			for (const unit of run.verify.units.values()) {
				if (unit.verifyPhase !== 1) continue;
				for (const groupId of unit.refMap.values()) {
					if (!unitsByGroup.has(groupId)) unitsByGroup.set(groupId, []);
					unitsByGroup.get(groupId).push(unit);
				}
			}
			const settled = computeSettledRefuted({ assessments, laneResults, unitsByGroup, targetHasDiff });
			for (const lane of stage2Lanes) {
				const laneGroups = groupsForLane(lane, assessments.filter((group) => !settled.has(group.groupId)), targetHasDiff);
				if (laneGroups.length === 0) continue;
				const configured = settings.lanes[lane.id];
				const runs = planLaneRuns(lane.id, laneGroups, { chunkSize: configured?.chunkSize ?? lane.chunkSize, seed: run.seed });
				runs.forEach((unit, index) => {
					run.verify.units.set(`${lane.id}#${index + 1}`, { lane, ...unit, verifyPhase: 2, state: "pending" });
				});
			}
			// Settlement is monotone for the run's lifetime: retries touch only
			// failed units, and a settled group's covering units all succeeded
			// (their rows are final), so the set computed here cannot be
			// invalidated. A group that becomes settleable only after a re-call
			// retry still runs its already-planned phase-2 units — wasted work,
			// never a wrong byte: advisory results for refuted groups render
			// nowhere (the renderer contract in aggregate.js).
			run.verify.stage2.skipped = settled.size;
		}
		run.verify.stage2Planned = true;
		if (stage2Engaged) {
			const phase2Count = [...run.verify.units.values()].filter((unit) => unit.verifyPhase === 2).length;
			run.progress?.line(`Verify · phase 1 settled ${run.verify.stage2.skipped}/${defectGroups.length} defect groups · phase 2 planned ${phase2Count} run${phase2Count === 1 ? "" : "s"}`);
			// The newly planned runs grow the denominator: refresh the ratio now
			// so the meter does not sit at 100% (phase 1 complete) until the
			// first phase-2 unit lands.
			if (phase2Count > 0) run.progress?.setPhase("Verify", verifyProgressLine(run));
		}
	}

	// Phase 2: the advisory and corroborating lanes over the surviving defect
	// groups — behind the budget-aware entry. When the remaining call budget
	// cannot plausibly finish even one verifier unit, do not START phase 2:
	// the units stay planned-and-pending and the partial return's re-call
	// advice finishes them under a fresh budget. Starting units the budget
	// will cancel mid-run spends their input tokens twice (one such
	// cancellation re-spend exceeds the whole phase's max saving). The re-call
	// proceeds naturally — a fresh budget leaves the remaining budget above
	// the limit whenever it was sized sanely (it scales to at least
	// (1 + retries) × the worker timeouts).
	const stage2Units = [...run.verify.units.values()].filter((unit) => unit.verifyPhase === 2 && unit.state !== "succeeded");
	const stage2RemainingMs = settings.callBudgetMs - (Date.now() - callStartedAt);
	if (stage2Units.length > 0 && stage2RemainingMs >= settings.verifierTimeoutMs) {
		run.progress?.line(`Verify · phase 2 started · ${stage2Units.length} run${stage2Units.length === 1 ? "" : "s"}`);
		await runPool(stage2Units);
		await gateCited(stage2Lanes);
	} else if (stage2Units.length > 0) {
		run.progress?.warn(`Phase 2 deferred · ${stage2Units.length} advisory run${stage2Units.length === 1 ? "" : "s"} pending`);
	}

	const moderated = moderate({ assessments, laneResults, hasDiff: targetHasDiff });
	const classified = classify(moderated, run.aggressive);
	// The settled-refutable telemetry: how many defect groups the moderator's
	// own refutation classes (refutationClass — the SAME branch order
	// moderateGroup applies) had already settled — a provenance dismissal or
	// both gating lanes negative. Those are the groups whose advisory-lane
	// verification (consistency, impact, fix-auditor) produced nothing the
	// report renders, since advisory fields render only in the lane-verdict
	// table of reported findings. Surfaced through the logger and /review
	// status, never the render; the completing call's value is the meaningful
	// one (earlier calls' rows are still filling in). This is the field
	// measurement any deeper verify-side scheduling work is judged against.
	// Distinct from run.verify.stage2.skipped above: this counts STANCE-settled
	// groups regardless of unit states, that one counts groups whose phase-2
	// units were actually never planned (unit-state-gated) — they diverge
	// exactly when a phase-1 unit wrote a real row and then failed the
	// omission check.
	const settledTelemetryCount = defectGroups.filter((group) => {
		const cls = refutationClass(group, laneResults.get(group.groupId) ?? {}, targetHasDiff);
		return cls === "dismissal" || cls === "both-negative";
	}).length;
	run.verify.settledTelemetry = { settled: settledTelemetryCount, defectGroups: defectGroups.length };
	// The post-pool snapshot is bookkeeping: a spent budget must not reject the
	// call after the verification ran — the contract returns what is pending.
	const treeAfter = await snapshotTree(deps.ctx, run.cwd, bookkeepingSignal(exec, run));
	const tree = treeDiff(run.scan.treeBefore, treeAfter);
	const pendingUnits = [...run.verify.units.values()].filter((unit) => unit.state !== "succeeded").length;
	// Computed once for the render and the structured value so the two cannot
	// drift; the value omits the key when undefined (see the scan value).
	const containment = containmentWarning([...run.verify.units.values()]);
	const counts = verificationCounts(classified);
	if (pendingUnits === 0) {
		run.progress?.line(`Verify complete · ${counts.reportable} reported · ${counts.withheld} withheld · ${counts.dismissed} dismissed · ${counts.simplifications} simplifications`);
		run.progress?.setPhase("Report", "writing the verified findings");
	} else {
		run.progress?.warn(`Verification incomplete · ${pendingUnits} run${pendingUnits === 1 ? "" : "s"} pending`);
		run.progress?.setPhase("Verify", verifyProgressLine(run));
	}
	if (tree.checked && tree.changed.length > 0) {
		run.progress?.warn(`Working tree changed during review · ${tree.changed.slice(0, 5).join(", ")}${tree.changed.length > 5 ? ` and ${tree.changed.length - 5} more` : ""}`);
	}
	if (containment !== undefined) run.progress?.warn(containment);

	const markdown = renderFindings({
		reportable: classified.reportable,
		withheld: classified.withheld,
		dismissed: classified.dismissed,
		simplifications: classified.simplifications,
		aggressive: run.aggressive,
		// Sampled once at the first verify call (the roster that produced the
		// consolidation) and stored on the run: the shipped disclosure describes
		// the scope this verification covers, whatever a later scan re-call
		// healed.
		simplificationAudit: run.verify.simplificationAudit,
		tree,
		coverage: run.coverage,
		steering: run.ledger.summary(),
		dropped: run.verify.dropped,
		// A partial verification must name its own state in the rendered text:
		// the structured pendingRuns/budgetSpent fields never reach the
		// orchestrator (the render is the output), so without this line a
		// budget-cut verify call reads as a verdict instead of an unfinished
		// one.
		pending: pendingUnits > 0 ? { units: pendingUnits, budgetMs: budgetSpent(budget, exec, run) ? settings.callBudgetMs : undefined } : undefined,
		containmentWarning: containment,
		sideEffects: [...run.sideEffects],
	});
	const value = {
		assessed: moderated.map((finding) => ({
			id: finding.groupId,
			outcome: finding.outcome,
			priority: finding.priority,
			location: `\`${finding.claims[0]?.file ?? "?"}${finding.claims[0]?.line ? `:${finding.claims[0].line}` : ""}\``,
		})),
		laneRuns: run.verify.units.size,
		pendingRuns: pendingUnits,
		// Two-stage only: how many defect groups' advisory-lane units were
		// never planned because the gating stage settled them. Absent on the
		// single-pool path (the lossless-JSON rule: omit, never undefined).
		...(run.verify.stage2?.engaged ? { settledRefuted: run.verify.stage2.skipped } : {}),
		budgetSpent: budgetSpent(budget, exec, run),
		callBudgetMs: settings.callBudgetMs,
		// Same lossless-JSON rule as the scan value: omit the key, never
		// assign undefined.
		...(containment !== undefined ? { containmentWarning: containment } : {}),
		treeChecked: tree.checked,
		treeChanged: tree.changed,
		findingsMarkdown: markdown,
	};
	run.verify.classified = classified;
	// Persist the verify result BEFORE the completion state, so the invariant
	// "state complete ⇒ result stored" is unconditional (the same run-level
	// discipline the unit accounting keeps: succeeded only after the loop). A
	// throw between state and result would leave the run permanently "complete"
	// with no result — the idempotent early-return would answer undefined, and
	// no re-call could ever recover it. A partial result is never returned
	// idempotently (every re-call recomputes), so the store stays conditional.
	// The stage2Planned conjunct is what makes the guard exact under two-stage:
	// phase-2 units that were planned-and-pending by the budget-aware entry
	// (or by a between-pools cut) count in pendingUnits, and the flag proves
	// the interlude ran — so "nothing pending" can never mean "phase 2 never
	// got its chance". Flag-off the interlude set the flag on call 1, so this
	// reduces to today's condition.
	if (run.verify.stage2Planned && pendingUnits === 0) {
		deps.logger?.info?.(`review: verify settled-refutable ${settledTelemetryCount}/${defectGroups.length} defect groups (advisory-lane results those groups render nowhere)`);
		run.verify.result = value;
		// A mid-pipeline release marker must not outlive a later completion.
		run.incomplete = undefined;
		run.verify.state = "complete";
	}
	return value;
}

/** Store one lane result for one group. */
function setLaneResult(run, groupId, lane, result) {
	if (!run.laneResults.has(groupId)) run.laneResults.set(groupId, {});
	run.laneResults.get(groupId)[lane.id] = result;
}

/** Cap one lane result's free-text fields to the run record. */
function normalizeLaneResult(raw, laneId) {
	const outcomes = LANE_OUTCOMES[laneId] ?? ["unclear"];
	const normalized = {
		outcome: outcomes.includes(raw?.outcome) ? raw.outcome : "unclear",
		notes: cap(raw?.notes, 1500) ?? "",
		whatWouldChangeMyMind: cap(raw?.whatWouldChangeMyMind, 500),
		evidence: (Array.isArray(raw?.evidence) ? raw.evidence : []).slice(0, 8).map((item) => ({
			file: cap(item?.file, 300),
			line: typeof item?.line === "number" ? item.line : undefined,
			quote: cap(item?.quote, 300),
		})),
	};
	if (laneId === "reproducer") {
		normalized.method = raw?.method === "executed" ? "executed" : "none";
		normalized.exercisedScenario = cap(raw?.exercisedScenario, 500);
		normalized.reproduction = cap(raw?.reproduction, 2000);
	}
	if (laneId === "impact") {
		normalized.priority = ["P0", "P1", "P2", "P3"].includes(raw?.priority) ? raw.priority : undefined;
		normalized.blastRadius = ["local", "module", "system", "user-data"].includes(raw?.blastRadius) ? raw.blastRadius : undefined;
	}
	if (laneId === "fix-auditor") {
		normalized.fixVerdict = ["sound", "flawed", "absent"].includes(raw?.fixVerdict) ? raw.fixVerdict : "absent";
		normalized.problems = (Array.isArray(raw?.problems) ? raw.problems : []).slice(0, 8).map((problem) => cap(problem, 500)).filter(Boolean);
		normalized.revisedSuggestion = cap(raw?.revisedSuggestion, 1000);
	}
	return normalized;
}
