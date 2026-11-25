/**
 * Host-half tests for the live review progress hub and the regular-review
 * follower: the jobs transport, the no-jobs fallback, cancellation, line
 * discipline, and the exact tool/turn summaries.
 *
 * @module @apcamargo/dsh-review/progress
 */

import assert from "node:assert/strict";
import { createReviewProgressHub, followReviewTurn } from "../lib/progress.js";

/** Let queued microtasks (the awaited-wait loop) start. */
function tick() {
	return new Promise((resolve) => setImmediate(resolve));
}

/** A fake jobs registry shaped like the local registry the Web profile composes. */
function makeJobs() {
	let next = 0;
	const entries = new Map();
	const jobs = {
		specs: [],
		start(spec) {
			const id = `review-${++next}`;
			const entry = {
				id,
				spec,
				status: "running",
				detail: undefined,
				progress: undefined,
				lines: [],
				waiters: [],
				handle: undefined,
			};
			const handle = {
				id,
				append(text) { entry.lines.push(text); },
				updateProgress(line) { entry.progress = line; },
			};
			entry.handle = handle;
			entries.set(id, entry);
			jobs.specs.push(entry);
			const hooks = spec.run(handle);
			entry.hooks = hooks;
			hooks.done.then((outcome) => {
				entry.status = outcome.status;
				entry.detail = outcome.detail;
				for (const resolve of entry.waiters.splice(0)) resolve(jobs.view(id));
			});
			return id;
		},
		view(id) {
			const entry = entries.get(id);
			return {
				id,
				kind: "review",
				label: entry.spec.label,
				status: entry.status,
				progress: entry.progress,
				detail: entry.detail,
				startedAt: 100,
			};
		},
		wait(id) {
			const entry = entries.get(id);
			if (entry.status !== "running" && entry.status !== "stopping") return Promise.resolve(jobs.view(id));
			return new Promise((resolve) => entry.waiters.push(resolve));
		},
	};
	return jobs;
}

/** A tiny event bus standing in for the Cordis context the follower listens on. */
function makeEvents() {
	const listeners = new Map();
	return {
		on(name, listener) {
			const list = listeners.get(name) ?? [];
			list.push(listener);
			listeners.set(name, list);
			return () => {
				const current = listeners.get(name) ?? [];
				const index = current.indexOf(listener);
				if (index >= 0) current.splice(index, 1);
			};
		},
		emit(name, ...args) {
			for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
		},
	};
}

/** One fake agent with the shape the follower reads. */
function makeAgent(id = "session-progress") {
	return {
		id,
		session: {
			header: { cwd: "/repo" },
			deriveMessages: () => [{
				role: "assistant",
				content: [{ type: "text", text: "## Findings\n\n- **[P1] (confidence: high) `a.js:1`: First.**\n  - Claim: prose.\n### [P2] [confirmed] Second" }]
			}],
		},
		cancelled: 0,
		cancel() { this.cancelled += 1; },
	};
}

// ---------------------------------------------------------------------------
// Hub fallbacks
// ---------------------------------------------------------------------------

{
	// No jobs service at all.
	const hub = createReviewProgressHub({});
	const reporter = hub.begin({ agent: makeAgent(), mode: "regular", targetLabel: "current changes", onCancel() {} });
	assert.doesNotThrow(() => {
		reporter.setPhase("Reviewing", "gathering");
		reporter.line("Reading a.js");
		reporter.warn("a warning");
		reporter.settle("completed", "Review finished");
		reporter.cancel("user");
	});
}
{
	// A jobs service whose registration rejects (no attached controller).
	const hub = createReviewProgressHub({
		get: () => ({
			start() { throw new Error("no controller"); },
			wait() { throw new Error("no job"); },
		}),
	});
	const reporter = hub.begin({ agent: makeAgent(), mode: "regular", targetLabel: "current changes", onCancel() {} });
	assert.doesNotThrow(() => reporter.settle("completed", "Review finished"));
}

// ---------------------------------------------------------------------------
// Hub transport and line discipline
// ---------------------------------------------------------------------------

