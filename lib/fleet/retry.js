/**
 * Pacing for the fleet's in-call retries.
 *
 * The policy is exponential backoff with full jitter: the shape AWS's
 * backoff-and-jitter guidance prescribes and the one the mainstream LLM SDKs
 * ship for an agent call, with their defaults — 500 ms for the first retry,
 * ×2 per attempt, an 8 s ceiling. The delay is drawn uniformly from the whole
 * [0, ceiling) interval rather than computed exactly, and the spread is the
 * part that matters here: the scan runs `deep.concurrency` workers that fail
 * together when a provider blips, and an un-jittered wait re-spawns all of
 * them in the same instant — the herd the backoff exists to break up.
 *
 * With the default one retry the first and only wait is drawn from
 * [0, 500) ms, which is free next to a 1200 s worker limit.
 *
 * @module @apcamargo/dsh-review/fleet/retry
 */

/**
 * The wait before one retry.
 * @param attempt - 1 for the first retry, 2 for the second, and so on (the
 *   caller's attempt counter, which counts attempts, not retries).
 * @param baseMs - the first retry's ceiling; 0 disables the wait.
 * @param capMs - the ceiling the exponential growth stops at; 0 disables it.
 * @param random - the jitter source, injectable so tests can pin a draw.
 * @returns the delay in whole milliseconds, 0 when the wait is disabled.
 */
export function retryBackoffDelay({ attempt, baseMs, capMs, random = Math.random }) {
	if (!(baseMs > 0) || !(capMs > 0)) return 0;
	// A large attempt count overflows to Infinity; min() then returns the cap,
	// which is the intended ceiling rather than a RangeError.
	const ceiling = Math.min(capMs, baseMs * 2 ** (Math.max(1, attempt) - 1));
	return Math.floor(random() * ceiling);
}

/**
 * Wait out a retry delay, resolving early when the run aborts.
 *
 * A plain sleep would hold a cancelled turn — or a spent call budget — for the
 * whole delay before the loop's next abort check; here the timer and the
 * signal race, so the cancel lands at once and the caller breaks without
 * re-spawning into an abort. The listener is removed on the timer's own path,
 * so a run that retries often cannot accumulate abort listeners.
 * @param delayMs - the wait from `retryBackoffDelay`; 0 or less returns at once.
 * @param signal - the run's abort signal (`undefined` waits the full delay).
 * @returns when the delay elapses or `signal` aborts — whichever comes first.
 */
export async function waitForRetry(delayMs, signal) {
	if (!(delayMs > 0) || signal?.aborted) return;
	await new Promise((resolve) => {
		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener?.("abort", done);
			resolve();
		};
		const timer = setTimeout(done, delayMs);
		signal?.addEventListener?.("abort", done, { once: true });
		// An abort that landed between the check above and the listener's
		// registration never fires the event, so close that window explicitly.
		if (signal?.aborted) done();
	});
}
