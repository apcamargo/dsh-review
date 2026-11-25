/**
 * The moderator: deterministic aggregation of the lane stances into one verdict
 * per consolidated finding. The plugin arbitrates, never the orchestrator and
 * never a lane.
 *
 * Refutation of a defect via the gating lanes needs two independent dimensions to agree:
 * both gating lanes negative, or one negative plus a cited corroboration (the
 * consistency lane proving the change follows the very pattern the claim says
 * it violates). A single negative with an `unclear` or `untestable` partner is
 * `inconclusive`; a mixed positive/negative is `contested`.
 *
 * A simplification group is the exception: the simplifier lane is its single
 * gate — one negative (`behavior-change`/`not-simpler`) refutes, `simpler`
 * confirms as a single-lane audit.
 *
 * The provenance lane is a filter, not a corroboration: a citation-verified
 * `pre-existing`/`intentional` stance dismisses the finding regardless of gate
 * status (a broken or never-assessed gating lane included), and the dismissal
 * always renders with its cited reason in the Dismissed section. The citation
 * gate verifies the stance against the current tree (no git blame), so it
 * proves the cited code exists, not the pre-change state.
 *
 * A gating lane that failed leaves the finding `unverified` unless the
 * provenance filter dismissed it — never silently reported or dropped.
 *
 * @module @apcamargo/dsh-review/fleet/aggregate
 */

import { LANES } from "./lanes.js";
import { PRIORITY_ENUM } from "./schemas.js";
import { REPORT_SECTIONS, normalizeReportText } from "../prompts.js";

export const PRIORITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });

/** Highest reviewer priority of a group (lowest rank), or P2 when none. */
function fallbackPriority(reviewerPriorities) {
	let best;
	for (const priority of reviewerPriorities) {
		if (PRIORITY_RANK[priority] === undefined) continue;
		if (best === undefined || PRIORITY_RANK[priority] < PRIORITY_RANK[best]) best = priority;
	}
	return best ?? "P2";
}

export const CONFIDENCE_RANK = Object.freeze({ high: 0, medium: 1, low: 2 });

/** Most conservative (lowest) reviewer confidence of a group, mirroring the
 * most-severe-priority convention: a merged group is held to the weakest
 * confidence any of its claims carried. Undefined when none. */
function fallbackConfidence(reviewerConfidences) {
	let worst;
	for (const confidence of reviewerConfidences) {
		if (CONFIDENCE_RANK[confidence] === undefined) continue;
		if (worst === undefined || CONFIDENCE_RANK[confidence] > CONFIDENCE_RANK[worst]) worst = confidence;
	}
	return worst;
}

const isWork = (result) => result !== undefined && result !== "failed" && result !== "unassessed";
const isBroken = (result) => result === "failed" || result === "unassessed";

/**
 * The provenance filter's dismissal: a citation-verified pre-existing or
 * intentional stance refutes regardless of gate status, rendering with its
 * cited reason. Shared by both moderation branches, so the promised
 * defect/simplification parity of the filter cannot drift.
 * @returns the dismissal reasons, or undefined when the gates decide.
 */
const provDismissReasons = (provenance) =>
	isWork(provenance) && (provenance.outcome === "pre-existing" || provenance.outcome === "intentional")
		? [`${provenance.outcome} (${provenance.citationNote ?? "cited"})`]
		: undefined;

/**
 * One lane's rendered verdict row: `${laneId}: ${status}` — "not run" (no
 * result), "failed"/"unassessed" (the sentinels), else the lane's outcome
 * plus its citation note and, impact lane only, its blast radius. Shared by
 * both moderation branches so the row rendering cannot drift.
 */
const laneRow = (rows, laneId) => {
	const configured = rows[laneId];
	let status;
	if (configured === undefined) status = "not run";
	else if (configured === "failed") status = "failed";
	else if (configured === "unassessed") status = "unassessed";
	else {
		status = configured.outcome;
		if (configured.citationNote) status += ` (${configured.citationNote})`;
		if (laneId === "impact") status += configured.blastRadius ? ` (${configured.blastRadius})` : "";
	}
	return `${laneId}: ${status}`;
};

