/**
 * Client-half test for `@apcamargo/dsh-review`: loads `lib/client.js` the way
 * the harness client module system does (a `window.__ModuleLoader__` factory
 * with a seeded `require`), then exercises the behaviors the bundle adds —
 * the composer notice on settled review-command errors, the keyed
 * `conversation.chat.commandview` card replacing the generic command card,
 * and the priority-tag decorator.
 *
 * No DOM and no React renderer: the platform seeds the bundle consumes
 * (`react`, `react/jsx-runtime`, `@deepseek-ai/dsh-client-ui-primitives`) are
 * stubbed with plain element factories and small fakes, and the card is
 * asserted over its rendered element tree.
 *
 * @module @apcamargo/dsh-review/client-ui
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const bundlePath = path.join(here, "..", "lib", "client.js");

/**
 * Minimal jsx-runtime stub: elements are plain records, with the automatic
 * runtime's signature (children ride props; the third argument is the key).
 */
function jsx(type, props, key) {
	return { type, key, props };
}
const jsxRuntime = { jsx, jsxs: jsx, Fragment: "Fragment" };

/** Minimal react stub: the card's hooks and memo, stateless. */
const reactStub = {
	useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
	useCallback: (callback) => callback,
	useMemo: (factory) => factory(),
	useEffect: (effect) => { effect(); },
	useRef: (initial) => ({ current: initial ?? null }),
	memo: (component) => component
};

/** Minimal primitives stub. `DisclosureRow` reproduces the real component's
 * gating contract (collapsed content always; body only when open) so the
 * collapsed/expanded assertions exercise what the harness would render. */
const primitivesStub = {
	DisclosureRow: (props) => jsx("div", {
		"data-disclosure-row": true,
		children: [
			props.icon,
			props.title,
			props.keepContentWhenOpen || !props.open ? props.collapsedContent : null,
			props.open ? props.children : null
		]
	}),
	IconApiOutlineRegular: (props) => jsx("svg", props),
	StateDot: (props) => jsx("span", { "data-state-dot": true, ...props }),
	TextShimmer: (props) => jsx("span", props)
};

/** The platform seeds the bundle may require; anything else is a drift. */
const requireSeed = {
	"react/jsx-runtime": jsxRuntime,
	"react": reactStub,
	"@deepseek-ai/dsh-client-ui-primitives": primitivesStub
};

/** Collect every string in a stubbed element tree. */
function strings(node, into = []) {
	if (node === null || node === void 0 || typeof node === "boolean") return into;
	if (typeof node === "string" || typeof node === "number") {
		into.push(String(node));
		return into;
	}
	if (Array.isArray(node)) {
		for (const child of node) strings(child, into);
		return into;
	}
	if (typeof node === "object" && node.props !== void 0) {
		strings(node.props.children, into);
		return into;
	}
	return into;
}

/** Render one stubbed element tree: function-typed elements (components) are
 * invoked with their props wherever they appear, and host records have their
 * children rendered in place — the traversal React would perform for these
 * records. */
function render(node) {
	if (node === null || node === void 0 || typeof node === "boolean") return null;
	if (typeof node === "string" || typeof node === "number") return node;
	if (Array.isArray(node)) return node.map(render);
	if (typeof node === "object" && node.props !== void 0) {
		if (typeof node.type === "function") return render(node.type(node.props));
		return { ...node, props: { ...node.props, children: render(node.props.children) } };
	}
	return node;
}

/** Every element in one stubbed tree matching a predicate. */
function findNode(node, predicate, into = []) {
	if (node === null || node === void 0 || typeof node !== "object") return into;
	if (Array.isArray(node)) {
		for (const child of node) findNode(child, predicate, into);
		return into;
	}
	if (node.props !== void 0) {
		if (predicate(node)) into.push(node);
		findNode(node.props.children, predicate, into);
	}
	return into;
}

/** One plain string for a stubbed element tree, the way a browser would read
 * it: array children concatenate (the value arrays carry their own spaces),
 * element boundaries add nothing. */
function text(node) {
	if (node === null || node === void 0 || typeof node === "boolean") return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(text).join("");
	if (typeof node === "object" && node.props !== void 0) return text(node.props.children);
	return "";
}

/** Load the bundle exactly as the harness client module system would. */
function loadBundle(extraGlobals = {}) {
	let captured;
	const window = { __ModuleLoader__: { load: (registration) => { captured = registration; } } };
	vm.runInNewContext(readFileSync(bundlePath, "utf8"), { window, ...extraGlobals }, { filename: "lib/client.js" });
	assert.ok(captured, "bundle must register through window.__ModuleLoader__.load");
	assert.equal(captured.id, "@apcamargo/dsh-review");
	const exports = captured.factory((spec) => requireSeed[spec]);
	assert.equal(typeof exports.apply, "function");
	// Cross-realm arrays are never deepStrictEqual, so compare structurally.
	// `slots` MUST be declared: a cordis context throws `cannot get property
	// "slots" without inject` for an undeclared access, which fails the whole
	// web boot (the plugin once shipped `[]` here and DSH would not open).
	// `uiConversation` is the registry that must hold the review-progress
	// Definition before the review follow-up event is assembled.
	assert.deepEqual([...exports.inject].sort(), ["slots", "uiConversation"]);
	return exports;
}

/** Client plugin context mock recording listeners, effects, and slot registrations. */
function makeCtx({ services = {} } = {}) {
	const listeners = new Map();
	const slotThunks = [];
	const registrations = [];
	const effects = [];
	const cleanups = [];
	const ctx = {
		effects,
		cleanups,
		listeners,
		slotThunks,
		registrations,
		on(name, listener) {
			listeners.set(name, listener);
			return () => listeners.delete(name);
		},
		effect(callback, label) {
			effects.push(label);
			const cleanup = callback();
			cleanups.push(cleanup);
			return cleanup;
		},
		get(name) {
			return services[name];
		},
		slots: {
			inject(name, thunk) {
				slotThunks.push([name, thunk]);
			},
			register(options, component) {
				registrations.push([options, component]);
				return () => {};
			}
		}
	};
	return ctx;
}

/** Run one named effect cleanup without depending on registration order. */
function cleanup(ctx, label) {
	const index = ctx.effects.indexOf(label);
	assert.notEqual(index, -1, `the ${label} effect is registered`);
	ctx.cleanups[index]();
}

