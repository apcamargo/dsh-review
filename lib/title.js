/**
 * Deterministic session titles for `/review`.
 *
 * `/review` never produces an eligible title input: its model-visible turn is
 * a plugin-sourced `user/message`, and the session-title service only schedules
 * fallback/provider naming from human-sourced text. A command can still name
 * the session through `ctx.sessionTitle.rename()`, which appends the log-only
 * `session/title` event with the user source the format requires.
 *
 * The title is composed from the parsed command target only (no PR/commit/branch
 * lookup), and is applied before the review target is resolved, so a new session
 * is named before checkout, fleet setup, or the reviewer turn. Naming is
 * best-effort: a deployment without the title service, an existing title, prior
 * human input, or a rejected rename leaves the review untouched.
 *
 * @module @apcamargo/dsh-review/title
 */

/** The plugin's title budget; the harness default `maxTitleBytes` is 80. */
const TITLE_MAX_BYTES = 40;

/** The regular and fleet prefixes. */
const REVIEW = "Review";
const DEEP_REVIEW = "Deep review";

/** Truncation marker; ASCII keeps the title plain under every font. */
const ELLIPSIS = "...";

/** Path display budget before falling back to the last two segments. */
const PATH_BYTES = 28;

/** One UTF-8 length for title budgeting. */
function byteLength(value) {
	return Buffer.byteLength(value, "utf8");
}