/** How many cited precedents render before a "+N more" count. */
const CONSISTENCY_PRECEDENT_CAP = 3;

/**
 * The consistency lane's cited locations, capped: one cited location when a
 * single item grounds the stance (a stated convention needs one), the list
 * that shows the recurrence when several do. Rendered beside the note so the
 * report shows what the stance rests on, not just its head noun.
 */
function precedentsBlock(evidence) {
	const cited = (evidence ?? []).filter((item) => item?.file);
	if (cited.length === 0) return "";
	const shown = cited
		.slice(0, CONSISTENCY_PRECEDENT_CAP)
		.map((item) => `\`${item.file}${item.line ? `:${item.line}` : ""}\``)
		.join(", ");
	const more = cited.length > CONSISTENCY_PRECEDENT_CAP ? ` +${cited.length - CONSISTENCY_PRECEDENT_CAP} more` : "";
	return ` (${cited.length === 1 ? "precedent" : "precedents"}: ${shown}${more})`;
}

/**
 * Moderate one simplification group from its lane results (citation gate
 * already applied). The simplifier lane is the single gate for its kind —
 * defects keep the two-independent-dimensions rule, but a simplification is
 * advisory content whose refutation needs only one negative (the asymmetry
 * points the safe way). The provenance filter outranks the gate exactly as it
 * does for defects: a citation-verified pre-existing or intentional stance
 * dismisses the finding regardless of the simplifier's verdict.
 * @returns the full moderated shape (with `kind: "simplification"`).
 */
function moderateSimplificationGroup(group, rows, hasDiff) {
	const simplifier = rows.simplifier;
	const provenance = hasDiff ? rows.provenance : undefined;
	const dismissal = provDismissReasons(provenance);

	let outcome;
	let reasons = [];
	if (dismissal) {
		outcome = "refuted";
		reasons = dismissal;
	} else if (simplifier === undefined || isBroken(simplifier)) {
		outcome = "unverified";
		reasons = ["simplifier lane failed or did not assess this finding"];
	} else if (simplifier.outcome === "behavior-change") {
		outcome = "refuted";
		reasons = [`simplifier: ${simplifier.notes || "the proposal would change behavior"}`];
	} else if (simplifier.outcome === "not-simpler") {
		outcome = "refuted";
		reasons = [`simplifier: ${simplifier.notes || "the proposal does not simplify the code"}`];
	} else if (simplifier.outcome === "simpler") {
		outcome = "confirmed";
	} else {
		outcome = "inconclusive";
	}

	// One lane audited this: say so. The label describes what the lanes DID
	// (like "reproduced (executed)"), never an outcome assertion — a citation
	// gate proves a quote exists, not that behavior is preserved.
	const strength = outcome === "confirmed" ? "single-lane audit: no behavior change found" : undefined;

	// Priority: the reviewers' (the impact lane does not run for
	// simplifications); the lens is told to prefer P3/P2.
	const priority = fallbackPriority(group.reviewerPriorities);

	// Fix: the proposal IS the simplification; the simplifier's audit note
	// replaces the defect fix audit (the fix-auditor does not run here).
	const proposedFix = group.claims.map((claim) => claim.fixes[0]).filter(Boolean)[0];
	let fix;
	let fixNote;
	if (outcome === "confirmed") {
		fix = proposedFix;
		fixNote = `audited by the simplifier lane${simplifier?.citationNote ? ` (${simplifier.citationNote})` : ""}`;
	}

	const laneIds = hasDiff ? ["simplifier", "provenance"] : ["simplifier"];
	const laneRows = laneIds.map((laneId) => laneRow(rows, laneId));

	return {
		groupId: group.groupId,
		kind: "simplification",
		claims: group.claims,
		reviewerClaims: group.reviewerClaims,
		outcome,
		strength,
		priority,
		confidence: fallbackConfidence(group.reviewerConfidences),
		priorityWas: undefined,
		fix,
		fixNote,
		consistencyNote: undefined,
		laneRows,
		reasons: reasons.filter(Boolean),
		impact: undefined,
	};
}

