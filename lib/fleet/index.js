/**
 * The deep-review fleet: lifecycle, the per-agent scope that carries the two
 * tools, the run store, and the gate listeners.
 *
 * The fleet capability exists only while the `tools` and `subagents` services
 * do: it is mounted by a `ctx.inject` child fiber in the plugin entry, and its
 * teardown (abort the run controllers, drain the in-flight tools, dispose the
 * scopes) is one `ctx.effect`. The aborts are the teardown's first statements,
 * so the deep runs are aborted as soon as the child fiber unloads; the drain
 * and the scope disposal may interleave with the plugin's own drain and
 * domain.close, because cordis disposes a fiber's top-level disposables in
 * parallel (the child fiber's disposal is a plugin-fiber top-level disposable,
 * not a nested one) — safe, since the deep tools never write the storage
 * domain. The drain-then-close discipline for commands lives inside the
 * plugin's outer disposer, where the steps are serially awaited.
 *
 * @module @apcamargo/dsh-review/fleet
 */

import { resolveDeepConfig, DEFAULTS, callBudgetFloor } from "../config.js";
import { registerDeepTools } from "./tools.js";
import { createLedger } from "./steering.js";
import { registerGate } from "./gate.js";
import { createSubagentPool, installRegularSubagentLimit, readHarnessActivationCapacity } from "../subagent-pool.js";

/** Whole-second label used by the live progress settings lines. */
function seconds(ms) {
	return `${Math.round(ms / 1000)}s`;
}

/**
 * Create the fleet.
 * @param ctx - the fleet fiber's context (carries `tools` and `subagents`).
 * @param deps - `{ config, inFlight, runs, progress }`: the plugin config, the
 *   shared in-flight set unload drains, the run store, and the live progress hub.
 * @returns `{ begin, end, runs }`.
 */