/** Collapse whitespace and control characters into one readable line. */
function cleanText(value) {
	return String(value ?? "")
		.replace(/[\u0000-\u001F\u007F-\u009F]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

/**
 * Shorten a commit identifier the way the user-facing hint does, but leave a
 * branch or tag ref intact rather than slicing its first seven characters.
 */
function shortRef(value) {
	const ref = cleanText(value);
	if (ref.length === 0) return "";
	return /^[0-9a-f]{7,40}$/iu.test(ref) ? ref.slice(0, 7) : ref;
}

/** Keep a path readable in a narrow row: last two segments when it is long. */
function displayPath(value) {
	const normalized = cleanText(value).replace(/\\/gu, "/");
	if (normalized.length === 0) return "";
	const trimmed = normalized.replace(/\/+$/u, "");
	if (trimmed.length === 0) return "/";
	if (byteLength(trimmed) <= PATH_BYTES) return trimmed;
	const segments = trimmed.split("/").filter((segment) => segment.length > 0);
	return segments.slice(-2).join("/") || trimmed;
}

/**
 * Truncate to a UTF-8 byte budget without splitting a code point, preferring
 * the last word boundary inside the budget. The ellipsis is part of the budget.
 */
function truncateTitle(text, maxBytes) {
	if (byteLength(text) <= maxBytes) return text;
	if (maxBytes <= 0) return "";
	const budget = maxBytes - byteLength(ELLIPSIS);
	if (budget <= 0) {
		let used = 0;
		let prefix = "";
		for (const character of text) {
			const bytes = byteLength(character);
			if (used + bytes > maxBytes) break;
			prefix += character;
			used += bytes;
		}
		return prefix.trimEnd();
	}
	const characters = [...text];
	let used = 0;
	let cut = 0;
	let lastSpace = -1;
	for (let index = 0; index < characters.length; index += 1) {
		const bytes = byteLength(characters[index]);
		if (used + bytes > budget) break;
		used += bytes;
		cut = index + 1;
		if (characters[index] === " ") lastSpace = index;
	}
	const end = lastSpace > 0 && lastSpace >= Math.floor(budget / 2) ? lastSpace : cut;
	const head = characters.slice(0, end).join("").replace(/[\s,;:.!?-]+$/u, "");
	return head.length > 0 ? `${head}${ELLIPSIS}` : ELLIPSIS;
}

/** Build the target's invariant core and optional detail. */
function titleParts(target) {
	if (target === null || typeof target !== "object") return undefined;
	switch (target.type) {
		case "uncommitted":
			return { core: "uncommitted changes", detail: "" };
		case "baseBranch": {
			const branch = cleanText(target.branch);
			return { core: branch.length > 0 ? `against ${branch}` : "against the default branch", detail: "" };
		}
		case "commit": {
			const ref = shortRef(target.sha);
			if (ref.length === 0) return undefined;
			const detail = cleanText(target.title);
			return { core: `commit ${ref}`, detail: detail.length > 0 ? `: ${detail}` : "" };
		}
		case "pullRequest":
			return Number.isInteger(target.prNumber) && target.prNumber > 0
				? { core: `PR #${target.prNumber}`, detail: "" }
				: undefined;
		case "path": {
			if (!Array.isArray(target.paths) || target.paths.length === 0) return undefined;
			const first = displayPath(target.paths[0]);
			if (first.length === 0) return undefined;
			const count = target.paths.length;
			return {
				core: `${count > 1 ? "paths" : "path"} ${first}`,
				detail: count > 1 ? ` +${count - 1}` : "",
			};
		}
		case "custom": {
			const focus = cleanText(target.focus);
			return focus.length > 0 ? { core: focus, detail: "" } : undefined;
		}
		default:
			return undefined;
	}
}

/** Fit one target descriptor: full title, regular title, core, truncated core. */
function fitTitle(core, detail, deep) {
	if (core.length === 0) return undefined;
	const body = `${core}${detail}`;
	if (deep) {
		const deepTitle = `${DEEP_REVIEW} ${body}`;
		if (byteLength(deepTitle) <= TITLE_MAX_BYTES) return deepTitle;
	}
	const regular = `${REVIEW} ${body}`;
	if (byteLength(regular) <= TITLE_MAX_BYTES) return regular;
	const coreOnly = `${REVIEW} ${core}`;
	if (byteLength(coreOnly) <= TITLE_MAX_BYTES) return coreOnly;
	const truncated = truncateTitle(core, TITLE_MAX_BYTES - byteLength(`${REVIEW} `));
	return truncated.length > 0 ? `${REVIEW} ${truncated}` : undefined;
}

/**
 * Compose the deterministic title for one admitted review target.
 * @param target - parsed target; PR refs must already be normalized to a number.
 * @param options - `deep` selects the `Deep review` prefix when it fits.
 * @returns the title, or `undefined` when the target has nothing nameable.
 */
export function reviewSessionTitle(target, { deep = false } = {}) {
	const parts = titleParts(target);
	if (parts === undefined) return undefined;
	return fitTitle(parts.core, parts.detail, deep === true);
}

/** Whether the session already has an eligible human message. */
function hasHumanText(session) {
	if (typeof session?.snapshotEvents !== "function") return false;
	const events = session.snapshotEvents();
	if (!Array.isArray(events)) return false;
	for (const event of events) {
		if (event?.type !== "user/message") continue;
		if (event.data?.source?.kind !== "user") continue;
		const content = event.data.content;
		if (!Array.isArray(content)) continue;
		if (content.some((block) => block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0)) {
			return true;
		}
	}
	return false;
}

/**
 * Name one admitted review session, without ever changing the review outcome.
 *
 * Only a session with no existing title and no prior human text is named, so a
 * manual rename, a prompt-derived title, or a fork's inherited title always
 * wins. The session-title service is optional; a deployment without it keeps
 * the previous (nameless) behavior.
 *
 * @param ctx - host context exposing the optional `sessionTitle` service.
 * @param session - the live session receiving the command.
 * @param target - the normalized review target, or `undefined` for an invalid PR ref.
 * @param options - `deep` prefix selection and the command's abort signal.
 */
export function nameReviewSession(ctx, session, target, { deep = false, signal } = {}) {
	if (signal?.aborted || session === undefined || target === undefined) return;
	const titles = ctx?.get?.("sessionTitle");
	if (typeof titles?.get !== "function" || typeof titles?.rename !== "function") return;
	try {
		if (titles.get(session) !== undefined) return;
		if (hasHumanText(session)) return;
		const title = reviewSessionTitle(target, { deep: deep === true });
		if (title === undefined || title.length === 0) return;
		titles.rename(session, title);
	} catch (error) {
		try {
			ctx?.logger?.debug?.(`review: session title not set: ${String(error)}`);
		} catch {
			// A logger failure is never the review's problem.
		}
	}
}