/**
 * The moderator's gate stance for one defect group's rows: the gating-lane
 * predicates, the consistency corroboration, and the provenance dismissal,
 * computed exactly once and shared by moderateGroup and refutationClass so
 * the two cannot drift. Branch ORDER is not encoded here — both consumers
 * apply it themselves (moderateGroup below; refutationClass mirrors it).
 */
function defectGateStance(rows, hasDiff) {
	const repro = rows.reproducer;
	const skept = rows.skeptic;
	const consistency = rows.consistency;
	const provenance = hasDiff ? rows.provenance : undefined;
	const reproPos = isWork(repro) && repro.outcome === "reproduced" && repro.method === "executed";
	const skeptPos = isWork(skept) && skept.outcome === "reachable";
	const reproNeg = isWork(repro) && repro.outcome === "not-reproduced" && repro.method === "executed" && !!repro.exercisedScenario;
	const skeptNeg = isWork(skept) && skept.outcome === "unreachable";
	// A cited "consistent" stance corroborates refutation only (lanes.js): a
	// positive "inconsistent" stance is a strength note, never a set member.
	const consNeg = isWork(consistency) && consistency.outcome === "consistent";
	// A gating lane that never ran (a failed unit never set a result) counts as
	// broken too: a finding the reproducer or skeptic did not assess is unverified.
	const gateFailed = isBroken(repro) || isBroken(skept) || repro === undefined || skept === undefined;
	const positives = (reproPos ? 1 : 0) + (skeptPos ? 1 : 0);
	const negatives = (reproNeg ? 1 : 0) + (skeptNeg ? 1 : 0);
	const dismissal = provDismissReasons(provenance);
	return { repro, skept, consistency, provenance, reproPos, skeptPos, reproNeg, skeptNeg, consNeg, gateFailed, positives, negatives, dismissal };
}

/**
 * Which moderator branch refutes one defect group, judged from its current
 * lane rows: `"dismissal"` (a citation-verified provenance pre-existing/
 * intentional stance), `"both-negative"` (an executed reproducer negative
 * beside a traced skeptic unreachable), or `"corroboration"` (exactly one
 * negative plus the consistency lane's cited "consistent" corroboration).
 * Undefined when the group is not refuted (confirmed, contested,
 * inconclusive, unverified) or is not a defect group. The branch order
 * mirrors moderateGroup's exactly; both read the same extracted gate stance,
 * so the verify telemetry's settled-refutable count (tools.js) — and any
 * future verify-side advisory-lane skip — is judged by the moderator's own
 * logic, never a reimplemented predicate.
 */
export function refutationClass(group, rows, hasDiff) {
	if (group?.kind !== "defect") return undefined;
	const stance = defectGateStance(rows, hasDiff);
	if (stance.dismissal) return "dismissal";
	if (stance.gateFailed) return undefined;
	if (stance.reproNeg && stance.skeptNeg) return "both-negative";
	if (stance.negatives === 1 && stance.positives === 0 && stance.consNeg) return "corroboration";
	return undefined;
}

/**
 * Moderate one group from its lane results (citation gate already applied).
 * The provenance filter outranks gateFailed: a citation-verified
 * pre-existing/intentional stance dismisses the finding even when a gating
 * lane failed or never assessed it.
 * @returns `{ groupId, kind, outcome, strength, priority, priorityWas, fix, fixNote, consistencyNote, laneRows, claims, reasons }`.
 */
