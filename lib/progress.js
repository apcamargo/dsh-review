/**
 * Live review progress.
 *
 * The plugin reports its progress through one owned, observational background
 * job. The job is the transport, not work: the review itself stays in the
 * command handler and the fleet, and every call here is best-effort so a
 * missing jobs service, a rejected registration, or a broken stream can never
 * change the review.
 *
 * The client half reads the same job through `ctx.jobs` (the session-header
 * job list does too) and renders the progress line, the timeline, and the
 * final detail inside the review command card.
 *
 * @module @apcamargo/dsh-review/progress
 */

/** A live progress line stays readable and below the job UI's own truncation. */
const PROGRESS_CHARS = 200;

/** One line of the timeline. */
const LINE_CHARS = 180;

/** The timeline is a curated log, not a transcript. */
const MAX_LINES = 150;

/** How often the awaited-wait loop re-arms while a job is still running. */
const WAIT_WINDOW_MS = 5 * 60 * 1000;

/** The shared reporter used when no jobs service is composed. */
const NOOP_REPORTER = Object.freeze({
	active: false,
	setPhase() {},
	line() {},
	warn() {},
	settle() {},
	addCleanup() {},
	snapshot() { return undefined; },
	cancel() {},
});

/** Collapse whitespace, strip control characters, and cap one text field. */
function cleanText(value, maxChars) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/** A promise resolved by the reporter; the jobs registry owns the outcome. */
function deferred() {
	let resolve;
	const promise = new Promise((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

/**
 * Create the hub that owns every session's live review job.
 * @param ctx - the plugin context; `jobs` is read lazily and is optional.
 * @param options - `waitWindowMs` for tests; defaults to five minutes.
 * @returns `{ begin, end, closeAll, statusOf }`.
 */
export function createReviewProgressHub(ctx, options = {}) {
	const waitWindowMs = options.waitWindowMs ?? WAIT_WINDOW_MS;
	const active = new Map();
	/** Read the optional jobs service without making it a hard plugin dependency. */
	const jobsService = () => {
		try {
			return ctx?.get?.("jobs");
		} catch {
			return undefined;
		}
	};
	/** Log once per hub, not once per failed review. */
	let warnedMissing = false;
	const noteMissing = (reason) => {
		if (warnedMissing) return;
		warnedMissing = true;
		try {
			ctx?.logger?.debug?.(`review: live progress unavailable: ${reason}`);
		} catch { /* a logger failure is never the review's problem */ }
	};

	/**
	 * Start one session's live job and return its reporter.
	 * @param input - agent, mode, target label, cancel callback, and settings.
	 * @returns a reporter; the no-op reporter when jobs is unavailable.
	 */
	function begin({ agent, mode, targetLabel, onCancel }) {
		const sessionId = agent?.id;
		if (!sessionId) return NOOP_REPORTER;
		// One active review per session: a stale reporter must not outlive a
		// later begin (the durable record normally prevents this, but the live
		// job is independent of it).
		const previous = active.get(sessionId);
		if (previous !== undefined) previous.settle("killed", "Review superseded");
		const jobs = jobsService();
		if (jobs?.start === undefined || jobs?.wait === undefined) {
			noteMissing("no jobs service is composed in this deployment");
			return NOOP_REPORTER;
		}
		const label = cleanText(mode === "deep" ? `Review (deep) · ${targetLabel}` : `Review · ${targetLabel}`, 90);
		const settled = deferred();
		let handle;
		let settledFlag = false;
		let terminal = false;
		let phase = "Preparing";
		let progress = `Preparing · ${cleanText(targetLabel, PROGRESS_CHARS)}`;
		let status = "running";
		let lines = 0;
		let capped = false;
		let lastLine;
		let lastPhaseName = "";
		const cleanups = new Set();
		const result = { status: "completed", detail: "Review finished" };

		const reporter = {
			active: true,
			get jobId() { return handle?.id; },
			setPhase(nextPhase, detail) {
				if (settledFlag) return;
				const text = cleanText(nextPhase, 60);
				if (text.length === 0) return;
				const next = detail === undefined || cleanText(detail, PROGRESS_CHARS).length === 0
					? text
					: `${text} · ${cleanText(detail, PROGRESS_CHARS)}`;
				phase = text;
				progress = next;
				try { handle?.updateProgress(next); } catch { /* the job may have been force-settled */ }
				const phaseChanged = text !== lastPhaseName;
				lastPhaseName = text;
				if (phaseChanged) reporter.line(next);
			},
			line(text) {
				if (settledFlag) return;
				const line = cleanText(text, LINE_CHARS);
				if (line.length === 0) return;
				if (line === lastLine) return;
				if (lines >= MAX_LINES) {
					if (!capped) {
						capped = true;
						try { handle?.append("… activity continues in the progress line\n", { channel: "log" }); } catch { /* settled */ }
					}
					return;
				}
				lastLine = line;
				lines += 1;
				try { handle?.append(`${line}\n`, { channel: "log" }); } catch { /* the job may have been force-settled */ }
			},
			warn(text) {
				const line = `Warning: ${text}`;
				reporter.line(line);
				if (settledFlag) return;
				// Surface the warning on the collapsed row too; the next phase
				// update replaces the detail, while the timeline keeps the line.
				progress = `${phase} · ${cleanText(line, PROGRESS_CHARS)}`;
				try { handle?.updateProgress(progress); } catch { /* the job may have been force-settled */ }
			},
			settle(nextStatus, detail) {
				if (settledFlag) return;
				settledFlag = true;
				status = nextStatus;
				result.status = nextStatus;
				result.detail = cleanText(detail, PROGRESS_CHARS) || statusText(nextStatus);
				try { handle?.updateProgress(result.detail); } catch { /* settled */ }
				for (const cleanup of cleanups) {
					cleanups.delete(cleanup);
					try { cleanup(); } catch { /* a cleanup failure is never the review's problem */ }
				}
				if (active.get(sessionId) === reporter) active.delete(sessionId);
				settled.resolve({ status: nextStatus, detail: result.detail });
			},
			addCleanup(fn) {
				if (typeof fn !== "function") return;
				if (settledFlag) {
					try { fn(); } catch { /* already settling */ }
					return;
				}
				cleanups.add(fn);
			},
			snapshot() {
				return { phase, progress, status };
			},
			cancel(reason) {
				if (settledFlag) return;
				try { onCancel?.(reason); } catch { /* cancellation is best-effort */ }
				reporter.line(`Stopped · ${cleanText(reason, 120) || "cancelled"}`);
				reporter.settle("killed", `Stopped · ${cleanText(reason, 120) || "cancelled"}`);
			},
		};
		// One read of the job handle: `run` executes synchronously inside start.
		let started;
		try {
			started = jobs.start({
				kind: "review",
				label,
				owner: sessionId,
				outputLimitBytes: 64 * 1024,
				run(job) {
					handle = job;
					return {
						cancel: (reason) => reporter.cancel(reason),
						done: settled.promise,
					};
				},
			});
		} catch (error) {
			noteMissing(`job registration failed: ${error?.message ?? error}`);
			return NOOP_REPORTER;
		}
		if (handle === undefined) {
			// A jobs implementation that returns no handle cannot carry progress;
			// the job (if one started) still settles when the review ends.
			noteMissing("the jobs service started a job without a handle");
			active.set(sessionId, reporter);
			return reporter;
		}
		active.set(sessionId, reporter);
		reporter.setPhase("Preparing", targetLabel);
		// Keep a waiter on the job so tool-jobs suppresses its completion notice
		// (`awaited: true`). The loop re-arms on timeout; it stops once the
		// registry shows a terminal status or the reporter settles.
		const keepAwaited = async () => {
			while (!settledFlag && !terminal) {
				let view;
				try {
					view = await jobs.wait(started, waitWindowMs, sessionId);
				} catch {
					return;
				}
				if (view === undefined) return;
				if (view.status === "running" || view.status === "stopping") continue;
				terminal = true;
				return;
			}
		};
		// Attach the first wait synchronously after registration: the job cannot
		// settle before the next turn, and a waiter registered here is what makes
		// tool-jobs treat the eventual settlement as already collected.
		if (started !== undefined) void keepAwaited();
		return reporter;
	}

	/** Settle one session's reporter, if any. */
	function end(sessionId, status, detail) {
		const reporter = active.get(sessionId);
		if (reporter === undefined) return;
		reporter.settle(status, detail);
	}

	/** Settle every reporter (plugin unload). */
	function closeAll(status, detail) {
		for (const reporter of [...active.values()]) reporter.settle(status, detail);
		active.clear();
	}

	/** The last reported state for `/review status`, when a reporter exists. */
	function statusOf(sessionId) {
		return active.get(sessionId)?.snapshot();
	}

	return { begin, end, closeAll, statusOf };
}

/** User-facing text for a terminal job status. */
function statusText(status) {
	if (status === "completed") return "Review finished";
	if (status === "failed") return "Review failed";
	return "Review stopped";
}

/** The moderation's report counts, shared by the verify timeline and the gate. */
export function verificationCounts(classified) {
	return {
		reportable: classified?.reportable?.length ?? 0,
		withheld: classified?.withheld?.length ?? 0,
		dismissed: classified?.dismissed?.length ?? 0,
		simplifications: (classified?.simplifications ?? []).filter((finding) => finding.outcome === "confirmed").length,
	};
}

/** The concise verified-report line used when the report is ready. */
export function deepReportSummary(classified) {
	const counts = verificationCounts(classified);
	const findings = `${counts.reportable} finding${counts.reportable === 1 ? "" : "s"}`;
	const simplifications = counts.simplifications === 0
		? ""
		: ` · ${counts.simplifications} simplification${counts.simplifications === 1 ? "" : "s"}`;
	return `${findings}${simplifications}`;
}

/** One short file label relative to the session cwd when possible. */
function relativePath(cwd, value) {
	const file = typeof value === "string" ? value : "";
	if (!file) return "a file";
	if (!cwd) return cleanText(file, 70);
	const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`;
	return cleanText(file.startsWith(prefix) ? file.slice(prefix.length) : file, 70);
}

/** A command label: the command's first line, capped. */
function commandLabel(value) {
	const command = typeof value === "string" ? value.split("\n")[0].trim() : "";
	return cleanText(command, 70) || "a command";
}

/** Whether a bash command inspects the change rather than doing something else. */
function isGitReadCommand(command) {
	return /(^|[\s;&|])git(\s+-C\s+\S+|\s+--git-dir(=\S+)?|\s+--work-tree(=\S+)?)?\s+(diff|status|show|log|merge-base|rev-parse|cat-file|blame|ls-files)\b/.test(command);
}

/** One tool result's user-facing line and progress text. */
function describeTool(exec) {
	const args = exec?.arguments ?? {};
	const name = exec?.name;
	if (name === "read" || name === "read_image") {
		const path = relativePath(exec?.agent?.session?.header?.cwd, args.file_path ?? args.path);
		return { line: `Reading ${path}`, detail: `reading ${path}` };
	}
	if (name === "grep") {
		const pattern = cleanText(args.pattern ?? args.query, 50) || "the codebase";
		return { line: `Searching ${pattern}`, detail: `searching ${pattern}` };
	}
	if (name === "glob") {
		const pattern = cleanText(args.pattern, 50) || "the files";
		return { line: `Searching ${pattern}`, detail: `searching ${pattern}` };
	}
	if (name === "bash" || name === "pwsh") {
		const command = commandLabel(args.command);
		if (isGitReadCommand(command)) return { line: "Reading the diff", detail: "reading the diff" };
		return { line: `Running ${command}`, detail: `running ${command}` };
	}
	return { line: `Using ${name ?? "a tool"}`, detail: `using ${name ?? "a tool"}` };
}

/**
 * Follow the reviewer turn that produces one regular review report.
 *
 * The follower starts before the follow-up is queued and matches the exact
 * message id, so tool results from earlier turns are never attributed to the
 * review. Every listener is removed when the reporter settles (including
 * `/end-review`, an error, or plugin unload).
 *
 * @param input - `{ ctx, reporter, agent, message }`.
 * @returns a detach function (also registered on the reporter).
 */
export function followReviewTurn({ ctx, reporter, agent, message }) {
	if (!reporter?.active || ctx?.on === undefined || !agent?.id || !message?.id) return () => {};
	const sessionId = agent.id;
	let turn;
	let following = false;
	let detached = false;
	const disposers = [];
	const detach = () => {
		if (detached) return;
		detached = true;
		for (const dispose of disposers.splice(0)) {
			try { dispose(); } catch { /* a listener failure is never the review's problem */ }
		}
	};
	reporter.addCleanup(detach);
	const listen = (event, listener) => {
		disposers.push(ctx.on(event, listener));
	};
	listen("agent/inbox/claimed", ({ agent: claimedAgent, message: claimed, turn: claimedTurn }) => {
		if (claimedAgent?.id !== sessionId || claimed?.id !== message.id) return;
		turn = claimedTurn;
		following = true;
		reporter.setPhase("Reviewing", "gathering the change");
	});
	listen("agent/inbox/discarded", ({ agent: discardedAgent, message: discarded }) => {
		if (discardedAgent?.id !== sessionId || discarded?.id !== message.id) return;
		reporter.settle("killed", "Stopped · review message cancelled");
	});
	listen("agent/inbox/inserted", ({ agent: insertedAgent, message: inserted }) => {
		if (insertedAgent?.id !== sessionId || !following || inserted?.source?.kind !== "user") return;
		reporter.line("Steering received");
	});
	listen("tools/result", (exec, result) => {
		if (!following || exec?.agent?.id !== sessionId) return;
		if (exec.name === "deep_review_scan" || exec.name === "deep_review_verify") return;
		if (result?.isError === true) {
			reporter.line(`Failed: ${exec.name ?? "a tool"} · ${cleanText(result.error?.message ?? "the tool failed", 100)}`);
			return;
		}
		try {
			const described = describeTool(exec);
			reporter.setPhase("Reviewing", described.detail);
			reporter.line(described.line);
		} catch { /* a shape change degrades to no line */ }
	});
	listen("session/event", (session, event) => {
		if (!following || session?.id !== sessionId || event?.type !== "turn/end" || event.data?.turn !== turn) return;
		following = false;
		const reason = event.data?.reason;
		if (reason?.kind === "completed") {
			reporter.settle("completed", reportReadyLine(agent));
		} else if (reason?.kind === "aborted" || reason?.kind === "interrupted") {
			reporter.settle("killed", `Stopped · ${reason.kind}`);
		} else {
			reporter.settle("failed", `Failed · ${reason?.kind ?? "the turn ended"}`);
		}
		detach();
	});
	listen("agent/error", ({ agent: erroredAgent }) => {
		if (erroredAgent?.id !== sessionId || !following) return;
		reporter.line("Failed: the reviewer step errored; waiting for the turn to close");
	});
	listen("agent/disposed", ({ agent: disposedAgent }) => {
		if (disposedAgent?.id !== sessionId) return;
		reporter.settle("killed", "Stopped · the reviewer agent was disposed");
		detach();
	});
	return detach;
}

/** Count the report's priority headings and render the live report-ready line. */
function reportReadyLine(agent) {
	try {
		const messages = agent?.session?.deriveMessages?.() ?? [];
		let text = "";
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message?.role !== "assistant") continue;
			text = (message.content ?? []).map((block) => block.type === "text" ? block.text : "").join("\n");
			break;
		}
		const counts = { P0: 0, P1: 0, P2: 0, P3: 0 };
		// Both report shapes: the mandated bold finding bullet and the older
		// heading subheader, so either report style counts.
		for (const match of text.matchAll(/^[ \t]*[-*][ \t]*\*\*\[P([0-3])\]|^#{1,6}\s*\[P([0-3])\]/gm)) counts[`P${match[1] ?? match[2]}`] += 1;
		const total = counts.P0 + counts.P1 + counts.P2 + counts.P3;
		if (total === 0) return "Report ready · no findings tagged";
		const parts = ["P0", "P1", "P2", "P3"].filter((level) => counts[level] > 0).map((level) => `${level} ${counts[level]}`);
		return `Report ready · ${total} finding${total === 1 ? "" : "s"} (${parts.join(" · ")})`;
	} catch {
		return "Report ready";
	}
}
