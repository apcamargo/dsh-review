/**
 * One review's subagent capacity. Acquisition is FIFO and cancellation-aware;
 * adapters decide what a slot covers (an ordinary background child or a deep
 * worker unit). No Harness-wide setting is mutated.
 *
 * @module @apcamargo/dsh-review/subagent-pool
 */

const DELEGATION_TOOLS = new Set(["subagent", "subagent_fork"]);

/** Read the Harness's live per-tree activation capacity, if its current seam exposes it. */
export function readHarnessActivationCapacity(subagents) {
	try {
		const ref = subagents?.config?.maxActiveSubagents;
		const value = typeof ref?.get === "function" ? ref.get() : undefined;
		return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
	} catch {
		return undefined;
	}
}

function cancellation(message) {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

/** Create one bounded, closeable slot pool. */
export function createSubagentPool(concurrency) {
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("subagent concurrency must be a positive safe integer");
	let active = 0;
	let closed = false;
	const waiters = [];
	const closeListeners = new Set();
	const pump = () => {
		while (!closed && active < concurrency && waiters.length > 0) {
			const waiter = waiters.shift();
			waiter.cleanup();
			active++;
			waiter.resolve(release);
		}
	};
	const release = () => {
		if (active > 0) active--;
		pump();
	};
	const acquire = (signal) => {
		if (closed) return Promise.reject(cancellation("the review's subagent pool is closed"));
		if (signal?.aborted) return Promise.reject(signal.reason ?? cancellation("the subagent call was cancelled"));
		if (active < concurrency && waiters.length === 0) {
			active++;
			let released = false;
			return Promise.resolve(() => {
				if (released) return;
				released = true;
				release();
			});
		}
		return new Promise((resolve, reject) => {
			const waiter = {
				cleanup: () => signal?.removeEventListener("abort", onAbort),
				resolve: (grant) => {
					let released = false;
					resolve(() => {
						if (released) return;
						released = true;
						release();
					});
				},
			};
			const onAbort = () => {
				const index = waiters.indexOf(waiter);
				if (index >= 0) waiters.splice(index, 1);
				waiter.cleanup();
				reject(signal.reason ?? cancellation("the subagent call was cancelled"));
			};
			waiter.reject = (error) => {
				waiter.cleanup();
				reject(error);
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			waiters.push(waiter);
		});
	};
	const pool = {
		acquire,
		onClose(listener) {
			if (closed) {
				queueMicrotask(listener);
				return () => {};
			}
			closeListeners.add(listener);
			return () => closeListeners.delete(listener);
		},
		close() {
			if (closed) return;
			closed = true;
			for (const listener of [...closeListeners]) listener();
			closeListeners.clear();
			for (const waiter of waiters.splice(0)) waiter.reject(cancellation("the review's subagent pool is closed"));
		},
		map(items, groupKey, options, fn) {
			return mapWithPool(pool, items, groupKey, options, fn);
		},
	};
	return pool;
}

/**
 * Map worker units over one pool. Group reservations include queued work, so a
 * capped executing group cannot reserve later siblings ahead of eligible
 * static groups. Results stay in input order and one callback failure cannot
 * reject the batch.
 */
async function mapWithPool(pool, items, groupKey, { perGroup } = {}, fn) {
	const results = new Array(items.length);
	const inFlight = new Map();
	const groupWaiters = new Set();
	await Promise.all(items.map(async (item, index) => {
		const key = groupKey(item) ?? "";
		while ((inFlight.get(key) ?? 0) >= (perGroup?.[key] ?? Number.POSITIVE_INFINITY)) {
			await new Promise((resolve) => {
				const waiter = { key, resolve };
				groupWaiters.add(waiter);
			});
		}
		inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
		try {
			const release = await pool.acquire();
			try {
				results[index] = await fn(item);
			} catch (error) {
				results[index] = { ok: false, reason: error?.message ?? String(error) };
			} finally {
				release();
			}
		} finally {
			inFlight.set(key, inFlight.get(key) - 1);
			for (const waiter of [...groupWaiters]) {
				if (waiter.key !== key) continue;
				groupWaiters.delete(waiter);
				waiter.resolve();
			}
		}
	}));
	return results;
}

/** Compatibility entry for one standalone batch; live reviews reuse one pool. */
export async function mapPoolTotal(items, groupKey, { total, perGroup }, fn) {
	const pool = createSubagentPool(total);
	try {
		return await pool.map(items, groupKey, { perGroup }, fn);
	} finally {
		pool.close();
	}
}

/**
 * Limit direct ordinary delegation on one agent scope. A successful generic
 * delegation returns before its child finishes, so its slot follows the public
 * subagent lifecycle rather than the tool result. Unrelated tool calls pass.
 */
export function installRegularSubagentLimit(scopeCtx, { agent, concurrency }) {
	const pool = createSubagentPool(concurrency);
	const pending = new Set();
	const live = new Map();
	// startActivation publishes subagent/start before returning, but separate
	// concurrent calls may interleave. Serialize only their admission step so a
	// start can never be assigned to the wrong pending call. The children run
	// concurrently as soon as each immediate delegation result returns.
	let admission = Promise.resolve();
	const finish = (call) => {
		if (call.released) return;
		call.released = true;
		pending.delete(call);
		if (call.runId !== undefined) live.delete(call.runId);
		call.release();
	};

	scopeCtx.on("subagent/start", (info) => {
		if (info.parentSessionId !== agent.id) return;
		const call = [...pending].find((entry) => !entry.released && entry.runId === undefined);
		if (!call) return;
		call.runId = info.runId;
		live.set(info.runId, call);
	});
	scopeCtx.on("subagent/end", (info) => {
		const call = live.get(info.runId);
		if (call) finish(call);
	});
	scopeCtx.on("tools/execute", async (exec, next) => {
		if (!DELEGATION_TOOLS.has(exec.name) || exec.agent?.id !== agent.id) return next();
		const release = await pool.acquire(exec.signal);
		const call = { release, runId: undefined, released: false };
		pending.add(call);
		// Once this call owns a lease it may wait behind another admission, even
		// while no pool waiter remains for close() or exec.signal to reject.
		// Watch both until next() begins. An admitted call keeps the caller and
		// tool pipeline's own cancellation semantics instead of being raced away.
		const controller = new AbortController();
		let dispatched = false;
		const onAbort = () => {
			if (!dispatched && exec.signal?.aborted) controller.abort(exec.signal.reason ?? cancellation("the subagent call was cancelled"));
		};
		const removeClose = pool.onClose(() => {
			if (!dispatched) controller.abort(cancellation("the review's subagent pool is closed"));
		});
		exec.signal?.addEventListener("abort", onAbort, { once: true });
		// AbortSignal listeners do not replay an abort that landed while the
		// immediate lease grant crossed an await boundary.
		onAbort();
		const stopWaiting = () => {
			removeClose();
			exec.signal?.removeEventListener("abort", onAbort);
		};
		const abortWait = new Promise((_, reject) => {
			if (controller.signal.aborted) {
				reject(controller.signal.reason);
				return;
			}
			controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
		});
		const run = async () => {
			dispatched = true;
			stopWaiting();
			try {
				controller.signal.throwIfAborted();
				exec.signal?.throwIfAborted?.();
				const result = await next();
				// A tool error or a provider that did not publish a child leaves no
				// lifecycle event capable of returning this slot.
				if (result.isError || call.runId === undefined) finish(call);
				return result;
			} catch (error) {
				finish(call);
				throw error;
			}
		};
		const operation = admission.then(run);
		admission = operation.catch(() => undefined);
		try {
			return await Promise.race([operation, abortWait]);
		} catch (error) {
			finish(call);
			throw error;
		} finally {
			stopWaiting();
		}
	});
	return { pool };
}