export function moderateGroup(group, rows, hasDiff) {
	if (group.kind === "simplification") return moderateSimplificationGroup(group, rows, hasDiff);
	const { repro, skept, consistency, provenance, reproPos, skeptPos, reproNeg, skeptNeg, consNeg, gateFailed, positives, negatives, dismissal } = defectGateStance(rows, hasDiff);
	const impact = rows.impact;
	const fixAudit = rows["fix-auditor"];

	let outcome;
	let reasons = [];
	if (dismissal) {
		outcome = "refuted";
		reasons = dismissal;
	} else if (gateFailed) {
		outcome = "unverified";
		// A never-ran lane (a failed verifier unit leaves the row undefined)
		// counts as broken too — name it, or the reason renders with an empty
		// lane list.
		const broken = [(repro === undefined || isBroken(repro)) ? "reproducer" : null, (skept === undefined || isBroken(skept)) ? "skeptic" : null].filter(Boolean);
		reasons = [`${broken.join(" and ")} lane${broken.length === 1 ? "" : "s"} failed or did not assess this finding`];
	} else if (reproNeg && skeptNeg) {
		outcome = "refuted";
		// Notes are normalized to "" post-cap, so `||` (not `??`) reaches the
		// fallback text when a lane left its notes empty.
		reasons = [`reproducer: ${repro.notes || "not reproduced"}`, `skeptic: ${skept.notes || "unreachable"}`];
	} else if (negatives === 1 && positives === 0 && consNeg) {
		outcome = "refuted";
		reasons = [`${reproNeg ? "reproducer" : "skeptic"} negative; consistency: ${consistency.notes || "matches the codebase"}`];
	} else if (positives > 0 && negatives > 0) {
		outcome = "contested";
	} else if (positives > 0) {
		outcome = "confirmed";
	} else {
		outcome = "inconclusive";
	}

	let strength;
	if (reproPos && skeptPos) strength = "reproduced and traced";
	else if (reproPos) strength = "reproduced (executed)";
	else if (skeptPos) strength = "traced (reachable)";

	// Priority: the impact lane's own severity wins; the reviewers' highest is
	// the fallback. `negligible` caps at P3.
	const impactPriority = isWork(impact) && PRIORITY_ENUM.includes(impact.priority) ? impact.priority : undefined;
	const reviewerPriority = fallbackPriority(group.reviewerPriorities);
	let priority = impactPriority ?? reviewerPriority;
	if (isWork(impact) && impact.outcome === "negligible") priority = "P3";
	const priorityWas = impactPriority && impactPriority !== reviewerPriority ? reviewerPriority : undefined;

	// Fix: the fix-auditor's verdict decides what the report shows.
	let fix;
	let fixNote;
	const proposedFix = group.claims.map((claim) => claim.fixes[0]).filter(Boolean)[0];
	if (isWork(fixAudit)) {
		if (fixAudit.fixVerdict === "sound") {
			fix = proposedFix;
			fixNote = "audited sound";
		} else if (fixAudit.fixVerdict === "flawed") {
			if (fixAudit.revisedSuggestion?.trim()) {
				fix = fixAudit.revisedSuggestion.trim();
				fixNote = `auditor revised the proposed fix${fixAudit.problems?.length ? `; problems: ${fixAudit.problems.join("; ")}` : ""}`;
			} else {
				fixNote = `fix needs design${fixAudit.problems?.length ? `; problems: ${fixAudit.problems.join("; ")}` : ""}`;
			}
		} else {
			fixNote = "no fix proposed";
		}
	} else if (isBroken(fixAudit)) {
		fix = proposedFix;
		fixNote = "fix unaudited (the fix-auditor lane failed)";
	} else if (proposedFix) {
		fix = proposedFix;
		fixNote = "not audited (fix-auditor lane not run)";
	}

	// The consistency lane's cited verdict becomes a note, never a decision;
	// the cited precedents ride along (up to three, then a count) so the
	// recurrence — or the single stated-convention citation — the stance rests
	// on is visible.
	let consistencyNote;
	if (isWork(consistency) && consistency.outcome === "inconsistent") {
		consistencyNote = `departs from a codebase convention${precedentsBlock(consistency.evidence)}${consistency.citationNote ? ` — ${consistency.citationNote}` : ""}`;
	} else if (isWork(consistency) && consistency.outcome === "consistent") {
		consistencyNote = `matches a codebase convention${precedentsBlock(consistency.evidence)}${consistency.citationNote ? ` — ${consistency.citationNote}` : ""}`;
	}

	// Defect findings render only the defect lanes: the simplifier never runs
	// on a defect group, so a "simplifier: not run" row would be noise, and the
	// provenance row is diff-only (as before).
	const laneRows = Object.values(LANES)
		.filter((lane) => lane.id !== "provenance" || hasDiff)
		.filter((lane) => lane.id !== "simplifier")
		.map((lane) => laneRow(rows, lane.id));

	return {
		groupId: group.groupId,
		kind: "defect",
		claims: group.claims,
		reviewerClaims: group.reviewerClaims,
		outcome,
		strength,
		priority,
		// The reviewers' most conservative confidence, for the report's bold
		// finding line. Moderation happens after the lanes ran, so this never
		// reaches a lane's input.
		confidence: fallbackConfidence(group.reviewerConfidences),
		priorityWas,
		fix,
		fixNote,
		consistencyNote,
		laneRows,
		reasons: reasons.filter(Boolean),
		impact: isWork(impact) ? { priority: impact.priority, blastRadius: impact.blastRadius, notes: impact.notes } : undefined,
	};
}

