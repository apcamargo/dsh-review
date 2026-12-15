window.__ModuleLoader__.load({
	id: "@apcamargo/dsh-review",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		let primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		//#region client/review-client.js
		/**
		 * Client half of the review plugin.
		 *
		 * The harness deliberately keeps the composer quiet about admitted
		 * commands: a handler error only renders as the command flow node
		 * (`dsh-client-ui-commands` returns `success` to the composer for any
		 * admitted command without attachments). That node is also the ONLY
		 * error surface, and it disappears entirely while a session is still
		 * blank — the conversation view returns `null` until the first
		 * `turn/start`, so a failed `/review` in a fresh session shows nothing
		 * at all.
		 *
		 * This half restores visibility without touching the harness:
		 *
		 * 1. A `command/executed` listener routes review command errors to the
		 *    composer's notice channel, which renders in every phase including
		 *    the blank hero state — the failure is acknowledged immediately at
		 *    the input.
		 * 2. A `conversation.chat.commandview` keyed slot replaces the generic
		 *    command card for `review` with one built on the same primitives
		 *    the generic card uses (`DisclosureRow`, the API icon, the
		 *    shimmer): a quiet 14px/13px row titled with the command name,
		 *    summarizing the FIRST line of the outcome text, and expanding the
		 *    remaining lines beneath as a parameters table plus plain-flow
		 *    context lines. The text contract is owned by the producer — its
		 *    canonical description is the layered start-message comment in
		 *    `lib/commands.js`; this half only renders it (known parameter
		 *    labels as table rows, `Warning:` in the error color, `Next:` as
		 *    the consumed action line, everything else as prose). The
		 *    settled-error state stays the loud, always-expanded, full-text
		 *    failure card.
		 * 3. A decorator turns the report's `[P0]`..`[P3]` finding indicators
		 *    into per-level colored chips in the Web UI — it wraps the tag
		 *    characters in styled inline spans inside settled report finding
		 *    lines (bold text; headings as the fallback) only, so the text
		 *    itself, and therefore the Copy action, the session log, and
		 *    terminal front-ends, keep the plain tags.
		 *
		 * @module @apcamargo/dsh-review/client
		 */

		/** Review commands whose settled errors this half surfaces. */
		const REVIEW_COMMANDS = new Set(["review", "end-review"]);

		/** Card copy, hardcoded: the plugin ships English-only today. */
		const COPY = {
			failedTitle: "Review failed",
			running: "Preparing review…",
			done: "Review started",
			commandTitle: "Command"
		};

		/** Card styling; injected once per document, mirroring the built-in CSS-module pattern. The row metrics
		 * replicate the generic command card's (the 14px API icon in its 16px leading box, a 14px/400 tertiary
		 * title, the 2px separator, a 13px secondary one-line summary on a 24px row). The expanded body is a
		 * chrome-less scroll wrapper (the same 260px bound every chat expansion keeps) holding a real
		 * parameters table and the context lines as plain flow; the table copies the harness's own small
		 * parameters table (the subagent settings depthTable: hairline block borders and row rules, no card
		 * chrome, `th scope="row"` primary/500 labels), with one documented deviation: font-size 12px, because
		 * the card context is not the settings page. The priority-tag chip rules ride the same tag and are
		 * computed at injection time by `priorityTagCss()`, not interpolated here: this constant evaluates
		 * before the priority-tags region below declares its palette. */
		const CSS = `
.dshr-view{flex-direction:column;display:flex}
.dshr-leading{flex-shrink:0}
.dshr-title{font-weight:400}
.dshr-sep{background:var(--dsw-alias-label-caption);border-radius:1px;flex:none;width:2px;height:2px;margin:0 8px}
.dshr-summary{min-width:0;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));text-overflow:ellipsis;white-space:nowrap;flex:auto;overflow:hidden}
.dshr-summaryWarn{color:var(--dsw-alias-state-error-primary)}
.dshr-visuallyHidden{clip:rect(0 0 0 0);white-space:nowrap;width:1px;height:1px;position:absolute;overflow:hidden}
.dshr-body{max-height:260px;margin:6px 0 4px 4px;font-size:12px;line-height:18px;overflow:auto}
.dshr-table{border-collapse:collapse;border-block:.5px solid var(--dsw-alias-border-l2);width:100%;font:inherit;text-align:left;margin:8px 0 4px}
.dshr-table th,.dshr-table td{vertical-align:top;padding:6px 0}
.dshr-table th{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);font-weight:500;padding-right:8px;text-align:left}
.dshr-table tr+tr{border-top:.5px solid var(--dsw-alias-border-l2)}
.dshr-table td{color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dshr-num{font-family:var(--dsh-font-family-code,monospace);font-variant-numeric:tabular-nums}
.dshr-context{border-top:.5px solid var(--dsw-alias-border-l2);margin:8px 0 4px;padding-top:8px;display:flex;flex-direction:column;gap:3px}
.dshr-note{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dshr-warn{color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.dshr-next{color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dshr-liveLog{display:flex;flex-direction:column;gap:4px;min-width:0;border-top:.5px solid var(--dsw-alias-border-l2);padding:8px 16px 12px 40px}
.dshr-liveEvents{display:flex;flex-direction:column;gap:2px;min-width:0;max-height:240px;overflow-y:auto;overscroll-behavior:contain}
.dshr-liveEvent{flex:none;display:flex;align-items:flex-start;gap:8px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dshr-liveEventDot{border-radius:50%;flex:none;width:6px;height:6px;margin-top:6px;background:var(--dsw-alias-state-idle-primary)}
.dshr-liveEvent[data-kind=success] .dshr-liveEventDot{background:var(--dsw-alias-state-success-primary)}
.dshr-liveEvent[data-kind=warn] .dshr-liveEventDot{background:var(--dsw-alias-state-warn-primary)}
.dshr-liveEvent[data-kind=error] .dshr-liveEventDot{background:var(--dsw-alias-state-error-primary)}
.dshr-liveEventText{min-width:0;overflow-wrap:anywhere}
.dshr-liveGap{color:var(--dsw-alias-state-warn-primary);font-size:12px;line-height:18px}
.dshr-review{border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-turn-trigger-bg,var(--dsw-alias-markdown-code-block));min-width:0;overflow:hidden}
.dshr-reviewHead{box-sizing:border-box;width:100%;color:var(--dsw-alias-label-tertiary);font:inherit;text-align:left;background:0 0;border:0;align-items:center;gap:10px;padding:12px 16px;display:flex}
.dshr-reviewStatusIcon{flex:none;width:16px;height:16px;color:inherit;display:inline-flex;align-items:center;justify-content:center}
.dshr-reviewState[data-state=ongoing]{color:var(--dsw-alias-brand-primary)}
.dshr-reviewStatusText{flex:1;align-items:baseline;gap:8px;min-width:0;display:flex}
.dshr-reviewPhase{flex:none;max-width:45%;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size,14px);font-weight:500;line-height:calc(20px + var(--dsh-content-font-delta,0px));text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
.dshr-reviewHead[data-state=running] .dshr-reviewPhase{color:var(--dsw-alias-brand-primary)}
.dshr-review[data-state=success] .dshr-reviewPhase{color:var(--dsw-alias-state-success-primary)}
.dshr-review[data-state=warn] .dshr-reviewPhase{color:var(--dsw-alias-state-warn-primary)}
.dshr-review[data-state=error] .dshr-reviewPhase{color:var(--dsw-alias-state-error-primary)}
.dshr-reviewMeta{flex:auto;min-width:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
.dshr-reviewActions{flex:none;align-items:center;gap:6px;margin-left:auto;display:flex}
.dshr-reviewTime{color:inherit;font-size:12px;line-height:18px;flex:none;font-variant-numeric:tabular-nums}
.dshr-reviewToggle{width:24px;height:24px;color:var(--dsw-alias-label-tertiary);cursor:pointer;background:0 0;border:0;border-radius:var(--dsw-radius-sm);flex:none;justify-content:center;align-items:center;padding:0;display:inline-flex}
.dshr-reviewToggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dshr-reviewChevron{box-sizing:border-box;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;flex:none;width:7px;height:7px;margin-top:-4px;transform:rotate(45deg);transition:transform .1s}
.dshr-reviewChevron[data-open=true]{margin-top:3px;transform:rotate(225deg)}
.dshr-reviewMeter{height:2px;border-radius:1px;background:var(--dsw-alias-border-l1);overflow:hidden;margin:-4px 16px 10px 40px}
.dshr-reviewFill{display:block;height:100%;background:var(--dsw-alias-brand-primary);transition:width .2s ease}
.dshr-reviewRequest{border-top:.5px solid var(--dsw-alias-border-l2);padding:12px 16px 12px 40px}
.dshr-reviewRequestText{white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;font:var(--dsw-font-xxs-12);overflow:auto;margin:0;color:var(--dsw-alias-label-secondary)}
@media (prefers-reduced-motion:reduce){.dshr-reviewFill{transition:none}.dshr-reviewChevron{transition:none}}
.dshr-failure{--dsw-elevation-stroke-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);border-radius:var(--dsw-radius-md,8px);overflow:hidden}
.dshr-failureHead{align-items:center;gap:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);padding:8px 12px;display:flex}
.dshr-failureTitle{color:var(--dsw-alias-state-error-primary);font-size:12px;font-weight:600;letter-spacing:.4px;text-transform:uppercase}
.dshr-failureCommand{color:var(--dsw-alias-label-tertiary);font-family:var(--dsh-font-family,monospace);font-size:12px;margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshr-failureText{color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;margin:0;padding:10px 12px;white-space:pre-wrap;word-break:break-word}
.dshr-failureHint{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;padding:0 12px 10px}
`;
		const CSS_TAG_ID = "@apcamargo/dsh-review/lib/client.css";
		function injectStyles() {
			if (typeof document === "undefined") return null;
			const existing = document.querySelector("style[data-plugin-css=" + JSON.stringify(CSS_TAG_ID) + "]");
			if (existing !== null) return existing;
			const tag = document.createElement("style");
			tag.dataset.plugin = "@apcamargo/dsh-review";
			tag.dataset.pluginCss = CSS_TAG_ID;
			// The priority-tag chip rules ride the same tag; they are computed
			// here rather than interpolated into CSS because the palette lives
			// in the priority-tags region below.
			tag.textContent = CSS + priorityTagCss();
			document.head.appendChild(tag);
			return tag;
		}

		/** One `command.name [args]` label for the failure card header and the notice prefix. */
		function commandLabel(command) {
			const name = command?.name ?? "review";
			const args = typeof command?.args === "string" && command.args.trim().length > 0 ? ` ${command.args.trim()}` : "";
			return `/${name}${args}`;
		}

		/** A value token that reads as a quantity (`15`, `1860s`, `2.5x`); quantities render in the code
		 * face with tabular numerals, the way the harness sets durations and counts apart. */
		const QUANTITY = /^\d[\d.,]*[a-zA-Z%]*$/;

		/** One value string as text and quantity spans, spaces preserved. */
		function valueNodes(value) {
			const nodes = [];
			value.split(" ").forEach((token, index) => {
				if (index > 0) nodes.push(" ");
				nodes.push(QUANTITY.test(token) ? (0, react_jsx_runtime.jsx)("span", { className: "dshr-num", children: token }, index) : token);
			});
			return nodes;
		}

		/** The body labels that render as parameters-table rows. The allowlist is the contract's safety
		 * rail: any future `Word: …` line that is not a parameter degrades to prose instead of becoming
		 * a fake table row (the /review status output, whose lines all carry labels, renders as prose
		 * through exactly this rule). */
		const PARAMETER_LABELS = new Set([
			"Reviewers",
			"Verifier runs",
			"Workers at once",
			"Worker time cap",
			"Reviewer time cap",
			"Verifier time cap",
			"Worker retries",
			"Reviewer retries",
			"Verifier retries",
			"Call budget",
			"Mode"
		]);

		/**
		 * The expandable detail body: every outcome-text line after the first,
		 * laid out by the text contract whose canonical description lives at the
		 * producer (the layered start-message comment in `lib/commands.js`).
		 * Known parameter labels become rows of the parameters table; the
		 * `Warning:` line renders verbatim in the error color; the `Next:` line
		 * renders as the action line with its label consumed; every other line
		 * renders as prose. The table is omitted when no parameter row exists.
		 * @param props - `lines`: the body lines (line 1 is already the summary).
		 * @returns the body element: an optional table and the context block.
		 */
		function SummaryBody({ lines }) {
			const rows = [];
			const warns = [];
			const notes = [];
			let next;
			for (const line of lines) {
				if (line.startsWith("Warning:")) {
					warns.push({ className: "dshr-warn", text: line });
					continue;
				}
				if (line.startsWith("Next:")) {
					next = { className: "dshr-next", text: line.slice("Next:".length).trim() };
					continue;
				}
				const match = /^([^:]{1,40}): (.*)$/.exec(line);
				if (match !== null && PARAMETER_LABELS.has(match[1])) {
					rows.push({ label: match[1], value: match[2] });
					continue;
				}
				notes.push({ className: "dshr-note", text: line });
			}
			// Below the table the warning leads (it qualifies the parameters
			// above), the prose lines keep their emission order, and the action
			// line closes.
			const context = [...warns, ...notes, ...(next === undefined ? [] : [next])];
			return (0, react_jsx_runtime.jsxs)("div", {
				className: "dshr-body",
				children: [
					rows.length > 0 ? (0, react_jsx_runtime.jsx)("table", {
						className: "dshr-table",
						children: (0, react_jsx_runtime.jsx)("tbody", {
							children: rows.map((row, index) => (0, react_jsx_runtime.jsxs)("tr", {
								children: [
									(0, react_jsx_runtime.jsx)("th", { scope: "row", children: row.label }, `k${index}`),
									(0, react_jsx_runtime.jsx)("td", { children: valueNodes(row.value) }, `v${index}`)
								]
							}, index))
						})
					}) : undefined,
					context.length > 0 ? (0, react_jsx_runtime.jsx)("div", {
						className: "dshr-context",
						children: context.map((entry, index) => (0, react_jsx_runtime.jsx)("div", { className: entry.className, children: entry.text }, index))
					}) : undefined
				]
			});
		}

		/** The live event label's visual kind. */
		function eventKind(line) {
			if (line.startsWith("Failed:") || line.startsWith("Warning:")) return "error";
			if (line.startsWith("Retry:")) return "warn";
			if (line.startsWith("Done:")) return "success";
			return "neutral";
		}

		/** Split a `Phase · detail` progress line into its two display fields. */
		function splitPhase(progress) {
			const text = typeof progress === "string" ? progress.trim() : "";
			if (text.length === 0) return { phase: "", meta: "" };
			const index = text.indexOf(" · ");
			if (index < 0) return { phase: text, meta: "" };
			return { phase: text.slice(0, index), meta: text.slice(index + 3) };
		}

		/** The leading `done/total` ratio of a progress meta string, when it has
		 * one. A ratio deeper in the text belongs to a path, a grep pattern or a
		 * command fragment, never to progress, so the meter requires the ratio to
		 * open the meta (the deep producers lead with it). */
		function progressRatio(meta) {
			const match = /^(\d+)\s*\/\s*(\d+)/.exec(typeof meta === "string" ? meta : "");
			if (match === null) return undefined;
			const total = Number(match[2]);
			const done = Number(match[1]);
			if (!Number.isSafeInteger(total) || !Number.isSafeInteger(done) || total <= 0 || done < 0) return undefined;
			return { done: Math.min(done, total), total };
		}

		/** The latest review job started at or after the command row's time. */
		/**
		 * The review job that belongs to one review trigger. The job starts
		 * before the trigger message is admitted, so the newest review job at or
		 * before the trigger time is the match; a running job is the fallback for
		 * a clock-skewed start.
		 */
		function selectTriggerReviewJob(rows, time) {
			if (!Array.isArray(rows)) return undefined;
			let selected;
			for (const row of rows) {
				if (row?.kind !== "review") continue;
				if (typeof time === "number" && Number.isFinite(time) && typeof row.startedAt === "number" && row.startedAt > time) continue;
				if (selected === undefined || (row.startedAt ?? 0) > (selected.startedAt ?? 0)) selected = row;
			}
			if (selected !== undefined) return selected;
			for (const row of rows) {
				if (row?.kind !== "review" || (row.status !== "running" && row.status !== "stopping")) continue;
				if (selected === undefined || (row.startedAt ?? 0) > (selected.startedAt ?? 0)) selected = row;
			}
			return selected;
		}

		/** The review trigger's title, which doubles as the live status. */
		function reviewTitle(job) {
			if (job === undefined) return "Review requested";
			if (job.status === "running" || job.status === "stopping") return "Review in progress";
			if (job.status === "completed") return "Review completed";
			if (job.status === "failed") return "Review failed";
			return "Review stopped";
		}

		/** A compact local clock for the review trigger. */
		function formatReviewClock(time) {
			const date = new Date(time);
			if (Number.isNaN(date.getTime())) return "";
			const pad = (value) => String(value).padStart(2, "0");
			const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
			const now = new Date();
			return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
				? clock
				: `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
		}

		/** The header clock's `mm:ss`, or `h:mm:ss` once the review passes an hour. */
		function formatReviewDuration(ms) {
			const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
			const pad = (value) => String(value).padStart(2, "0");
			const hours = Math.floor(total / 3600);
			const minutes = Math.floor(total / 60) % 60;
			const seconds = total % 60;
			return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
		}

		/**
		 * The header's elapsed-time clock. It ticks once a second while the job
		 * is live and rests on the job's settled `finishedAt` afterwards, so a
		 * page reload of a finished review still shows its total. The interval
		 * lives here, not in the card, so a tick re-renders only this node and
		 * never the log beneath it.
		 */
		function ReviewClock({ start, end, live, title }) {
			const [now, setNow] = (0, react.useState)(() => Date.now());
			(0, react.useEffect)(() => {
				if (!live) return undefined;
				setNow(Date.now());
				if (typeof setInterval !== "function") return undefined;
				const timer = setInterval(() => { setNow(Date.now()); }, 1000);
				return () => {
					if (typeof clearInterval === "function") clearInterval(timer);
				};
			}, [live]);
			const stop = live || !Number.isFinite(end) ? now : end;
			const text = Number.isFinite(start) ? formatReviewDuration(stop - start) : "";
			return (0, react_jsx_runtime.jsx)("span", { className: "dshr-reviewTime", title, children: text });
		}

		/** The review request's durable text, kept behind the trigger's disclosure. */
		function reviewRequestText(content) {
			return (Array.isArray(content) ? content : [])
				.map((block) => block?.type === "text" ? block.text : `[${block?.type ?? "block"}]`)
				.join("\n");
		}

		/** Pin a scroll container to its newest line. */
		function scrollToEnd(element) {
			if (element === null || element === undefined) return;
			element.scrollTop = element.scrollHeight;
		}

		/** The job status that colors the current-step header. */
		function reviewState(job) {
			if (job === undefined) return "idle";
			if (job.status === "running" || job.status === "stopping") return "running";
			if (job.status === "completed") {
				const text = `${job.progress ?? ""} ${job.detail ?? ""}`;
				return text.includes("Warning:") || text.includes("incomplete") ? "warn" : "success";
			}
			if (job.status === "failed") return "error";
			if (job.status === "killed") return "warn";
			return "idle";
		}

		/** Map the card state to the `StateDot` primitive's state vocabulary. */
		function reviewDotState(state) {
			if (state === "running") return "ongoing";
			if (state === "success") return "done";
			if (state === "warn") return "warning";
			if (state === "error") return "error";
			return "idle";
		}

		/** The live log; every observed line is rendered oldest first and auto-scrolled. */
		function ReviewLive({ job, observed }) {
			const observedText = typeof observed?.text === "string" ? observed.text : "";
			const lines = observedText.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
			const logRef = (0, react.useRef)(null);
			(0, react.useEffect)(() => {
				scrollToEnd(logRef.current);
			}, [observedText]);
			return (0, react_jsx_runtime.jsxs)("div", {
				className: "dshr-liveLog",
				children: [
					(0, react_jsx_runtime.jsx)("div", {
						className: "dshr-liveEvents",
						ref: logRef,
						children: lines.map((line, index) => {
							const kind = eventKind(line);
							return (0, react_jsx_runtime.jsxs)("div", {
								className: "dshr-liveEvent",
								"data-kind": kind,
								children: [
									(0, react_jsx_runtime.jsx)("span", { className: "dshr-liveEventDot", "aria-hidden": true }),
									(0, react_jsx_runtime.jsx)("span", { className: kind === "error" ? "dshr-liveEventText dshr-warn" : "dshr-liveEventText", children: line })
								]
							}, index);
						})
					}),
					observed?.gapBefore === true ? (0, react_jsx_runtime.jsx)("div", { className: "dshr-liveGap", children: "Earlier output was dropped from the live log." }) : undefined
				]
			});
		}

		/**
		 * The review trigger card. It replaces the generic turn-trigger card for
		 * review follow-up messages; the single header is the current step (a
		 * spinner while running, colored by state), and the log sits directly
		 * below it, always visible.
		 */
		function ReviewProgressNode({ node, sessionId, useJobs, watchReviewRows, observeReview }) {
			const data = node?.data ?? {};
			const useJobsHook = typeof useJobs === "function" ? useJobs : () => undefined;
			const rows = useJobsHook((state) => state?.rows?.[sessionId]) ?? [];
			// The `/end-review` wrap-up is not a review run; it gets its own
			// header but no second copy of the finished log.
			const wrapUp = data.form === "end-review";
			const job = wrapUp ? undefined : selectTriggerReviewJob(rows, data.time);
			const observed = useJobsHook((state) => job === undefined ? undefined : state?.observed?.[job.id]);
			const [open, setOpen] = (0, react.useState)(false);
			(0, react.useEffect)(() => {
				if (typeof watchReviewRows !== "function" || sessionId === undefined) return undefined;
				return watchReviewRows(sessionId);
			}, [sessionId, watchReviewRows]);
			(0, react.useEffect)(() => {
				if (job === undefined || typeof observeReview !== "function" || sessionId === undefined) return undefined;
				return observeReview(sessionId, job.id);
			}, [job?.id, observeReview, sessionId]);
			const jobText = job?.progress ?? job?.detail ?? "";
			const { phase, meta } = splitPhase(jobText);
			const ratio = progressRatio(meta);
			const state = reviewState(job);
			const live = state === "running";
			const dotState = reviewDotState(state);
			const title = wrapUp ? "Review wrap-up" : job === undefined ? "Review requested" : phase || reviewTitle(job);
			const request = reviewRequestText(data.content);
			const time = formatReviewClock(data.time);
			// A review run's clock counts up from the job's own registration; the
			// wrap-up (no run) keeps the static message time.
			const clocked = job !== undefined && !wrapUp;
			return (0, react_jsx_runtime.jsxs)("section", {
				className: "dshr-review",
				"data-review-progress": true,
				"data-state": state,
				children: [
					(0, react_jsx_runtime.jsxs)("header", {
						className: "dshr-reviewHead",
						"data-state": state,
						children: [
							(0, react_jsx_runtime.jsx)("span", {
								className: "dshr-reviewStatusIcon",
								"aria-hidden": true,
								children: (0, react_jsx_runtime.jsx)(primitives.StateDot, { state: dotState, className: "dshr-reviewState" })
							}),
							(0, react_jsx_runtime.jsxs)("div", {
								className: "dshr-reviewStatusText",
								role: "status",
								"aria-live": "polite",
								"aria-atomic": "true",
								children: [
									(0, react_jsx_runtime.jsx)("span", { className: "dshr-reviewPhase", children: title }),
									meta.length > 0 ? (0, react_jsx_runtime.jsx)("span", { className: "dshr-reviewMeta", children: meta }) : undefined
								]
							}),
							(0, react_jsx_runtime.jsxs)("div", {
								className: "dshr-reviewActions",
								children: [
									clocked ? (0, react_jsx_runtime.jsx)(ReviewClock, {
										start: typeof job.startedAt === "number" ? job.startedAt : data.time,
										end: job.finishedAt,
										live,
										title: time.length > 0 ? `Started ${time}` : undefined
									}) : time.length > 0 ? (0, react_jsx_runtime.jsx)("time", { className: "dshr-reviewTime", children: time }) : undefined,
									(0, react_jsx_runtime.jsx)("button", {
										className: "dshr-reviewToggle",
										type: "button",
										"aria-expanded": open,
										"aria-label": open ? "Hide review request" : "Show review request",
										onClick: () => { setOpen(!open); },
										children: (0, react_jsx_runtime.jsx)("span", { className: "dshr-reviewChevron", "data-open": open ? "true" : "false", "aria-hidden": true })
									})
								]
							})
						]
					}),
					ratio !== undefined && live ? (0, react_jsx_runtime.jsx)("div", {
						className: "dshr-reviewMeter",
						role: "progressbar",
						"aria-valuemin": 0,
						"aria-valuemax": ratio.total,
						"aria-valuenow": ratio.done,
						"aria-label": `${title} progress`,
						children: (0, react_jsx_runtime.jsx)("span", { className: "dshr-reviewFill", style: { width: `${Math.round((ratio.done / ratio.total) * 100)}%` } })
					}) : undefined,
					job !== undefined ? (0, react_jsx_runtime.jsx)(ReviewLive, { job, observed }) : undefined,
					open && request.length > 0 ? (0, react_jsx_runtime.jsx)("div", {
						className: "dshr-reviewRequest",
						children: (0, react_jsx_runtime.jsx)("pre", { className: "dshr-reviewRequestText", children: request })
					}) : undefined
				]
			});
		}

		/**
		 * Claim the review follow-up message exclusively so the host's generic
		 * "Execution requested" turn-trigger card is not created for it; the
		 * review-progress node is the only card at that position.
		 */
		const reviewProgressDefinition = {
			kind: "review-progress",
			target: "chat",
			match: (event) => {
				if (event.type !== "user/message" || event.surfaceOp !== "append") return null;
				const source = event.data?.source;
				if (source?.kind !== "apcamargo-dsh-review") return null;
				if (source.form !== "review" && source.form !== "end-review") return null;
				return { id: String(event.data.id), role: "start", exclusive: true };
			},
			start: (_context, match) => ({
				time: match.event.time,
				content: match.event.data.content,
				source: match.event.data.source,
				form: match.event.data.source.form
			}),
			update: (context) => context.state,
			buildViewNode: (context) => {
				if (context.start === undefined) return null;
				return {
					key: context.key,
					kind: "review-progress",
					id: context.id,
					target: "chat",
					anchorSeq: context.start.event.seq,
					location: context.start.location,
					visibility: "visible",
					groupTree: "input",
					data: context.state
				};
			}
		};

		/** The review command flow card; replaces the generic command card for
		 * every `review` node, so it renders all three outcomes. Success and
		 * running mirror the generic card's row and expansion; a settled error
		 * renders the loud failure card instead.
		 * @param props - slot owner props: `{ node }` carrying the command view
		 *   data (`{ name, args, outcome: { kind, text? } | null }`).
		 * @returns the card element.
		 */
		const ReviewCommandCard = (0, react.memo)(function ReviewCommandCard({ node }) {
			// Hooks run unconditionally: a node settles from outcome null to a
			// kind in place, so the hook order must not depend on the outcome.
			const [expanded, setExpanded] = (0, react.useState)(false);
			const toggle = (0, react.useCallback)(() => {
				setExpanded((value) => !value);
			}, []);
			const command = node ?? {};
			const outcome = command.outcome ?? null;
			const text = typeof outcome?.text === "string" ? outcome.text : "";
			const lines = text.length > 0 ? text.split("\n") : [];
			const bodyLines = lines.slice(1).filter((line) => line.trim().length > 0);
			const failed = outcome !== null && outcome.kind === "error";
			if (failed) {
				return (0, react_jsx_runtime.jsxs)("div", {
					className: "dshr-failure",
					children: [
						(0, react_jsx_runtime.jsxs)("div", {
							className: "dshr-failureHead",
							children: [
								(0, react_jsx_runtime.jsx)("span", { className: "dshr-failureTitle", children: COPY.failedTitle }),
								(0, react_jsx_runtime.jsx)("span", { className: "dshr-failureCommand", children: commandLabel(command) })
							]
						}),
						(0, react_jsx_runtime.jsx)("pre", { className: "dshr-failureText", children: text.length > 0 ? text : "The review command failed." }),
						(0, react_jsx_runtime.jsx)("div", {
							className: "dshr-failureHint",
							children: "Nothing was started. Fix the cause and run the command again; past failures are listed in the harness logs."
						})
					]
				});
			}
			// A body `Warning:` line is the never-silent cap notice; keep it on
			// the collapsed row, not only behind the expansion.
			const hasWarning = bodyLines.some((line) => line.startsWith("Warning:"));
			const summary = outcome === null
				? COPY.running
				: lines[0] !== undefined && lines[0].trim().length > 0 ? lines[0] : COPY.done;
			const state = outcome === null ? "running" : hasWarning ? "warn" : "ok";
			const title = typeof command.name === "string" && command.name.length > 0 ? command.name : COPY.commandTitle;
			const open = expanded && bodyLines.length > 0;
			return (0, react_jsx_runtime.jsxs)("div", {
				className: "dshr-view",
				"data-state": state,
				// The state announcements mirror the generic command card's
				// visually-hidden spans; the plugin ships English-only copy.
				children: [
					outcome === null ? (0, react_jsx_runtime.jsx)("span", { className: "dshr-visuallyHidden", children: "Running" }) : undefined,
					hasWarning ? (0, react_jsx_runtime.jsx)("span", { className: "dshr-visuallyHidden", children: "Warning" }) : undefined,
					(0, react_jsx_runtime.jsx)(primitives.DisclosureRow, {
						leadingClassName: "dshr-leading",
						titleClassName: "dshr-title",
						icon: (0, react_jsx_runtime.jsx)(primitives.IconApiOutlineRegular, { size: 14 }),
						title,
						running: outcome === null,
						open,
						expandable: bodyLines.length > 0,
						expandOnRowClick: true,
						keepContentWhenOpen: true,
						onToggle: toggle,
						collapsedContent: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
							(0, react_jsx_runtime.jsx)("span", { className: "dshr-sep", "data-shimmer-decoration": true, "aria-hidden": true }),
							(0, react_jsx_runtime.jsx)("span", { className: hasWarning ? "dshr-summary dshr-summaryWarn" : "dshr-summary", children: (0, react_jsx_runtime.jsx)(primitives.TextShimmer, { children: summary }) })
						] }),
						children: bodyLines.length > 0 ? (0, react_jsx_runtime.jsx)(SummaryBody, { lines: bodyLines }) : undefined
					})
				]
			});
		});

		//#region client/priority-tags.js
		/**
		 * Chip decoration of the review reports' finding indicators in the
		 * chat.
		 *
		 * Both review modes render each finding as one bold list bullet —
		 * `- **[P1] (confidence: high) \`a.js:3\`: Title.**` — under the
		 * report's Findings heading (the plain mode's prompt mandates the shape;
		 * aggregate.js `renderFindings` produces it for the deep mode), and
		 * that plain text is the deliverable: the message Copy action writes
		 * the raw text blocks, the session log stores them, and a terminal
		 * front-end prints them. This decorator therefore never rewrites a
		 * character — it wraps the tag's characters in a styled inline span
		 * inside the finding's bold text, so the tag reads exactly as written
		 * everywhere (selection, Copy, session log, CLI) and only the drawing
		 * changes. The scope mirrors the reports' actual shape:
		 *
		 * - the text must sit in the finding's bold text (a `strong` element)
		 *   or — the fallback for non-compliant plain output and older
		 *   reports — in a heading, always outside code and editable hosts;
		 * - the indicator must follow a direct-child `h2` starting with
		 *   "Findings" within the same message container (finding bullets and
		 *   any later section's indicators; explanation bullets, every other
		 *   message, and the marker heading itself stay untouched);
		 * - the message must be settled: its markdown root carries
		 *   `data-streaming` while it streams and drops the attribute when the
		 *   step settles, and the settle-time full re-render reuses the DOM
		 *   nodes — so the attribute change is the one reliable settle signal,
		 *   observed through `attributeFilter`.
		 *
		 * Boundaries reject look-alikes (`[[P1]`, `[P30]`, `x[P1]y`, `[P1]0`),
		 * and every structural check is bounded and fail-safe: a harness
		 * rename or deeper nesting degrades to no decoration, never to
		 * corrupted text. The effect disposer unwraps every record, restoring
		 * the original DOM byte for byte.
		 */

		/** Chip palette per priority level; the dark theme inverts the pair. */
		const PRIORITY_LEVELS = [
			{ tag: "P0", text: "#58151c", background: "#f8d7da" },
			{ tag: "P1", text: "#561435", background: "#f7d6e6" },
			{ tag: "P2", text: "#653208", background: "#ffe5d0" },
			{ tag: "P3", text: "#664d03", background: "#fff3cd" }
		];

		/** Tag candidates; the boundary checks in `wrapNode` reject look-alikes. */
		const PRIORITY_TAG_PATTERN = /\[P([0-3])\]/g;

		/** Elements whose text is code or input, never report prose. */
		const PRIORITY_SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEXTAREA", "PRE", "CODE"]);

		/** Elements a finding indicator renders as: the mandated bold line's
		 * `strong`, with headings as the fallback for non-compliant or older
		 * reports. */
		const INDICATOR_TAGS = new Set(["STRONG", "H1", "H2", "H3", "H4", "H5", "H6"]);

		/** The report container marker: a section heading starting "Findings". */
		const FINDINGS_MARKER_PATTERN = /^Findings/;

		/** Ancestor levels searched for the marker above a candidate indicator.
		 * Four covers the mandated shape's loose-list rendering (`ul > li > p >
		 * strong`, so `p → li → ul → container`); tight lists reach it sooner. */
		const MARKER_WALK_DEPTH = 4;

		/** Ancestor levels searched for the markdown root's streaming attribute. */
		const STREAMING_WALK_DEPTH = 8;

		/** Text-node `nodeType`; element nodes are 1. */
		const TEXT_NODE = 3;
		const ELEMENT_NODE = 1;

		/** Whether one character disqualifies a tag candidate as report prose. */
		function isPriorityWordChar(character) {
			return character !== void 0 && character !== "" && /[A-Za-z0-9_]/.test(character);
		}

		/**
		 * Chip geometry mirrors the host inline-code chip (markdown
		 * `:not(pre)>code`): an inline-flex box with `padding:0 5px` and the
		 * tokenized radius. The padding is hardcoded in the host rule — no
		 * token exists — so it is copied here and re-checked on harness
		 * upgrades; the radius rides `--dsw-radius-sm` and drifts with the
		 * host. The right margin compensates the padding where the report's
		 * text continues directly after the tag (the mandated finding lines
		 * always do); the left stays at zero so a line-start chip keeps the
		 * bullet text's alignment. The palette rides `body` variables with the
		 * inversion under the harness's own dark-theme selector.
		 * @returns the palette and chip rules appended to the injected tag.
		 */
		function priorityTagCss() {
			const light = PRIORITY_LEVELS.map(({ tag, text, background }) => `--dshr-${tag.toLowerCase()}-text:${text};--dshr-${tag.toLowerCase()}-background:${background}`).join(";");
			const dark = PRIORITY_LEVELS.map(({ tag, text, background }) => `--dshr-${tag.toLowerCase()}-text:${background};--dshr-${tag.toLowerCase()}-background:${text}`).join(";");
			const levels = PRIORITY_LEVELS.map(({ tag }) => `.dshr-tag-${tag.toLowerCase()}{background-color:var(--dshr-${tag.toLowerCase()}-background);color:var(--dshr-${tag.toLowerCase()}-text)}`).join("");
			return `body{${light}}body[data-ds-dark-theme]{${dark}}.dshr-tag{display:inline-flex;align-items:center;box-sizing:border-box;padding:0 5px;margin-right:2px;border-radius:var(--dsw-radius-sm)}${levels}`;
		}

		/**
		 * Nearest finding-indicator ancestor of a text node, or null when the
		 * node is not report-prose indicator text: the mandated bold line's
		 * `strong`, or — the fallback — a heading. Code/input elements and
		 * editable hosts disqualify everything beneath them.
		 * @param node - candidate text node.
		 * @returns the qualifying indicator element, or null.
		 */
		function closestIndicator(node) {
			for (let element = node.parentElement; element !== null && element !== document.body; element = element.parentElement) {
				if (PRIORITY_SKIP_TAGS.has(element.tagName) || element.isContentEditable === true) return null;
				if (INDICATOR_TAGS.has(element.tagName)) return element;
			}
			return null;
		}

		/**
		 * Whether a message is settled: no ancestor of the indicator carries
		 * the markdown root's `data-streaming` attribute. Only the message's
		 * own root can satisfy this, so the check is per-message.
		 * @param indicator - candidate indicator element.
		 * @returns whether the message finished streaming.
		 */
		function isSettledHeading(indicator) {
			let depth = 0;
			for (let ancestor = indicator; ancestor !== null && ancestor !== document.body && depth < STREAMING_WALK_DEPTH; ancestor = ancestor.parentElement, depth += 1) {
				if (ancestor.hasAttribute?.("data-streaming") === true) return false;
			}
			return true;
		}

		/**
		 * Whether an element subtree contains a marker H2: a section heading
		 * whose text starts with "Findings".
		 * @param element - subtree root.
		 * @param depth - remaining levels to descend.
		 * @returns whether a marker heading is in the subtree.
		 */
		function hasFindingsMarker(element, depth) {
			if (element.tagName === "H2" && FINDINGS_MARKER_PATTERN.test((element.textContent ?? "").trimStart())) return true;
			if (depth <= 0) return false;
			for (const child of element.childNodes ?? []) {
				if (child.nodeType === ELEMENT_NODE && hasFindingsMarker(child, depth - 1)) return true;
			}
			return false;
		}

		/**
		 * Whether an indicator belongs to a report's Findings scope: some
		 * ancestor within a few levels has, among its direct children, a
		 * subtree holding the Findings marker H2 that precedes the child
		 * branch containing the indicator. The reports render their sections
		 * and finding bullets as sibling blocks of one markdown container, so
		 * the marker and the indicator share that container as a direct-child
		 * parent.
		 * @param indicator - candidate indicator element.
		 * @returns whether the indicator sits in the report's Findings scope.
		 */
		function isReportIndicator(indicator) {
			let depth = 0;
			for (let ancestor = indicator.parentElement; ancestor !== null && depth < MARKER_WALK_DEPTH; ancestor = ancestor.parentElement, depth += 1) {
				const children = ancestor.childNodes ?? [];
				let markerIndex = -1;
				let branchIndex = -1;
				for (let index = 0; index < children.length; index += 1) {
					const child = children[index];
					if (child.nodeType !== ELEMENT_NODE) continue;
					if (branchIndex === -1 && containsElement(child, indicator)) branchIndex = index;
					if (markerIndex === -1 && hasFindingsMarker(child, 1)) markerIndex = index;
				}
				if (branchIndex !== -1 && markerIndex !== -1 && markerIndex < branchIndex) return true;
			}
			return false;
		}

		/**
		 * Whether an element is the node itself or one of its ancestors.
		 * @param element - candidate ancestor element.
		 * @param node - descendant node.
		 * @returns whether the element contains the node.
		 */
		function containsElement(element, node) {
			for (let current = node; current !== null; current = current.parentElement) {
				if (current === element) return true;
			}
			return false;
		}

		/**
		 * Mount the decorator: observe rendered text under `document.body`,
		 * and wrap the priority tags of settled report finding lines in chip
		 * spans.
		 * @returns the disposer, which disconnects the observer, drops pending
		 *   work, and unwraps every record, restoring the original DOM.
		 */
		function mountPriorityTags() {
			const root = typeof document === "undefined" ? null : document.body ?? document.documentElement;
			if (root === null || root === void 0 || typeof MutationObserver === "undefined" || typeof document.createTextNode !== "function") return () => {};
			const wrapped = new Map(); // original text node -> its wrap record
			const pending = new Set(); // text nodes queued by observed mutations
			let scheduled = false;
			let timer = null;
			const schedule = typeof requestAnimationFrame === "function"
				? (callback) => requestAnimationFrame(callback)
				: typeof setTimeout === "function" ? (callback) => setTimeout(callback, 32) : () => {};
			const cancelSchedule = typeof cancelAnimationFrame === "function"
				? (handle) => cancelAnimationFrame(handle)
				: typeof clearTimeout === "function" ? (handle) => clearTimeout(handle) : () => {};
			/**
			 * Whether an element is a chip span: recognized by class, so a
			 * re-activated module never double-wraps an existing chip.
			 * @param element - candidate element.
			 * @returns whether the element is a chip span.
			 */
			function isChipSpan(element) {
				return typeof element.className === "string" && element.className.includes("dshr-tag");
			}
			/**
			 * Queue one observed node's tagged text for the next scan. Text
			 * inside a chip span is skipped so a wrap does not re-trigger
			 * itself.
			 * @param node - added element/text node, a changed text node, or
			 *   an element whose attribute changed (its subtree re-evaluates).
			 */
			function queueTree(node) {
				if (node.nodeType === TEXT_NODE) {
					if (node.parentElement !== null && isChipSpan(node.parentElement)) return;
					if (!(typeof node.nodeValue === "string" ? node.nodeValue : "").includes("[P")) return;
					pending.add(node);
					return;
				}
				if (node.nodeType !== ELEMENT_NODE) return;
				for (const child of node.childNodes ?? []) queueTree(child);
			}
			/**
			 * Whether a child node is still among one parent's children. A
			 * real DOM `childNodes` is a `NodeList`, which has no `indexOf`;
			 * the Array-backed test fakes hide that, so walk the collection.
			 * @param parent - the parent element.
			 * @param child - the candidate child.
			 * @returns whether the child is one of the parent's children.
			 */
			function isChildNode(parent, child) {
				for (const candidate of parent.childNodes) {
					if (candidate === child) return true;
				}
				return false;
			}

			/**
			 * Restore one wrap record: reinsert the original text node and
			 * remove the inserted pieces. Bails when the wrap is no longer in
			 * place — a remount rebuilt the heading's children, and the
			 * detached pieces must not be resurrected into it.
			 * @param record - the wrap record to undo.
			 */
			function unwrapRecord(record) {
				const { parent, original, pieces } = record;
				const first = pieces[0];
				if (first === void 0 || first.parentElement !== parent || !isChildNode(parent, first)) return;
				parent.insertBefore(original, first);
				for (const piece of pieces) parent.removeChild(piece);
			}
			/**
			 * Wrap one text node's tag matches in chip spans, replacing the
			 * node with `[before, span, after]` pieces. The span carries the
			 * exact matched characters, so the drawn text stays identical for
			 * selection, Copy, and the model.
			 * @param node - settled report indicator text node.
			 */
			function wrapNode(node) {
				const text = typeof node.nodeValue === "string" ? node.nodeValue : "";
				const parent = node.parentElement;
				if (parent === null) return;
				const pieces = [];
				let cursor = 0;
				PRIORITY_TAG_PATTERN.lastIndex = 0;
				for (let match = PRIORITY_TAG_PATTERN.exec(text); match !== null; match = PRIORITY_TAG_PATTERN.exec(text)) {
					const start = match.index;
					const end = start + match[0].length;
					const before = start > 0 ? text[start - 1] : void 0;
					const after = end < text.length ? text[end] : void 0;
					if (before === "[" || isPriorityWordChar(before) || isPriorityWordChar(after)) continue;
					if (start > cursor) pieces.push(document.createTextNode(text.slice(cursor, start)));
					const span = document.createElement("span");
					span.className = `dshr-tag dshr-tag-p${match[1]}`;
					span.textContent = match[0];
					pieces.push(span);
					cursor = end;
				}
				if (pieces.length === 0) return;
				if (cursor < text.length) pieces.push(document.createTextNode(text.slice(cursor)));
				for (const piece of pieces) parent.insertBefore(piece, node);
				parent.removeChild(node);
				// The full wrapped text rides the record: React still addresses
				// `original`, and a later write through it is detected by
				// comparing against this snapshot (see the rescan heal).
				wrapped.set(node, { parent, original: node, pieces, text });
			}
			/** Rescan queued nodes, heal stale wraps, prune detached records, wrap the qualifying. */
			function rescan() {
				for (const node of pending) {
					const record = wrapped.get(node);
					if (record !== void 0) {
						unwrapRecord(record);
						wrapped.delete(node);
					}
					qualify(node);
				}
				pending.clear();
				// Heal and prune. React still addresses the original text node it
				// rendered; a commit that writes through it is invisible to the
				// observer (the node is detached) and would freeze the drawn
				// chips on stale text. The recorded text detects that: unwrap
				// puts React's latest text back, and a still-qualifying
				// indicator re-wraps from it.
				const stale = [];
				for (const [node, record] of wrapped) {
					if (!record.pieces[0]?.isConnected || record.original.nodeValue !== record.text) stale.push(node);
				}
				for (const node of stale) {
					unwrapRecord(wrapped.get(node));
					wrapped.delete(node);
					qualify(node);
				}
			}
			/**
			 * Wrap one text node when it is a settled report finding indicator.
			 * @param node - candidate text node.
			 */
			function qualify(node) {
				const indicator = node.isConnected ? closestIndicator(node) : null;
				if (indicator !== null && isSettledHeading(indicator) && isReportIndicator(indicator)) wrapNode(node);
			}
			function scheduleRescan() {
				if (scheduled) return;
				scheduled = true;
				timer = schedule(() => {
					scheduled = false;
					timer = null;
					rescan();
				});
			}
			const observer = new MutationObserver((mutations) => {
				for (const mutation of mutations) {
					// `attributes` fires the settle transition (the markdown
					// root dropping `data-streaming`); its subtree re-evaluates.
					if (mutation.type === "childList") for (const added of mutation.addedNodes) queueTree(added);
					else queueTree(mutation.target);
				}
				scheduleRescan();
			});
			observer.observe(root, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["data-streaming"] });
			queueTree(root);
			scheduleRescan();
			return () => {
				observer.disconnect();
				if (timer !== null) cancelSchedule(timer);
				pending.clear();
				for (const record of wrapped.values()) unwrapRecord(record);
				wrapped.clear();
			};
		}
		//#endregion

		/**
		 * Route one settled review command error to the composer's notice
		 * channel, the only surface that renders while the session is still
		 * blank (hero phase). Mirrors the internal `noticeFor` path exactly.
		 * @param sessions - the client `sessions` service.
		 * @param sessionId - session the command ran in.
		 * @param text - error text to surface.
		 * @returns whether a notice was raised.
		 */
		function surfaceErrorNotice(sessions, sessionId, text) {
			const scope = typeof sessions?.scope === "function" ? sessions.scope(sessionId) : void 0;
			if (scope === void 0) return false;
			const conversation = scope.get("conversation");
			if (conversation === void 0) return false;
			conversation.input.for(scope).notify("error", text);
			return true;
		}

		/**
		 * Mount the client half.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			// Host-consistent styling for the card and the priority-tag chip
			// rules, owned as an effect so unloading removes the tag
			// (ui-plugin.md: register styles inside apply with ctx.effect and
			// return their cleanup). The dedup in injectStyles handles a
			// dispose-then-reapply of the same document.
			ctx.effect(() => {
				const tag = injectStyles();
				return () => tag?.remove();
			}, "review-client: styles");
			// Immediate feedback: fires the moment the host settles a review
			// command, in every shell phase — including the blank hero state
			// where the conversation (and its command cards) is not mounted.
			ctx.effect(() => ctx.on("command/executed", (sessionId, name, result) => {
				if (!REVIEW_COMMANDS.has(name)) return;
				if (result?.kind !== "error") return;
				const text = typeof result.text === "string" && result.text.length > 0 ? result.text : `/${name} failed.`;
				const sessions = ctx.get("sessions");
				if (sessions === void 0) return;
				surfaceErrorNotice(sessions, sessionId, text);
			}), "review-client: command/executed listener");
			// Chip decoration of the report's [P0]..[P3] finding indicators.
			// Only settled report finding lines (bold; headings as the fallback)
			// are wrapped, in spans that keep the
			// exact tag characters, so Copy, the session log, and terminal
			// front-ends keep the plain tags; the disposer unwraps every
			// record, restoring the original DOM.
			ctx.effect(() => mountPriorityTags(), "review-client: priority-tag decorator");
			// Durable feedback: replace the generic card for review command
			// nodes so a settled error renders as a loud, always-expanded card
			// wherever the conversation flow is visible. `slots` is guaranteed
			// by the module-level `inject` declaration: a cordis context throws
			// on `ctx.slots` for a plugin that did not declare the service, so
			// the optional-chaining form never saved us — the entry fiber just
			// failed and the whole web boot refused to open.
			ctx.slots.inject("conversation.chat.commandview", () => ctx.slots.register({
				name: "conversation.chat.commandview",
				key: "review"
			}, ReviewCommandCard));
			// The review trigger card replaces the host's generic
			// "Execution requested" turn-trigger for this plugin's follow-up
			// message. Claiming the review message exclusively in the event
			// registry is what prevents the host card from being created; the
			// live log then sits inside that card, below the renamed header.
			const uiConversation = ctx.get("uiConversation");
			if (uiConversation !== undefined) {
				ctx.effect(() => uiConversation.events.register(reviewProgressDefinition), "review-client: review progress definition");
				ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
					name: "conversation.chat.node",
					key: "review-progress",
					// `jobs` is optional: a deployment without the job controller
					// renders the trigger card without a live log.
					inject: () => {
						const jobs = ctx.get("jobs");
						if (jobs === undefined) return {};
						return {
							hooks: { jobs: jobs.state },
							watchReviewRows: (sessionId) => jobs.watchRows(sessionId),
							observeReview: (sessionId, jobId) => jobs.observe(sessionId, jobId)
						};
					}
				}, ReviewProgressNode));
			}
		}

		exports.ReviewCommandCard = ReviewCommandCard;
		exports.SummaryBody = SummaryBody;
		exports.ReviewLive = ReviewLive;
		exports.ReviewProgressNode = ReviewProgressNode;
		exports.reviewProgressDefinition = reviewProgressDefinition;
		exports.reviewTitle = reviewTitle;
		exports.reviewRequestText = reviewRequestText;
		exports.selectTriggerReviewJob = selectTriggerReviewJob;
		exports.scrollToEnd = scrollToEnd;
		exports.splitPhase = splitPhase;
		exports.progressRatio = progressRatio;
		exports.formatReviewDuration = formatReviewDuration;
		exports.ReviewClock = ReviewClock;
		exports.eventKind = eventKind;
		exports.apply = apply;
		// Required client services. Declaring `slots` keeps the entry fiber
		// pending until the ui-renderer provides the slot registry; declaring
		// `uiConversation` waits for the Conversation registry, because the
		// review-progress Definition must be present before the review turn's
		// user/message event is assembled. Both are always composed in the Web
		// app.
		exports.inject = ["slots", "uiConversation"];
		exports.surfaceErrorNotice = surfaceErrorNotice;
		exports.mountPriorityTags = mountPriorityTags;
		exports.PRIORITY_LEVELS = PRIORITY_LEVELS;
		//#endregion
		return module.exports;
	}
});