/** Sessions + conversation mock capturing composer notices. */
function makeSessions() {
	const notices = [];
	const sessions = {
		notices,
		scope(sessionId) {
			if (sessionId === void 0) return void 0;
			return {
				get(name) {
					return name === "conversation" ? {
						input: {
							for() {
								return { notify(level, text) { notices.push({ level, text }); } };
							}
						}
					} : void 0;
				}
			};
		}
	};
	return sessions;
}

/** A browser-shaped `ctx.jobs` fake: a selector hook plus the two stream leases. */
function makeClientJobs() {
	const snapshot = { rows: {}, observed: {} };
	const listeners = new Set();
	const stateHook = (selector) => selector(snapshot);
	stateHook.getSnapshot = () => snapshot;
	stateHook.subscribe = (listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	};
	const calls = { watched: [], observed: [], released: [] };
	const service = {
		state: stateHook,
		watchRows(sessionId) {
			calls.watched.push(sessionId);
			return () => calls.released.push(`rows:${sessionId}`);
		},
		observe(sessionId, jobId) {
			calls.observed.push(jobId);
			return () => calls.released.push(`observe:${jobId}`);
		}
	};
	return {
		service,
		calls,
		setRows(sessionId, rows) { snapshot.rows[sessionId] = rows; },
		setObserved(jobId, view) { snapshot.observed[jobId] = view; }
	};
}

/** A fake conversation event registry: captures the review-progress Definition. */
function makeUiConversation() {
	const definitions = [];
	return {
		definitions,
		events: {
			register(definition) {
				definitions.push(definition);
				return () => {
					const index = definitions.indexOf(definition);
					if (index >= 0) definitions.splice(index, 1);
				};
			}
		}
	};
}

// The bundle loads and materializes against the platform seed surface.
const bundle = loadBundle();

// apply() wires the styles, the listener, and the decorator through effects
// and registers the keyed card.
const ctx = makeCtx({ services: { sessions: makeSessions() } });
bundle.apply(ctx);
assert.equal(ctx.slotThunks[0][0], "conversation.chat.commandview");
ctx.slotThunks[0][1]();
const [cardOptions, cardComponent] = ctx.registrations[0];
assert.equal(cardOptions.key, "review");

// A settled review-command error raises a composer error notice immediately.
const sessions = makeSessions();
const scopedCtx = makeCtx({ services: { sessions } });
bundle.apply(scopedCtx);
const listener = scopedCtx.listeners.get("command/executed");
listener("session-1", "review", { kind: "error", text: "Not a git repository. The uncommitted review needs one." });
listener("session-1", "end-review", { kind: "error", text: "end-review failed" });
assert.deepEqual(sessions.notices, [
	{ level: "error", text: "Not a git repository. The uncommitted review needs one." },
	{ level: "error", text: "end-review failed" }
]);

// Successes, other commands, and missing services stay silent and never throw.
listener("session-1", "review", { kind: "success" });
listener("session-1", "plan", { kind: "error", text: "plan failed" });
listener(void 0, "review", { kind: "error", text: "no session" });
assert.equal(sessions.notices.length, 2);

const bareCtx = makeCtx({});
bundle.apply(bareCtx);
assert.doesNotThrow(() => bareCtx.listeners.get("command/executed")("session-1", "review", { kind: "error", text: "boom" }));

// The card renders a loud, always-expanded failure for settled errors.
const failure = cardComponent({ node: { name: "review", args: " --deep", outcome: { kind: "error", text: "Not a git repository — checked /tmp/no-repo." } } });
const failureText = strings(failure).join("\n");
assert.match(failureText, /Review failed/);
assert.match(failureText, /\/review --deep/);
assert.match(failureText, /Not a git repository — checked \/tmp\/no-repo\./);

// A settled success renders the vanilla-pattern row: the command name as the
// title, the outcome's FIRST line as the one-line summary, and the remaining
// lines held back as the expandable detail body.
const deepText = [
	"Deep review started: changes against 'main' · up to 15 reviewers / 40 verifier runs",
	"Reviewers: up to 15",
	"Verifier runs: up to 40",
	"Workers at once: 5",
	"Worker time cap: 1860s each",
	"Every finding is independently verified before the report; this fleet costs many times a regular review.",
	"Next: finish with /end-review (summarize · fix · done) when the report lands."
].join("\n");
const success = cardComponent({ node: { name: "review", args: " branch --deep", outcome: { kind: "success", text: deepText } } });
const successText = strings(render(success)).join("\n");
assert.doesNotMatch(successText, /\/review branch --deep/, "the flags are not restated");
assert.match(successText, /Deep review started: changes against 'main' · up to 15 reviewers \/ 40 verifier runs/);
assert.doesNotMatch(successText, /Workers at once/, "the detail body stays collapsed until expanded");
assert.doesNotMatch(successText, /Review failed/);
const successRow = findNode(success, (candidate) => candidate.type === primitivesStub.DisclosureRow)[0];
assert.equal(successRow.props.title, "review");
assert.equal(successRow.props.expandable, true, "a multiline outcome is expandable");