/** Moderate every group. */
export function moderate({ assessments, laneResults, hasDiff }) {
	return assessments.map((group) => moderateGroup(group, laneResults.get(group.groupId) ?? {}, hasDiff));
}

const WITHHELD_OUTCOMES = ["contested", "inconclusive", "unverified"];

/**
 * Apply the final filter, kind-first. Default deep mode reports only confirmed
 * findings; `--aggressive` also reports the unproven ones as low-confidence
 * suspicions. Simplification groups never enter the defect lists: confirmed
 * ones (and, marked by their outcome, unverified/inconclusive ones — rendered
 * as a count line by default and as labeled "unaudited" items under
 * `--aggressive`) go to the `simplifications` bucket; refuted ones are
 * dismissed with their cited reasons. Routing on kind BEFORE outcome is what
 * keeps a confirmed simplification out of the defect Findings list and an
 * unverified simplification out of the defect suspicions under `--aggressive`.
 * @returns `{ reportable, withheld, dismissed, simplifications }`.
 */
export function classify(moderated, aggressive) {
	const reportable = [];
	const withheld = [];
	const dismissed = [];
	const simplifications = [];
	for (const finding of moderated) {
		if (finding.kind === "simplification") {
			if (finding.outcome === "refuted") dismissed.push(finding);
			else if (finding.outcome === "confirmed" || WITHHELD_OUTCOMES.includes(finding.outcome)) simplifications.push(finding);
			else dismissed.push(finding);
		} else if (finding.outcome === "confirmed") reportable.push(finding);
		else if (finding.outcome === "refuted") dismissed.push(finding);
		else if (WITHHELD_OUTCOMES.includes(finding.outcome)) (aggressive ? reportable : withheld).push(finding);
		else dismissed.push(finding);
	}
	return { reportable, withheld, dismissed, simplifications };
}

/** Location string of the first claim of a group. */
function locationOf(finding) {
	const claim = finding.claims[0];
	if (!claim) return "unknown location";
	return `\`${claim.file}${claim.line ? `:${claim.line}` : ""}\``;
}