{
	const jobs = makeJobs();
	const events = makeEvents();
	const ctx = {
		get: (name) => name === "jobs" ? jobs : undefined,
		on: events.on,
		logger: { debug() {} },
	};
	const hub = createReviewProgressHub(ctx);
	const agent = makeAgent();
	const reporter = hub.begin({
		agent,
		mode: "deep",
		targetLabel: "changes against 'main'",
		onCancel: (reason) => { agent.cancel(reason); },
	});
	assert.equal(reporter.active, true);
	assert.match(jobs.specs[0].spec.label, /^Review \(deep\) · /);
	assert.equal(jobs.specs[0].spec.kind, "review");
	assert.equal(jobs.specs[0].spec.owner, agent.id);
	assert.match(jobs.specs[0].progress, /^Preparing · /);
	assert.equal(hub.statusOf(agent.id).phase, "Preparing");

	reporter.setPhase("Scan", "2/5 reviewers");
	reporter.line("R1 correctness started");
	reporter.line("R1 correctness started");
	reporter.line("Done: R1 correctness · 1 finding");
	reporter.warn("call budget spent");
	assert.equal(jobs.specs[0].progress, "Scan · Warning: call budget spent");
	assert.deepEqual(jobs.specs[0].lines, [
		"Preparing · changes against 'main'\n",
		"Scan · 2/5 reviewers\n",
		"R1 correctness started\n",
		"Done: R1 correctness · 1 finding\n",
		"Warning: call budget spent\n",
	], "phase changes log once; duplicate consecutive lines are dropped; warnings log and update the progress line");

	// A line cap ends the timeline but not the progress line.
	for (let index = 0; index < 200; index += 1) reporter.line(`line ${index}`);
	assert.ok(jobs.specs[0].lines.length <= 151, `the timeline is capped (got ${jobs.specs[0].lines.length})`);
	assert.match(jobs.specs[0].lines.at(-1), /activity continues/);

	// The awaited-wait loop keeps a waiter before settlement.
	await tick();

	reporter.settle("completed", "Report ready · 2 findings");
	await tick();
	assert.equal(jobs.specs[0].status, "completed");
	assert.equal(jobs.specs[0].detail, "Report ready · 2 findings");
	assert.equal(hub.statusOf(agent.id), undefined, "a settled reporter leaves the active map");

	// Cancellation runs the caller's cancel and settles killed.
	const second = hub.begin({ agent, mode: "regular", targetLabel: "current changes", onCancel: (reason) => agent.cancel(reason) });
	second.cancel("the user stopped it");
	await tick();
	assert.equal(agent.cancelled, 1);
	assert.equal(jobs.specs[1].status, "killed");
	assert.match(jobs.specs[1].detail, /Stopped · /);

	// closeAll settles anything still active.
	hub.begin({ agent, mode: "regular", targetLabel: "current changes", onCancel() {} });
	hub.closeAll("killed", "Review plugin unloaded");
	await tick();
	assert.equal(hub.statusOf(agent.id), undefined);
}

// ---------------------------------------------------------------------------
// Regular follower
// ---------------------------------------------------------------------------

{
	const jobs = makeJobs();
	const events = makeEvents();
	const ctx = {
		get: (name) => name === "jobs" ? jobs : undefined,
		on: events.on,
		logger: { debug() {} },
	};
	const hub = createReviewProgressHub(ctx);
	const agent = makeAgent();
	const reporter = hub.begin({ agent, mode: "regular", targetLabel: "current changes", onCancel() {} });
	const message = { id: "review-message-1" };
	followReviewTurn({ ctx, reporter, agent, message });

	// Nothing is attributed before the exact review message is claimed.
	events.emit("tools/result", { agent, name: "read", arguments: { file_path: "/repo/src/early.js" } }, { isError: false });
	assert.equal(jobs.specs[0].lines.includes("Reading src/early.js\n"), false);

	events.emit("agent/inbox/claimed", { agent, message, turn: 4 });
	assert.equal(hub.statusOf(agent.id).phase, "Reviewing");

	events.emit("tools/result", { agent, name: "read", arguments: { file_path: "/repo/src/auth.js" } }, { isError: false });
	events.emit("tools/result", { agent, name: "bash", arguments: { command: "git diff --stat" } }, { isError: false });
	events.emit("tools/result", { agent, name: "grep", arguments: { pattern: "parseToken" } }, { isError: false });
	events.emit("tools/result", { agent, name: "read", arguments: { file_path: "/repo/src/fail.js" } }, { isError: true, error: { message: "ENOENT" } });
	events.emit("agent/inbox/inserted", { agent, message: { id: "steer-1", source: { kind: "user" }, content: [{ type: "text", text: "focus" }] } });
	const lines = jobs.specs[0].lines;
	for (const expected of [
		"Reading src/auth.js\n",
		"Reading the diff\n",
		"Searching parseToken\n",
		"Failed: read · ENOENT\n",
		"Steering received\n",
	]) {
		assert.ok(lines.includes(expected), `the follower reports ${expected} (got ${JSON.stringify(lines)})`);
	}

	// A foreign session's claim/tool never joins this review.
	events.emit("agent/inbox/claimed", { agent: { id: "other" }, message, turn: 9 });
	events.emit("tools/result", { agent: { id: "other" }, name: "read", arguments: { file_path: "/repo/no.js" } }, { isError: false });
	assert.equal(lines.some((line) => line.includes("no.js")), false);

	// The turn end counts report headings and settles the job.
	events.emit("session/event", { id: agent.id }, { type: "turn/end", data: { turn: 4, reason: { kind: "completed" } } });
	await tick();
	assert.equal(hub.statusOf(agent.id), undefined);
	assert.equal(jobs.specs[0].status, "completed");
	assert.equal(jobs.specs[0].detail, "Report ready · 2 findings (P1 1 · P2 1)");
}

{
	// A discarded queued review message settles killed.
	const jobs = makeJobs();
	const events = makeEvents();
	const ctx = { get: () => jobs, on: events.on, logger: { debug() {} } };
	const hub = createReviewProgressHub(ctx);
	const agent = makeAgent();
	const reporter = hub.begin({ agent, mode: "regular", targetLabel: "current changes", onCancel() {} });
	const message = { id: "review-message-discarded" };
	followReviewTurn({ ctx, reporter, agent, message });
	events.emit("agent/inbox/discarded", { agent, message });
	await tick();
	assert.equal(jobs.specs[0].status, "killed");
	assert.match(jobs.specs[0].detail, /cancelled/);
}

console.log("progress: all assertions passed");