// The expanded body renders the layered contract through the same renderer
// the card mounts: a parameters table for the known labels, and below it the
// red warning line, prose, and the consumed Next action line.
const bodyLines = [
	"Reviewers: up to 15",
	"Verifier runs: up to 40",
	"Workers at once: 5",
	"Reviewer time cap: 1860s each",
	"Verifier time cap: 600s each",
	"Worker retries: 2 each",
	"Checked out 'feature/auth' for the diff.",
	"Warning: Requested fleet concurrency 16 (--concurrency) exceeds the harness's active-subagent limit (8); the fleet runs at most 8 workers at once.",
	"Every finding is independently verified before the report; this fleet costs many times a regular review.",
	"Next: finish with /end-review (summarize · fix · done) when the report lands."
];
const detailBody = bundle.SummaryBody({ lines: bodyLines });
const bodyText = text(detailBody);
// The table carries exactly the known parameter labels as th scope="row"
// cells paired with their values; assert per ROW, so a misaligned pair fails.
const table = findNode(detailBody, (candidate) => candidate.type === "table")[0];
const tableRows = findNode(table, (candidate) => candidate.type === "tr");
assert.equal(tableRows.length, 6, `six parameter rows render (got ${tableRows.length})`);
const expectedRows = [
	["Reviewers", "up to 15"],
	["Verifier runs", "up to 40"],
	["Workers at once", "5"],
	["Reviewer time cap", "1860s each"],
	["Verifier time cap", "600s each"],
	["Worker retries", "2 each"]
];
tableRows.forEach((row, index) => {
	const cells = findNode(row, (candidate) => candidate.type === "th" || candidate.type === "td");
	assert.equal(cells.length, 2, `row ${index} has a label cell and a value cell`);
	assert.equal(cells[0].type, "th");
	assert.equal(cells[0].props.scope, "row", "the label cell is a row header");
	assert.equal(text(cells[0]), expectedRows[index][0], `row ${index} label`);
	assert.equal(text(cells[1]).replace(/\s+/g, " ").trim(), expectedRows[index][1], `row ${index} value`);
});
// The warning, prose and action read in order after the parameters. The Next
// label is consumed, and no line is duplicated between the table and context.
const warningAt = bodyText.indexOf(bodyLines[7]);
const checkoutAt = bodyText.indexOf(bodyLines[6]);
const verificationAt = bodyText.indexOf(bodyLines[8]);
const actionAt = bodyText.indexOf("finish with /end-review (summarize · fix · done) when the report lands.");
assert.ok(warningAt > bodyText.indexOf(bodyLines[5]), "the warning follows the parameters");
assert.ok(checkoutAt > warningAt && verificationAt > checkoutAt && actionAt > verificationAt, "context lines retain their reading order");
assert.doesNotMatch(bodyText, /Next:/, "the Next label does not leak into the action text");
for (const line of [bodyLines[6], bodyLines[7], bodyLines[8]]) {
	assert.equal(bodyText.indexOf(line), bodyText.lastIndexOf(line), `${line} renders exactly once`);
}

// The split retry form — a config that retries reviewers and verifiers
// differently — renders as two rows through the same allowlist.
const splitRetries = bundle.SummaryBody({ lines: ["Reviewer retries: 1 each", "Verifier retries: 2 each"] });
assert.equal(findNode(splitRetries, (candidate) => candidate.type === "tr").length, 2, "the split retry rows render");

// Unknown labels degrade to prose instead of becoming fake parameters, and
// the /review status output (every line labeled, a Usage line included)
// renders entirely as prose with no table.
const statusBody = bundle.SummaryBody({ lines: [
	"Status: active (deep fleet) (started 2026-10-31T01:00:00.000Z)",
	"Target: current changes (aggressive) (workers 16)",
	"Pipeline: scan done, verify done",
	"Raw findings: 22",
	"Settled-refutable: 3/7 defect groups (advisory-lane results those groups render nowhere)",
	"Custom instructions: (none)",
	"Usage: /end-review [summarize|fix|done]. Summarize the review, queue fixing work, or finish it."
] });
assert.equal(findNode(statusBody, (candidate) => candidate.type === "table").length, 0, "the status output renders no parameters table");
const statusText = text(statusBody);
for (const fragment of ["Status: active (deep fleet)", "Usage: /end-review [summarize|fix|done]", "Settled-refutable: 3/7 defect groups"]) {
	assert.ok(statusText.includes(fragment), `the status line survives as prose: ${fragment}`);
}
// A one-line outcome (the /end-review results) renders like the generic
// command card: a quiet row with no expansion.
const done = cardComponent({ node: { name: "end-review", args: "", outcome: { kind: "success", text: "Review finished. The session is back to ordinary coding work." } } });
const doneRow = findNode(done, (candidate) => candidate.type === primitivesStub.DisclosureRow)[0];
assert.equal(doneRow.props.expandable, false, "a single-line outcome is not expandable");
assert.equal(doneRow.props.title, "end-review");
assert.match(strings(render(done)).join("\n"), /Review finished\. The session is back to ordinary coding work\./);

// A `Warning:` body line surfaces on the collapsed row: the start message's
// never-silent cap warning must not hide behind an expansion.
const warningText = [
	"Deep review started: changes against 'main' · up to 15 reviewers / 40 verifier runs",
	"Reviewers: up to 15",
	"Warning: Requested fleet concurrency 16 (--concurrency) exceeds the harness's active-subagent limit (8); the fleet runs at most 8 workers at once.",
	"Next: finish with /end-review (summarize · fix · done) when the report lands."
].join("\n");
const warned = cardComponent({ node: { name: "review", outcome: { kind: "success", text: warningText } } });
assert.match(strings(render(warned)).join("\n"), /Warning/, "a body warning is announced without expanding the details");
assert.doesNotMatch(strings(render(success)).join("\n"), /Warning/, "the ordinary success has no warning announcement");

// The review-progress Definition claims the plugin's follow-up message and
// replaces the host "Execution requested" turn-trigger with a review card.
const uiConversation = makeUiConversation();
const clientJobs = makeClientJobs();
const progressCtx = makeCtx({ services: { jobs: clientJobs.service, uiConversation } });
bundle.apply(progressCtx);
assert.equal(uiConversation.definitions.length, 1, "the review-progress Definition is registered");
const definition = uiConversation.definitions[0];
const reviewEvent = {
	type: "user/message",
	surfaceOp: "append",
	data: {
		id: "review-message",
		source: { kind: "apcamargo-dsh-review", form: "review" },
		content: [{ type: "text", text: "Review the change" }]
	}
};
const claimed = definition.match(reviewEvent);
assert.equal(claimed.exclusive, true, "the review message is claimed exclusively");
assert.equal(claimed.id, "review-message");
assert.equal(definition.match({ ...reviewEvent, data: { ...reviewEvent.data, source: { kind: "user" } } }), null, "other messages keep the host trigger");
assert.equal(definition.match({ ...reviewEvent, data: { ...reviewEvent.data, source: { kind: "apcamargo-dsh-review", form: "gate" } } }), null, "gate steering keeps the host steering node");
const wrapEvent = { ...reviewEvent, data: { ...reviewEvent.data, id: "wrap-message", source: { kind: "apcamargo-dsh-review", form: "end-review" } } };
assert.equal(definition.match(wrapEvent).exclusive, true, "the end-review wrap-up also replaces its generic trigger");
assert.equal(definition.match(wrapEvent).id, "wrap-message");
const started = definition.start(undefined, { event: { ...reviewEvent, seq: 42, time: 1000 }, location: { kind: "step" } });
const built = definition.buildViewNode({
	key: "review-progress:review-message",
	id: "review-message",
	start: { event: { seq: 42 }, location: { kind: "step" } },
	state: started
});
assert.equal(built.kind, "review-progress");
assert.equal(built.anchorSeq, 42, "the card sits at the review message position, after the command card");
assert.equal(built.groupTree, "input");
assert.equal(built.data.time, 1000);