/**
 * The bold finding line's title text: the reviewer's one-line `title`
 * when the record carries one (normalization caps it at 200 characters, so it
 * stays one line without a second cut), else the first claim cut to one
 * report line — the fallback that keeps findings whose reviewer shipped no
 * usable title (degenerate records, hand-built fakes) rendering at all.
 *
 * The title, not a claim cut, is what the report must show: a finding line
 * built from claim prose truncated mid-sentence reads as a broken finding,
 * and nothing downstream can recover the full text (the orchestrator never
 * receives the claim beyond the scan's 200-character cap), so the truncation
 * propagated into every report copy, summaries included.
 */
export function titleOf(finding) {
	const titled = finding.claims.map((item) => item.title).find((title) => typeof title === "string" && title.trim());
	// Reviewers occasionally repeat their structured priority in the title.
	// The report prefix owns that metadata, including after an impact-lane
	// priority change, so only leading priority labels are removed here. The
	// fidelity gate uses this same canonical title.
	const title = titled ? titled.trim().replace(/^(?:\[P[0-3]\]\s*)+/, "") : "";
	if (title) return title;
	const claim = finding.claims.map((item) => item.claim).filter(Boolean)[0] ?? finding.reviewerClaims[0] ?? (finding.kind === "simplification" ? "unspecified simplification" : "unspecified defect");
	const fallback = claim.length > 160 ? `${claim.slice(0, 157)}...` : claim;
	return fallback.trim().replace(/^(?:\[P[0-3]\]\s*)+/, "");
}

/** One bold report-item header, shared by defects and simplifications. */
function boldItemHeader(finding) {
	const title = titleOf(finding);
	const sep = /[.!?…]$/.test(title) ? "" : /\*$/.test(title) ? " " : ".";
	const qualifier = finding.confidence === undefined ? "" : ` (confidence: ${finding.confidence})`;
	const priority = finding.priority ?? "P2";
	return `**[${priority}]${qualifier} ${locationOf(finding)}: ${title}${sep}**`;
}