export async function createFleet(ctx, deps) {
	const { createScope } = await import("@deepseek-ai/dsh-scope");
	const runs = deps.runs;
	const regularRuns = new Map();

	// One teardown for everything the fleet mints. Cordis calls top-level
	// disposers in reverse-registration order and disposes them in PARALLEL —
	// a child fiber from ctx.inject is a parent-fiber top-level disposable
	// disposed by the fleet fiber's own unload too, so this explicit dispose is
	// call-once belt-and-braces (dsh-scope memoizes scope.dispose; the
	// tools.register undo is idempotent). The generator form: the body runs at
	// registration; the yielded disposer at teardown.
	const scopes = new Set();
	ctx.effect(function* () {
		yield async () => {
			for (const run of regularRuns.values()) run.pool.close();
			regularRuns.clear();
			for (const run of runs.values()) {
				run.controller.abort();
				run.pool.close();
				run.progress?.settle("killed", "Review plugin unloaded");
				// The aborts are the disposer's first statements, so a disposer body
				// edit that adds an await above them still cannot leave a run live.
				// Child-first: each run's scoped tools unregister before its scope dies.
				for (const disposer of [...(run.toolDisposers ?? [])].reverse()) {
					try {
						await disposer();
					} catch { /* disposal failure is a warning */ }
				}
			}
			await Promise.allSettled([...deps.inFlight]);
			for (const scope of scopes) {
				try {
					await scope.dispose();
				} catch { /* teardown failure is a warning */ }
			}
			scopes.clear();
			runs.clear();
		};
	}, "review fleet teardown");

	registerGate(ctx, runs, (agentId) => end(agentId));

	/**
	 * Begin one agent's deep run: resolve the settings, create the per-agent
	 * scope, and register the two tools in it. Only this session sees them.
	 * First-come-wins: a concurrent `/review --deep` for the same session
	 * errors here instead of overwriting the live run (which would orphan its
	 * scope and tool definitions until plugin unload).
	 */
	async function begin(agent, { target, modePrompt, targetLabel, aggressive, promptOptions, timeoutMs, concurrency, retries }) {
		// The per-run `--timeout` and `--retries` overrides merge here, where the
		// settings resolve once for the run: both worker limits take the timeout
		// flag's value, both retry counts take the retries flag's value, and the
		// call budget scales to at least (1 + retries) × each limit plus the
		// worst-case retry waits — an explicit per-run request, so it applies
		// even over an explicitly-configured budget (the start message names the
		// effective values, never silent).
		// resolveDeepConfig's own floors and clamps stay the backstop; a live
		// review's settings are deep-frozen, so the flags never change a run
		// that already began.
		let raw = deps.config?.deep;
		if (retries !== undefined) raw = { ...raw, reviewerRetries: retries, verifierRetries: retries };
		if (timeoutMs !== undefined) {
			raw = { ...raw, reviewerTimeoutMs: timeoutMs, verifierTimeoutMs: timeoutMs };
		}
		if (timeoutMs !== undefined || retries !== undefined) {
			raw = { ...raw, callBudgetMs: Math.max(raw.callBudgetMs ?? DEFAULTS.callBudgetMs, callBudgetFloor(raw)) };
		}
		// The per-run `--concurrency` override merges the same way: the pool size
		// for both fleet phases, over the configured `deep.concurrency`, for this
		// run only. (Cloned before mutation — `raw` may alias the config.)
		if (concurrency !== undefined) raw = { ...raw, concurrency };
		// The harness cap, read live from the harness at every begin (the value
		// is volatile: the user may change it between reviews). Applied to the
		// effective pool size from either source — a value past the activation
		// capacity makes workers fail with `subagent limit reached`, so it is
		// capped here and named in the start message (`startNotice`), never
		// silently. An unreadable capacity skips the cap: no hardcoded fallback.
		const capacity = readHarnessActivationCapacity(ctx.subagents);
		let startNotice;
		if (capacity !== undefined) {
			const requested = raw.concurrency ?? DEFAULTS.concurrency;
			if (requested > capacity) {
				raw = { ...raw, concurrency: capacity };
				startNotice = `Requested fleet concurrency ${requested} (${concurrency !== undefined ? "--concurrency" : "deep.concurrency"}) exceeds the harness's active-subagent limit (${capacity}); the fleet runs at most ${capacity} workers at once.`;
			}
		}
		const settings = resolveDeepConfig(raw);
		if (runs.has(agent.id)) throw new Error("A deep review is already running in this session. Finish it with /end-review first.");
		const run = {
			id: agent.id,
			agent,
			target,
			modePrompt,
			targetLabel,
			aggressive: aggressive === true,
			promptOptions: promptOptions ?? {},
			settings,
			pool: createSubagentPool(settings.concurrency),
			// Set when the begin-time harness cap reduced the requested fleet
			// concurrency; the start message renders it (never silent).
			startNotice,
			cwd: agent?.session?.header?.cwd ?? process.cwd(),
			seed: agent.id,
			controller: new AbortController(),
			scan: { state: "none" },
			verify: { state: "none" },
			rawFindings: new Map(),
			sideEffects: [],
			laneResults: new Map(),
			ledger: createLedger(settings),
			incomplete: undefined,
			steerCount: 0,
			pausedTurns: new Set(),
			fidelityChecked: false,
			toolWork: new Set(),
		};
		// The live job exists for the whole run, from settings through report
		// settlement. It is observational: every reporter call is no-throw.
		const progress = deps.progress?.begin?.({
			agent,
			mode: "deep",
			targetLabel,
			onCancel: () => {
				run.controller.abort();
				try {
					agent.cancel?.({ kind: "user" }, { keepInbox: true });
				} catch { /* cancellation is best-effort */ }
			},
		});
		if (progress !== undefined) {
			run.progress = progress;
			progress.line(`Workers at once: ${settings.concurrency}`);
			progress.line(`Call budget: ${seconds(settings.callBudgetMs)} total`);
			if (settings.reviewerTimeoutMs === settings.verifierTimeoutMs) {
				progress.line(`Worker time cap: ${seconds(settings.reviewerTimeoutMs)} each`);
			} else {
				progress.line(`Reviewer time cap: ${seconds(settings.reviewerTimeoutMs)} each`);
				progress.line(`Verifier time cap: ${seconds(settings.verifierTimeoutMs)} each`);
			}
			if (settings.reviewerRetries === settings.verifierRetries) {
				progress.line(`Worker retries: ${settings.reviewerRetries} each`);
			} else {
				progress.line(`Reviewer retries: ${settings.reviewerRetries} each`);
				progress.line(`Verifier retries: ${settings.verifierRetries} each`);
			}
			if (startNotice) progress.warn(startNotice);
		}
		let scope;
		try {
			scope = createScope(ctx, agent);
		} catch (error) {
			run.pool.close();
			run.progress?.settle("failed", "Failed · the deep review could not start");
			throw error;
		}
		// Track tools for this run and for the shared unload drain. The per-run set
		// is what end() waits for: the shared set contains the calling /end-review
		// handler itself, so awaiting it would deadlock.
		const trackTool = (operation) => {
			deps.inFlight.add(operation);
			run.toolWork.add(operation);
			const forget = () => {
				deps.inFlight.delete(operation);
				run.toolWork.delete(operation);
			};
			operation.then(forget, forget);
			return operation;
		};
		// A mid-begin throw (a tools.register rejection) would otherwise leave the
		// scope in neither scopes nor runs: the poisoned deep_review_scan entry
		// stays in the shared tools layer and every retry /review --deep for the
		// session throws the duplicate diagnostic until plugin restart. Disposing
		// the scope runs its register undos (idempotent, call-once), then the
		// error propagates — the same cleanup-then-rethrow discipline the deep
		// start's durable-write rollback keeps (createScope stays outside the
		// try: its only throw — a begin-during-unload race — leaves nothing to
		// dispose).
		try {
			run.toolDisposers = registerDeepTools(scope.ctx, { ctx, runs, settings, logger: ctx.logger }, { track: trackTool });
			run.scope = scope;
		} catch (error) {
			run.pool.close();
			run.progress?.settle("failed", "Failed · the deep review could not start");
			try { await scope.dispose(); } catch { /* disposal failure is a warning */ }
			throw error;
		}
		scopes.add(scope);
		runs.set(agent.id, run);
		return run;
	}

	/**
	 * Begin one ordinary review's explicit delegation limit. Unflagged regular
	 * reviews never call this path and keep their existing unconstrained local
	 * behavior, subject only to the Harness-wide limit shared by every session.
	 */
	async function beginRegular(agent, { concurrency }) {
		if (regularRuns.has(agent.id)) throw new Error("A regular review already has a delegation limit in this session. Finish it with /end-review first.");
		const requested = concurrency;
		const capacity = readHarnessActivationCapacity(ctx.subagents);
		const effective = capacity === undefined ? requested : Math.min(requested, capacity);
		const startNotice = effective === requested ? undefined
			: `Requested review concurrency ${requested} (--concurrency) exceeds the harness's active-subagent limit (${capacity}); the regular reviewer runs at most ${effective} ordinary subagents at once.`;
		const scope = createScope(ctx, agent);
		try {
			const { pool } = installRegularSubagentLimit(scope.ctx, { agent, concurrency: effective });
			const run = { agent, scope, pool, settings: { concurrency: effective }, startNotice };
			regularRuns.set(agent.id, run);
			scopes.add(scope);
			return run;
		} catch (error) {
			try { await scope.dispose(); } catch { /* setup failed before the run became live */ }
			throw error;
		}
	}

	/** End one ordinary review's limiter without interrupting already-running children. */
	async function endRegular(agentId) {
		const run = regularRuns.get(agentId);
		if (!run) return;
		regularRuns.delete(agentId);
		run.pool.close();
		scopes.delete(run.scope);
		try { await run.scope.dispose(); } catch { /* teardown failure is a warning */ }
	}

	/**
	 * End one agent's deep run and any ordinary-review limiter: the command's
	 * shared finish path can end either mode without knowing which is active.
	 */
	async function end(agentId) {
		await endRegular(agentId);
		const run = runs.get(agentId);
		if (!run) return;
		runs.delete(agentId);
		run.controller.abort();
		run.pool.close();
		await Promise.allSettled([...run.toolWork]);
		scopes.delete(run.scope);
		const disposers = run.toolDisposers ?? [];
		for (const disposer of [...disposers].reverse()) { try { await disposer(); } catch { /* disposal failures of a scope tool are warnings */ } }
		try { await run.scope?.dispose(); } catch { /* teardown failure is a warning */ }
		run.progress?.settle(
			run.verify.state === "complete" ? "completed" : "killed",
			run.verify.state === "complete" ? "Review finished" : "Review ended",
		);
	}

	return { begin, beginRegular, endRegular, end, runs };
}