const progressThunk = progressCtx.slotThunks.find(([name]) => name === "conversation.chat.node");
assert.ok(progressThunk, "the review-progress node renderer is registered");
progressThunk[1]();
const progressOptions = progressCtx.registrations.find(([options]) => options.key === "review-progress")[0];
const progressInjected = progressOptions.inject();
clientJobs.setRows("session-live", [
	{ id: "old", kind: "review", status: "completed", startedAt: 20, detail: "old review" },
	{ id: "live", kind: "review", status: "running", startedAt: 200, progress: "Scan · 6/15 reviewers · 4 findings" },
	{ id: "later", kind: "review", status: "running", startedAt: 400, progress: "later review" }
]);
clientJobs.setObserved("live", {
	text: "first step\nDone: first step\nWarning: take care",
	gapBefore: false,
	streaming: true
});
const liveRows = clientJobs.service.state.getSnapshot().rows["session-live"];
assert.equal(bundle.selectTriggerReviewJob(liveRows, 250).id, "live", "the newest review job at or before the trigger wins");
assert.equal(bundle.selectTriggerReviewJob(liveRows, 500).id, "later", "a later review job is not attached to an earlier trigger");
assert.equal(bundle.reviewTitle(undefined), "Review requested");
assert.equal(bundle.reviewTitle({ status: "running" }), "Review in progress");
assert.equal(bundle.reviewTitle({ status: "completed" }), "Review completed");
assert.equal(bundle.reviewTitle({ status: "failed" }), "Review failed");
assert.equal(bundle.reviewTitle({ status: "killed" }), "Review stopped");
assert.equal(bundle.reviewRequestText([{ type: "text", text: "a" }, { type: "image" }]), "a\n[image]");

const progressNode = bundle.ReviewProgressNode({
	node: { data: { time: 250, form: "review", content: reviewEvent.data.content, source: reviewEvent.data.source } },
	sessionId: "session-live",
	useJobs: progressInjected.hooks.jobs,
	watchReviewRows: progressInjected.watchReviewRows,
	observeReview: progressInjected.observeReview
});
const renderedProgress = render(progressNode);
const progressText = strings(renderedProgress).join("\n");
assert.match(progressText, /6\/15 reviewers · 4 findings/);
assert.match(progressText, /Warning: take care/);
const stateDot = findNode(renderedProgress, (candidate) => candidate.props?.["data-state-dot"] === true)[0];
assert.equal(stateDot.props.state, "ongoing", "the running current step uses the vanilla StateDot spinner");
assert.match(progressText, /\bScan\b/, "the phase is visible in the header");
assert.equal(findNode(renderedProgress, (candidate) => candidate.props?.role === "progressbar").length, 1, "the phase meter is in the header block");
const progressMeter = findNode(renderedProgress, (candidate) => candidate.props?.role === "progressbar")[0];
assert.equal(progressMeter.props["aria-valuenow"], 6);
assert.equal(progressMeter.props["aria-valuemax"], 15);
const runningClock = findNode(renderedProgress, (candidate) => candidate.props?.className === "dshr-reviewTime")[0];
assert.match(String(runningClock.props.title), /^Started /, "the ticking clock keeps the request time in its tooltip");
assert.match(String(runningClock.props.children), /^\d{2,}:\d{2}(:\d{2})?$/, "a running review counts elapsed time instead of showing a fixed stamp");
assert.match(progressText, /first step[\s\S]*Done: first step/, "the live log is visible without expanding the card");

// A regular review's activity detail can name a path with a digit/slash pair;
// that is not progress, so the card must not grow a meter (the ratio has to
// lead the meta). The detail still reads in the header.
clientJobs.setRows("session-regular", [
	{ id: "regular", kind: "review", status: "running", startedAt: 1000, progress: "Reviewing · reading docs/2024/10/release.md" }
]);
const regularNode = bundle.ReviewProgressNode({
	node: { data: { time: 1100, form: "review", content: reviewEvent.data.content, source: reviewEvent.data.source } },
	sessionId: "session-regular",
	useJobs: progressInjected.hooks.jobs,
	watchReviewRows: progressInjected.watchReviewRows,
	observeReview: progressInjected.observeReview
});
const renderedRegular = render(regularNode);
assert.equal(findNode(renderedRegular, (candidate) => candidate.props?.role === "progressbar").length, 0, "a path-like regular detail never renders a meter");
const regularText = strings(renderedRegular).join("\n");
assert.match(regularText, /Reviewing/, "the regular card keeps its phase title");
assert.match(regularText, /reading docs\/2024\/10\/release\.md/, "the activity detail still reads in the header");

// The verify stage leads with 0/N runs, so its meter exists from the first
// frame (an empty fill, not a missing bar).
clientJobs.setRows("session-verify", [
	{ id: "verify", kind: "review", status: "running", startedAt: 1000, progress: "Verify · 0/12 runs" }
]);
const verifyNode = bundle.ReviewProgressNode({
	node: { data: { time: 1100, form: "review", content: [], source: reviewEvent.data.source } },
	sessionId: "session-verify",
	useJobs: progressInjected.hooks.jobs,
	watchReviewRows: progressInjected.watchReviewRows,
	observeReview: progressInjected.observeReview
});
const renderedVerify = render(verifyNode);
const verifyMeter = findNode(renderedVerify, (candidate) => candidate.props?.role === "progressbar")[0];
assert.equal(verifyMeter.props["aria-valuenow"], 0, "the verify meter is present at zero completed runs");
assert.equal(verifyMeter.props["aria-valuemax"], 12);