function sentence(value, capitalize = false) {
	const raw = String(value ?? "").trim();
	if (!raw) return "";
	const text = capitalize && /^[a-z]/.test(raw) ? `${raw[0].toUpperCase()}${raw.slice(1)}` : raw;
	return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function field(label, value) {
	return `  - **${label}.** ${sentence(value, true)}`;
}

function plural(count, singular, pluralForm = `${singular}s`) {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * Disclose why simplification coverage is missing or partial. A completed
 * verification is never re-rendered, so recovery requires a new review.
 */
function simplificationAuditLine(audit) {
	switch (audit.state) {
		case "not-configured":
			return "- Not evaluated. The simplification lens is not in `deep.lenses`. Add it to enable this audit.";
		case "cut-by-cap":
			return "- Not evaluated. The simplification lens was cut by `deep.maxReviewers`. Raise the cap to enable this audit.";
		case "pending": {
			const ids = audit.ids ?? [];
			return `- Not evaluated. ${plural(ids.length, "simplification reviewer")} ${ids.join(", ") || "unknown"} ${ids.length === 1 ? "was" : "were"} still pending when verification ran. The audit did not run. Re-run the review to include it.`;
		}
		case "failed": {
			const pending = audit.pendingIds ?? [];
			const failedIds = (audit.ids ?? []).filter((id) => !pending.includes(id));
			const failedPart = `${plural(failedIds.length, "simplification reviewer")} failed (${failedIds.join(", ") || "?"})`;
			if (pending.length === 0) return `- Not evaluated. ${failedPart}. The audit did not run. Re-run the review to retry it.`;
			const pendingPart = `${pending.join(", ")} ${pending.length === 1 ? "was" : "were"} still pending`;
			return `- Not evaluated. ${failedPart} and ${pendingPart} when verification ran. The audit did not run. Re-run the review to retry it.`;
		}
		case "partial":
			return `- Partially evaluated. ${(audit.total ?? 0) - (audit.succeeded ?? 0)} of ${audit.total ?? 0} simplification reviewers did not succeed (${(audit.ids ?? []).join(", ")}). Their scopes were not audited. Re-run the review to retry it.`;
		/* v8 ignore next 2 -- the state machine is closed; ran uses the shared empty state */
		default:
			return "- Not evaluated. The simplification audit did not run.";
	}
}

/**
 * Render the complete deep report in the same section and field format that
 * regular reviews receive through their prompt. Deep-only verification details
 * and candidate dispositions follow the shared sections under Review details.
 * The orchestrator copies this Markdown verbatim.
 *
 * Two-stage verify depends on a rendering invariant. Withheld and dismissed
 * candidates show only title, location, outcome, and reasons. Withheld rows
 * also carry priority. Advisory-lane details render only for reported findings.
 * The renderer-contract test and two-stage byte-identity matrix pin this rule.
 */
export function renderFindings({ reportable = [], withheld = [], dismissed = [], simplifications = [], aggressive, simplificationAudit, tree, coverage, steering, dropped = [], pending, containmentWarning, sideEffects = [] }) {
	const out = [`## ${REPORT_SECTIONS.verdict}`, ""];
	const findingCount = reportable.length;
	if (pending?.units > 0) {
		out.push(`**Incomplete.** Verification is unfinished. ${plural(findingCount, "finding")} reported.`);
	} else if (findingCount === 0) {
		out.push("**Correct.** No confirmed findings.");
	} else {
		out.push(`**Needs attention.** ${plural(findingCount, "finding")} require${findingCount === 1 ? "s" : ""} action.`);
	}
	if (pending?.units > 0) {
		const budget = pending.budgetMs ? ` The ${Math.round(pending.budgetMs / 1000)}s call budget was spent.` : "";
		out.push("", `- **Warning.** ${plural(pending.units, "verifier run")} did not finish.${budget} Call \`deep_review_verify\` again with the same groups and dropped candidates.`);
	}
	if (tree?.checked && tree.changed.length > 0) {
		const shown = tree.changed.slice(0, 10).map((file) => `\`${file}\``).join(", ");
		const more = tree.changed.length > 10 ? ` and ${tree.changed.length - 10} more` : "";
		out.push("", `- **Warning.** The working tree changed during review. Findings may cite stale lines. Changed files: ${shown}${more}.`);
	}
	if (containmentWarning) out.push("", `- **Warning.** ${sentence(containmentWarning)}`);

	out.push("", `## ${REPORT_SECTIONS.findings}`, "");
	if (findingCount === 0) out.push("- None.");
	const ordered = [...reportable].sort((a, b) => (PRIORITY_RANK[a.priority] ?? PRIORITY_RANK.P2) - (PRIORITY_RANK[b.priority] ?? PRIORITY_RANK.P2));
	for (const [index, finding] of ordered.entries()) {
		const suspicion = WITHHELD_OUTCOMES.includes(finding.outcome);
		if (index > 0) out.push("");
		out.push(`- ${boldItemHeader(finding)}`);
		const claim = finding.claims.map((item) => item.claim).filter(Boolean)[0];
		if (claim) out.push(field("Problem", claim));
		const impact = [];
		if (finding.impact?.blastRadius) impact.push(sentence(finding.impact.blastRadius, true));
		if (finding.impact?.notes) impact.push(sentence(finding.impact.notes, true));
		if (finding.priorityWas) impact.push(`Impact lane changed priority from ${finding.priorityWas} to ${finding.priority}.`);
		if (impact.length > 0) out.push(`  - **Impact.** ${impact.join(" ")}`);
		if (finding.fix) out.push(`  - **Suggested fix.** ${finding.fix}`);
		if (suspicion) out.push(field("Verification", `${finding.outcome}. The lanes did not settle this finding`));
		else if (finding.strength) out.push(field("Verification", finding.strength));
		if (finding.laneRows.length > 0) out.push(field("Lane results", finding.laneRows.map(sentence).join(" ")));
		if (finding.fixNote) out.push(field("Fix audit", finding.fixNote));
		if (finding.consistencyNote) out.push(field("Consistency", finding.consistencyNote));
		if (suspicion) out.push(field("Open question", "Re-run the review or inspect the lane results above"));
	}

	const items = simplifications ?? [];
	const confirmed = items.filter((finding) => finding.outcome === "confirmed");
	const unaudited = items.filter((finding) => finding.outcome !== "confirmed");
	const simplAudit = simplificationAudit ?? { state: "ran" };
	const auditRan = simplAudit.state === "ran";
	out.push("", `## ${REPORT_SECTIONS.simplification}`, "");
	if (confirmed.length === 0 && !(aggressive && unaudited.length > 0)) {
		out.push(auditRan ? "- None." : simplificationAuditLine(simplAudit));
	}
	for (const finding of confirmed) {
		out.push(`- ${boldItemHeader(finding)}${finding.fix ? ` ${finding.fix}` : ""}`);
		const audit = [finding.strength, finding.fixNote].filter(Boolean).map(sentence).join(" ");
		if (audit) out.push(field("Verification", audit));
	}
	if (aggressive) {
		for (const finding of unaudited) {
			out.push(`- ${boldItemHeader(finding)}`);
			out.push(field("Verification", `Unaudited. Outcome: ${finding.outcome}. Do not apply without verifying behavior with tests`));
		}
	}
	if (confirmed.length > 0 && !auditRan) out.push(simplificationAuditLine(simplAudit));

	out.push("", `## ${REPORT_SECTIONS.sideEffects}`, "");
	if (sideEffects.length === 0) out.push("- None.");
	for (const item of sideEffects) out.push(`- ${String(item).trim().replace(/^-\s+/, "")}`);

	const details = [];
	if (coverage) details.push(`- **Coverage.** ${sentence(coverage, true)}`);
	if (steering) details.push(`- **Steering.** ${sentence(String(steering).replace(/^Steering received:\s*/, ""))}`);
	if (!aggressive && unaudited.length > 0) {
		details.push(`- **Simplification audit.** ${plural(unaudited.length, "raised simplification")} ${unaudited.length === 1 ? "was" : "were"} not confirmed and ${unaudited.length === 1 ? "is" : "are"} omitted.`);
	}
	if (details.length > 0 || withheld.length > 0 || dismissed.length > 0 || dropped.length > 0) {
		out.push("", `## ${REPORT_SECTIONS.reviewDetails}`, "", ...details);
	}
	if (withheld.length > 0) {
		out.push("", `### ${REPORT_SECTIONS.withheld}`, "", "These candidates were not confirmed.");
		for (const finding of withheld) {
			const reasons = finding.reasons.length > 0 ? ` ${finding.reasons.map((reason) => sentence(reason, true)).join(" ")}` : "";
			out.push(`- [${finding.priority}] ${locationOf(finding)}: ${sentence(titleOf(finding))} Outcome: ${finding.outcome}.${reasons ? ` ${reasons.trim()}` : ""}`);
		}
	}
	if (dismissed.length > 0) {
		out.push("", `### ${REPORT_SECTIONS.dismissed}`, "");
		for (const finding of dismissed) {
			const kind = finding.kind === "simplification" ? " Kind: simplification." : "";
			const reasons = finding.reasons.length > 0 ? finding.reasons.map((reason) => sentence(reason, true)).join(" ") : "The lanes could not confirm it.";
			out.push(`- ${locationOf(finding)}: ${sentence(titleOf(finding))} Outcome: ${finding.outcome}.${kind} ${reasons}`);
		}
	}
	if (dropped.length > 0) {
		out.push("", `### ${REPORT_SECTIONS.dropped}`, "");
		for (const item of dropped) out.push(`- \`${item.id}\`: ${sentence(item.reason)}`);
	}
	return normalizeReportText(out.join("\n"));
}