clientJobs.setRows("session-live", [
	{ id: "live", kind: "review", status: "completed", startedAt: 200, finishedAt: 65_200, detail: "Report ready · 2 findings" }
]);
const completedNode = bundle.ReviewProgressNode({
	node: { data: { time: 250, form: "review", content: reviewEvent.data.content, source: reviewEvent.data.source } },
	sessionId: "session-live",
	useJobs: progressInjected.hooks.jobs,
	watchReviewRows: progressInjected.watchReviewRows,
	observeReview: progressInjected.observeReview
});
const renderedCompleted = render(completedNode);
assert.match(strings(renderedCompleted).join("\n"), /Report ready/, "the completed header shows the final phase");
assert.equal(findNode(renderedCompleted, (candidate) => candidate.props?.["data-state-dot"] === true)[0].props.state, "done", "a settled card shows the vanilla done dot");
const settledClock = findNode(renderedCompleted, (candidate) => candidate.props?.className === "dshr-reviewTime")[0];
assert.equal(String(settledClock.props.children), "01:05", "a settled card rests on the run's total time, from the job's finishedAt");
const wrapNode = bundle.ReviewProgressNode({
	node: { data: { time: 300, form: "end-review", content: [{ type: "text", text: "Summarize the review" }] } },
	sessionId: "session-live",
	useJobs: progressInjected.hooks.jobs,
	watchReviewRows: progressInjected.watchReviewRows,
	observeReview: progressInjected.observeReview
});
const renderedWrap = render(wrapNode);
assert.match(strings(renderedWrap).join("\n"), /Review wrap-up/, "the end-review follow-up gets its own informative header");
assert.doesNotMatch(strings(renderedWrap).join("\n"), /Done: first step/, "the wrap-up does not duplicate the finished review log");

const livePanel = bundle.ReviewLive({
	job: { id: "live", status: "running", progress: "Scan · 6/15 reviewers · 4 findings" },
	observed: { text: "first\nsecond\nthird\nWarning: take care", gapBefore: false }
});
const livePanelText = strings(render(livePanel)).join("\n");
assert.ok(livePanelText.indexOf("first") < livePanelText.indexOf("second"), "the log renders oldest first");
assert.ok(livePanelText.indexOf("second") < livePanelText.indexOf("third"), "newer lines append at the bottom");
assert.match(livePanelText, /Warning: take care/);
assert.equal(findNode(livePanel, (candidate) => candidate.props?.["data-kind"] === "error").length, 1, "the warning event uses the error dot");

// Pure helpers keep the card's behavior testable.
const split = bundle.splitPhase("Verify · 3/7 runs · 2 groups");
assert.equal(split.phase, "Verify");
assert.equal(split.meta, "3/7 runs · 2 groups");
const ratio = bundle.progressRatio("3/7 runs · 2 groups");
assert.equal(ratio.done, 3);
assert.equal(ratio.total, 7);
assert.equal(bundle.progressRatio("no ratio"), undefined);
assert.equal(bundle.progressRatio("reading docs/2024/10/release.md"), undefined, "a path is not progress");
assert.equal(bundle.progressRatio("paths: docs/2024/10"), undefined, "a target label is not progress");
assert.equal(bundle.progressRatio("PR #12: 2/3 rollout"), undefined, "a PR title is not progress");
const zeroRatio = bundle.progressRatio("0/15 reviewers");
assert.equal(zeroRatio.done, 0);
assert.equal(zeroRatio.total, 15);
assert.equal(bundle.formatReviewDuration(0), "00:00");
assert.equal(bundle.formatReviewDuration(-4_000), "00:00", "a clock that started in the future never renders a negative timer");
const settledClockNode = render(bundle.ReviewClock({ start: 1_000_000, end: 4_725_000, live: false, title: "Started 04:17" }));
assert.equal(text(settledClockNode), "1:02:05", "the clock renders the elapsed span, not a wall-clock stamp");
assert.equal(settledClockNode.props.title, "Started 04:17", "the tooltip carries the request time");
assert.doesNotThrow(() => render(bundle.ReviewClock({ start: 1_000_000, live: true })), "a realm without timers still renders the clock");
assert.equal(bundle.eventKind("Done: a"), "success");
assert.equal(bundle.eventKind("Retry: a"), "warn");
assert.equal(bundle.eventKind("Failed: a"), "error");
assert.equal(bundle.eventKind("Warning: a"), "error");
assert.equal(bundle.eventKind("Reading a"), "neutral");

const running = cardComponent({ node: { name: "review", args: "", outcome: null } });
const runningText = strings(render(running)).join("\n");
assert.match(runningText, /Preparing review…/);
assert.match(runningText, /Running/, "the visually-hidden running announcement mirrors the generic card");

// Bare inputs never throw: a null outcome with no text still renders a row,
// and a no-text success renders neither table nor flow content.
const bareSuccess = cardComponent({ node: { name: "review", outcome: { kind: "success" } } });
assert.equal(findNode(bareSuccess, (candidate) => candidate.type === primitivesStub.DisclosureRow)[0].props.expandable, false, "a no-text success is not expandable");
assert.doesNotThrow(() => cardComponent({ node: null }));

// Style injection: once per document (in the bundle's own realm), a second
// apply does not duplicate the tag, the sheet carries the plugin's own rules,
// and the styles effect's cleanup removes the tag on disposal.
const styleDocument = fakeDocumentShell({});
const styleTags = styleDocument.styleTags;
const styleBundle = loadBundle({ document: styleDocument });
const styleCtxA = makeCtx({});
styleBundle.apply(styleCtxA);
styleBundle.apply(makeCtx({}));
assert.equal(styleTags.length, 1);
cleanup(styleCtxA, "review-client: styles");
assert.equal(styleTags.length, 0, "disposing the styles effect removes the tag");

// Priority-tag decorator: chip-wraps the [P0]..[P3] finding indicators of
// settled review reports. The fake realm hands the bundle a small message
// tree — the mandated bold finding bullets (one loose `ul > li > p > strong`,
// one tight `ul > li > strong`, a legacy heading fallback, a plain bullet)
// — and a hand-ticked rAF queue so every scan is deterministic.
class FakeMutationObserver {
	constructor(callback) {
		FakeMutationObserver.instances.push(this);
		this.callback = (mutations) => {
			if (!this.disconnected) callback(mutations);
		};
		this.observed = null;
		this.disconnected = false;
	}
	observe(target, options) {
		this.observed = { target, options };
	}
	disconnect() {
		this.disconnected = true;
	}
}
FakeMutationObserver.instances = [];
function fakeText(value) {
	return { nodeType: 3, nodeValue: value, parentElement: null, isConnected: true };
}
function fakeElement(tagName, children, { editable = false, streaming = false } = {}) {
	const attributes = {};
	if (streaming) attributes["data-streaming"] = true;
	const element = {
		nodeType: 1,
		tagName,
		attributes,
		className: "",
		isContentEditable: editable,
		isConnected: true,
		parentElement: null,
		childNodes: [...children],
		hasAttribute(name) {
			return attributes[name] !== void 0;
		},
		insertBefore(piece, reference) {
			const index = reference === null ? element.childNodes.length : element.childNodes.indexOf(reference);
			element.childNodes.splice(index < 0 ? element.childNodes.length : index, 0, piece);
			piece.parentElement = element;
			return piece;
		},
		removeChild(piece) {
			const index = element.childNodes.indexOf(piece);
			if (index >= 0) element.childNodes.splice(index, 1);
			piece.parentElement = null;
			return piece;
		}
	};
	Object.defineProperty(element, "textContent", {
		get() {
			return element.childNodes.map((child) => child.nodeType === 3 ? child.nodeValue ?? "" : child.textContent ?? "").join("");
		}
	});
	for (const child of children) child.parentElement = element;
	return element;
}
/** Every chip span in a subtree, document order. */
function chipSpans(root) {
	const spans = [];
	for (const child of root.childNodes ?? []) {
		if (child.nodeType === 1 && typeof child.className === "string" && child.className.includes("dshr-tag")) spans.push(child);
		else if (child.nodeType === 1) spans.push(...chipSpans(child));
	}
	return spans;
}
const verdictH3 = fakeElement("H3", [fakeText("[P1] verdict tag before the section")]);
const findingsH2 = fakeElement("H2", [fakeText("Findings")]);
const findingStrong = fakeElement("STRONG", [fakeText("[P1] (confidence: high) `a.js:3`: Return swallows the parse error.")]);
const findingParagraph = fakeElement("P", [findingStrong]);
const findingItem = fakeElement("LI", [findingParagraph]);
const findingList = fakeElement("UL", [findingItem]);
const secondStrong = fakeElement("STRONG", [fakeText("[P2] (confidence: medium) `a.js:4`: Two tags [P1], and [[P3] stays plain, [P30] too")]);
// React's addressed text node, captured before any wrap: the heal writes
// through it exactly as an invisible commitTextUpdate would.
const secondOriginal = secondStrong.childNodes[0];
const secondItem = fakeElement("LI", [secondStrong]);
const secondList = fakeElement("UL", [secondItem]);
const tagOnlyStrong = fakeElement("STRONG", [fakeText("[P1]")]);
const tagOnlyItem = fakeElement("LI", [tagOnlyStrong]);
const tagOnlyList = fakeElement("UL", [tagOnlyItem]);
const legacyHeading = fakeElement("H3", [fakeText("[P3] [confirmed] heading fallback after the marker")]);
const bulletP = fakeElement("P", [fakeText("- Withheld: [P3] rides in a plain bullet, never a bold line")]);
const reportBodyDiv = fakeElement("DIV", [verdictH3, findingsH2, findingList, secondList, tagOnlyList, legacyHeading, bulletP]);
const markdownRoot = fakeElement("DIV", [reportBodyDiv], { streaming: true });
const rowWrapper = fakeElement("DIV", [markdownRoot]);
const otherStrong = fakeElement("STRONG", [fakeText("[P3] bold tag outside any report")]);
const otherBodyDiv = fakeElement("DIV", [fakeElement("P", [otherStrong])]);
const otherRow = fakeElement("DIV", [fakeElement("DIV", [otherBodyDiv])]);
const body = fakeElement("BODY", [rowWrapper, otherRow]);
/** One fake document shell: style-tag plumbing with remove-capable tags. */
function fakeDocumentShell(parts) {
	const styleTags = [];
	return {
		styleTags,
		head: { appendChild: (tag) => styleTags.push(tag) },
		querySelector: () => styleTags.length > 0 ? styleTags[0] : null,
		createElement: () => {
			const tag = { nodeType: 1, isConnected: true, dataset: {}, textContent: "", className: "", childNodes: [] };
			tag.remove = () => {
				const index = styleTags.indexOf(tag);
				if (index >= 0) styleTags.splice(index, 1);
			};
			return tag;
		},
		createTextNode: (value) => fakeText(value),
		...parts
	};
}
const decoratorDocument = fakeDocumentShell({ body });
const frames = [];
const decoratorBundle = loadBundle({
	document: decoratorDocument,
	MutationObserver: FakeMutationObserver,
	requestAnimationFrame: (callback) => frames.push(callback) && frames.length,
	cancelAnimationFrame: () => {}
});
// Without a MutationObserver the decorator mounts nothing but apply() still
// succeeds — the main realm above already runs without a document at all.
const decoratorCtx = makeCtx({});
decoratorBundle.apply(decoratorCtx);
const [decoratorObserver] = FakeMutationObserver.instances;
// Streaming: nothing wraps anywhere, including report finding lines.
frames.shift()();
assert.equal(chipSpans(findingStrong).length, 0, "a streaming message is never wrapped");
// Settle the report: the markdown root drops data-streaming — the attribute
// mutation is the settle signal, and the finding lines wrap on the next tick.
delete markdownRoot.attributes["data-streaming"];
decoratorObserver.callback([{ type: "attributes", target: markdownRoot }]);
frames.shift()();
const chips = chipSpans(findingStrong);
assert.equal(chips.length, 1);
assert.equal(chips[0].textContent, "[P1]");
assert.equal(findingStrong.childNodes.map((child) => child.textContent ?? child.nodeValue).join(""), "[P1] (confidence: high) `a.js:3`: Return swallows the parse error.", "the indicator's text survives the wrap byte for byte");
// The tight-list finding wraps through the shallower walk; both of its tags
// split across levels, and the look-alikes stay plain.
const secondChips = chipSpans(secondStrong);
assert.equal(secondChips.length, 2);
assert.equal(secondStrong.childNodes.map((child) => child.textContent ?? child.nodeValue).join(""), "[P2] (confidence: medium) `a.js:4`: Two tags [P1], and [[P3] stays plain, [P30] too");
// Scope: a plain bullet never chips; an indicator before the marker never
// chips; other messages never chip; the marker heading itself never chips.
assert.equal(chipSpans(bulletP).length, 0, "a tag in a plain bullet is never wrapped");
assert.equal(chipSpans(verdictH3).length, 0, "an indicator before the Findings marker never wraps");
assert.equal(chipSpans(otherStrong).length, 0, "a bold tag outside a report never wraps");
assert.equal(chipSpans(findingsH2).length, 0, "the Findings marker itself stays plain");
// The legacy heading fallback still chips a tagged heading after the marker.
assert.equal(chipSpans(legacyHeading).length, 1, "a heading-shaped finding wraps through the fallback");
// A tag-only finding line (match at offset 0, no trailing text) wraps to a
// single span piece.
assert.equal(chipSpans(tagOnlyStrong).length, 1);
assert.equal(tagOnlyStrong.textContent, "[P1]");
// A second report still streaming never wraps even though its finding line
// is stable; its own settle attribute removal is what unlocks it.
const streamingStrong = fakeElement("STRONG", [fakeText("[P1] streaming finding")]);
const streamingBody = fakeElement("DIV", [fakeElement("H2", [fakeText("Findings")]), fakeElement("UL", [fakeElement("LI", [streamingStrong])])]);
const streamingRoot = fakeElement("DIV", [streamingBody], { streaming: true });
const streamingRow = fakeElement("DIV", [streamingRoot]);
body.childNodes.push(streamingRow);
streamingRow.parentElement = body;
decoratorObserver.callback([{ type: "childList", target: body, addedNodes: [streamingRow], removedNodes: [] }]);
frames.shift()();
assert.equal(chipSpans(streamingStrong).length, 0, "a still-streaming report stays plain");
delete streamingRoot.attributes["data-streaming"];
decoratorObserver.callback([{ type: "attributes", target: streamingRoot }]);
frames.shift()();
assert.equal(chipSpans(streamingStrong).length, 1);
// React still addresses the detached original after a wrap; a commit that
// writes through it fires no mutation, so the heal runs on the next observed
// mutation anywhere: unwrap restores React's latest text and the finding line
// re-wraps from it when it still qualifies.
secondOriginal.nodeValue = "[P3] (confidence: low) `a.js:5`: React rewrote this heading";
decoratorObserver.callback([{ type: "childList", target: body, addedNodes: [], removedNodes: [] }]);
frames.shift()();
assert.equal(chipSpans(secondStrong).length, 1);
assert.equal(secondStrong.childNodes.map((child) => child.textContent ?? child.nodeValue).join(""), "[P3] (confidence: low) `a.js:5`: React rewrote this heading");
// A commit that removes the tag heals to the plain finding line instead.
secondOriginal.nodeValue = "no priority tag anymore";
decoratorObserver.callback([{ type: "childList", target: body, addedNodes: [], removedNodes: [] }]);
frames.shift()();
assert.equal(chipSpans(secondStrong).length, 0, "a finding without a priority tag stays plain");
assert.equal(secondStrong.childNodes.map((child) => child.textContent ?? child.nodeValue).join(""), "no priority tag anymore");
// The decorator's own wrap mutations must not feed back into a second wrap.
decoratorObserver.callback([{ type: "childList", target: findingStrong, addedNodes: [...findingStrong.childNodes], removedNodes: [] }]);
frames.shift()();
assert.equal(chipSpans(findingStrong).length, 1);
// Direct seam: the effect's disposer unwraps every record, restoring the
// exact original text and leaving no chip spans behind.
const wrappedTexts = new Map([
	[findingStrong, "[P1] (confidence: high) `a.js:3`: Return swallows the parse error."],
	[tagOnlyStrong, "[P1]"],
	[streamingStrong, "[P1] streaming finding"]
]);
cleanup(decoratorCtx, "review-client: priority-tag decorator");
for (const [indicator, indicatorText] of wrappedTexts) {
	assert.equal(indicator.childNodes.map((child) => child.textContent ?? child.nodeValue).join(""), indicatorText, "disposal restores the original text");
	assert.equal(chipSpans(indicator).length, 0, "no chip spans survive disposal");
}
decoratorObserver.callback([{ type: "childList", target: body, addedNodes: [], removedNodes: [] }]);
frames.shift()?.();
assert.equal(chipSpans(findingStrong).length, 0, "later mutations do not re-wrap a disposed finding");
// The disposer unwraps every record through the same walk the heal uses: a
// real DOM `childNodes` is a `NodeList`, which has no `indexOf` or other
// Array methods, so a realm whose collections are NodeList-like must wrap
// and dispose cleanly.
function nodeListElement(tagName, children, { streaming = false } = {}) {
	const element = fakeElement(tagName, children, { streaming });
	const internal = element.childNodes;
	Object.defineProperty(element, "childNodes", {
		get() {
			// A NodeList lookalike: indexable, iterable, forEach and map —
			// deliberately without `indexOf` or any other Array method.
			const list = { length: internal.length };
			internal.forEach((child, index) => { list[index] = child; });
			list.forEach = (visit) => internal.forEach(visit);
			list.map = (visit) => internal.map(visit);
			list[Symbol.iterator] = function* () { yield* internal; };
			return list;
		}
	});
	element.insertBefore = (piece, reference) => {
		const index = reference === null ? internal.length : internal.indexOf(reference);
		internal.splice(index < 0 ? internal.length : index, 0, piece);
		piece.parentElement = element;
		return piece;
	};
	element.removeChild = (piece) => {
		const index = internal.indexOf(piece);
		if (index >= 0) internal.splice(index, 1);
		piece.parentElement = null;
		return piece;
	};
	return element;
}
const listStrong = nodeListElement("STRONG", [fakeText("[P2] changed")]);
const listHeading = fakeElement("H2", [fakeText("Findings")]);
const listDocument = fakeDocumentShell({
	body: fakeElement("BODY", [fakeElement("DIV", [fakeElement("DIV", [listHeading, fakeElement("UL", [nodeListElement("LI", [listStrong])])])])])
});
const listCtx = makeCtx({});
loadBundle({
	document: listDocument,
	MutationObserver: FakeMutationObserver,
	requestAnimationFrame: (callback) => frames.push(callback) && frames.length,
	cancelAnimationFrame: () => {}
}).apply(listCtx);
frames.shift()();
assert.equal(chipSpans(listStrong).length, 1, "the NodeList-backed finding line wraps");
cleanup(listCtx, "review-client: priority-tag decorator");
assert.equal(chipSpans(listStrong).length, 0, "the disposer unwraps through the NodeList-backed path");
assert.equal(listStrong.textContent, "[P2] changed");
// A remount rebuilds the finding line from fresh nodes: the old wrap record
// is pruned while detached, and the fresh text wraps again on re-attach. It
// runs in its own realm so every record is this mount's own.
function setConnected(node, connected) {
	node.isConnected = connected;
	for (const child of node.childNodes ?? []) setConnected(child, connected);
}
const remountFindingsH2 = fakeElement("H2", [fakeText("Findings")]);
const remountStrong = fakeElement("STRONG", [fakeText("[P1] (confidence: high) `a.js:3`: Return swallows the parse error.")]);
const remountRoot = fakeElement("DIV", [fakeElement("DIV", [remountFindingsH2, fakeElement("UL", [fakeElement("LI", [remountStrong])])])]);
const remountRow = fakeElement("DIV", [remountRoot]);
const remountDocument = fakeDocumentShell({ body: fakeElement("BODY", [remountRow]) });
loadBundle({
	document: remountDocument,
	MutationObserver: FakeMutationObserver,
	requestAnimationFrame: (callback) => frames.push(callback) && frames.length,
	cancelAnimationFrame: () => {}
}).apply(makeCtx({}));
const remountObserver = FakeMutationObserver.instances.at(-1);
frames.shift()();
delete remountRoot.attributes["data-streaming"];
remountObserver.callback([{ type: "attributes", target: remountRoot }]);
frames.shift()();
assert.equal(chipSpans(remountStrong).length, 1);
setConnected(remountRow, false);
remountStrong.childNodes = [fakeText("[P1] (confidence: high) `a.js:3`: Return swallows the parse error.")];
remountStrong.childNodes[0].parentElement = remountStrong;
remountObserver.callback([{ type: "childList", target: remountDocument.body, addedNodes: [], removedNodes: [remountRow] }]);
frames.shift()();
setConnected(remountRow, true);
remountObserver.callback([{ type: "childList", target: remountDocument.body, addedNodes: [remountRow], removedNodes: [] }]);
frames.shift()();
assert.equal(chipSpans(remountStrong).length, 1);

// Cross-mount safety: a module re-activation must not double-wrap existing
// chips, because chips are recognized by class, not by identity.
const prewrappedSpan = fakeElement("SPAN", [fakeText("[P1]")]);
prewrappedSpan.className = "dshr-tag dshr-tag-p1";
const prewrappedStrong = fakeElement("STRONG", [prewrappedSpan, fakeText(" (confidence: high) already chipped")]);
const prewrappedRoot = fakeElement("DIV", [fakeElement("DIV", [fakeElement("H2", [fakeText("Findings")]), fakeElement("UL", [fakeElement("LI", [prewrappedStrong])])])]);
const prewrappedDocument = fakeDocumentShell({
	body: fakeElement("BODY", [fakeElement("DIV", [prewrappedRoot])])
});
loadBundle({
	document: prewrappedDocument,
	MutationObserver: FakeMutationObserver,
	requestAnimationFrame: (callback) => frames.push(callback) && frames.length,
	cancelAnimationFrame: () => {}
}).apply(makeCtx({}));
frames.shift()();
assert.equal(chipSpans(prewrappedStrong).length, 1, "an existing chip is not wrapped again");
assert.equal(prewrappedStrong.textContent, "[P1] (confidence: high) already chipped");
// Edge realms: without requestAnimationFrame the scan falls back to
// setTimeout, with no timer at all the schedule is inert (apply still
// succeeds and nothing wraps), and a document whose body has not appeared
// yet observes the documentElement instead.
const fallbackFrames = [];
const fallbackStrong = fakeElement("STRONG", [fakeText("[P1] fallback scan")]);
const fallbackDocument = fakeDocumentShell({
	body: fakeElement("BODY", [fakeElement("DIV", [fakeElement("DIV", [fakeElement("H2", [fakeText("Findings")]), fakeElement("UL", [fakeElement("LI", [fallbackStrong])])])])])
});
const fallbackBundle = loadBundle({
	document: fallbackDocument,
	MutationObserver: FakeMutationObserver,
	setTimeout: (callback) => fallbackFrames.push(callback) && fallbackFrames.length
});
fallbackBundle.apply(makeCtx({}));
fallbackFrames.shift()();
assert.equal(chipSpans(fallbackStrong).length, 1, "the fallback scan wraps a settled report finding line");
FakeMutationObserver.instances.length = 0;
const inertDocument = fakeDocumentShell({
	body: fakeElement("BODY", [fakeElement("DIV", [fakeElement("DIV", [fakeElement("H2", [fakeText("Findings")]), fakeElement("UL", [fakeElement("LI", [fakeElement("STRONG", [fakeText("[P1] never scanned")])])])])])])
});
assert.doesNotThrow(() => loadBundle({
	document: inertDocument,
	MutationObserver: FakeMutationObserver
}).apply(makeCtx({})), "a realm with no timer at all mounts inertly");
FakeMutationObserver.instances.length = 0;
const bootBody = fakeElement("BODY", []);
const bootDocument = fakeDocumentShell({ documentElement: fakeElement("HTML", [bootBody]) });
const bootFrames = [];
loadBundle({
	document: bootDocument,
	MutationObserver: FakeMutationObserver,
	requestAnimationFrame: (callback) => bootFrames.push(callback) && bootFrames.length,
	cancelAnimationFrame: () => {}
}).apply(makeCtx({}));
const bootObserver = FakeMutationObserver.instances.at(-1);
const bootStrong = fakeElement("STRONG", [fakeText("[P1] added after boot")]);
const bootReport = fakeElement("DIV", [fakeElement("DIV", [fakeElement("H2", [fakeText("Findings")]), fakeElement("UL", [fakeElement("LI", [bootStrong])])])]);
bootBody.insertBefore(bootReport, null);
bootObserver.callback([{ type: "childList", target: bootBody, addedNodes: [bootReport], removedNodes: [] }]);
bootFrames.shift()();
assert.equal(chipSpans(bootStrong).length, 1, "a report added during body-less boot is decorated");

console.log("client-ui: all assertions passed");
