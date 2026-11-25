/**
 * Unit tests for deterministic `/review` session titles: the pure composer and
 * the best-effort applier over a fake session-title service.
 *
 * @module @apcamargo/dsh-review/test-title
 */

import assert from "node:assert/strict";
import { nameReviewSession, reviewSessionTitle } from "../lib/title.js";

/** A fake session exposing only the event log the title service reads. */
function sessionWith(events = []) {
	return { snapshotEvents: () => events };
}

/** One human text message event. */
function humanMessage(text) {
	return {
		type: "user/message",
		data: { source: { kind: "user" }, content: [{ type: "text", text }] },
	};
}

/** One fake title service recording every rename. */
function titleService({ title, fail = false } = {}) {
	const calls = [];
	return {
		calls,
		get() {
			return title;
		},
		rename(session, value) {
			if (fail) throw new Error("title service unavailable");
			calls.push(value);
		},
	};
}

/** A host context exposing one optional service. */
function contextWith(service) {
	return {
		get(name) {
			return name === "sessionTitle" ? service : undefined;
		},
	};
}

function main() {
	// Exact titles: every target kind, regular and fleet.
	assert.equal(reviewSessionTitle({ type: "uncommitted" }), "Review uncommitted changes");
	assert.equal(reviewSessionTitle({ type: "uncommitted" }, { deep: true }), "Deep review uncommitted changes");
	assert.equal(reviewSessionTitle({ type: "baseBranch", branch: "main" }), "Review against main");
	assert.equal(reviewSessionTitle({ type: "baseBranch", branch: "main" }, { deep: true }), "Deep review against main");
	assert.equal(reviewSessionTitle({ type: "baseBranch" }), "Review against the default branch");
	assert.equal(reviewSessionTitle({ type: "baseBranch" }, { deep: true }), "Deep review against the default branch");
	assert.equal(reviewSessionTitle({ type: "commit", sha: "abc123def" }), "Review commit abc123d");
	assert.equal(reviewSessionTitle({ type: "commit", sha: "abc123def", title: "Fix retries" }), "Review commit abc123d: Fix retries");
	assert.equal(reviewSessionTitle({ type: "commit", sha: "abc123def", title: "Fix retries" }, { deep: true }), "Deep review commit abc123d: Fix retries");
	// The deep qualifier is dropped before the detail when only the regular
	// title fits.
	assert.equal(
		reviewSessionTitle({ type: "commit", sha: "abc123def", title: "Fix auth retries" }, { deep: true }),
		"Review commit abc123d: Fix auth retries",
	);
	assert.equal(reviewSessionTitle({ type: "commit", sha: "main" }), "Review commit main");
	assert.equal(reviewSessionTitle({ type: "pullRequest", prNumber: 123 }), "Review PR #123");
	assert.equal(reviewSessionTitle({ type: "pullRequest", prNumber: 123 }, { deep: true }), "Deep review PR #123");
	assert.equal(reviewSessionTitle({ type: "path", paths: ["src"] }), "Review path src");
	assert.equal(reviewSessionTitle({ type: "path", paths: ["src", "docs"] }), "Review paths src +1");
	assert.equal(reviewSessionTitle({ type: "custom", focus: "auth error handling" }), "Review auth error handling");

	// A long target keeps the target word and drops optional detail before
	// truncating the core.
	assert.equal(
		reviewSessionTitle({ type: "commit", sha: "abc123def", title: "x".repeat(80) }),
		"Review commit abc123d",
	);

	// The cap is UTF-8 bytes, not characters; CJK and a surrogate pair survive
	// truncation intact and never split.
	for (const focus of [
		"修复认证重试逻辑并补充回归测试覆盖边界条件",
		"🚀".repeat(30),
		`${"a".repeat(50)} 😀 ${"b".repeat(50)}`,
	]) {
		const title = reviewSessionTitle({ type: "custom", focus }, { deep: true });
		assert.ok(title, `title composed for ${focus}`);
		assert.ok(Buffer.byteLength(title, "utf8") <= 40, `${title} exceeds the 40-byte cap`);
		assert.ok(title.isWellFormed(), `${title} contains an unpaired surrogate`);
		assert.ok(!/[\r\n]/u.test(title), `${title} is not one line`);
	}

	// Whitespace and control characters collapse into one readable line.
	assert.equal(
		reviewSessionTitle({ type: "custom", focus: "  auth\n\terror\u0000 handling  " }),
		"Review auth error handling",
	);

	// Nothing nameable produces no title.
	for (const target of [
		{ type: "custom", focus: " \n " },
		{ type: "path", paths: [] },
	]) {
		assert.equal(reviewSessionTitle(target), undefined, `no title for ${JSON.stringify(target)}`);
	}

	// Applier: rename once for a fresh session.
	{
		const service = titleService();
		const ctx = contextWith(service);
		const session = sessionWith();
		nameReviewSession(ctx, session, { type: "pullRequest", prNumber: 7 });
		assert.deepEqual(service.calls, ["Review PR #7"]);
	}
	{
		const service = titleService();
		const ctx = contextWith(service);
		nameReviewSession(ctx, sessionWith(), { type: "pullRequest", prNumber: 7 }, { deep: true });
		assert.deepEqual(service.calls, ["Deep review PR #7"]);
	}

	// Applier: existing titles, prior human text, a plugin-sourced turn, an
	// aborted signal, a missing service, and a failed rename leave the review alone.
	{
		const service = titleService({ title: { title: "Manual name" } });
		nameReviewSession(contextWith(service), sessionWith(), { type: "uncommitted" });
		assert.equal(service.calls.length, 0);
	}
	{
		const service = titleService();
		nameReviewSession(contextWith(service), sessionWith([humanMessage("hello")]), { type: "uncommitted" });
		assert.equal(service.calls.length, 0);
	}
	{
		const service = titleService();
		const pluginTurn = {
			type: "user/message",
			data: { source: { kind: "apcamargo-dsh-review" }, content: [{ type: "text", text: "review" }] },
		};
		nameReviewSession(contextWith(service), sessionWith([pluginTurn]), { type: "uncommitted" });
		assert.deepEqual(service.calls, ["Review uncommitted changes"]);
	}
	{
		const service = titleService();
		const controller = new AbortController();
		controller.abort();
		nameReviewSession(contextWith(service), sessionWith(), { type: "uncommitted" }, { signal: controller.signal });
		assert.equal(service.calls.length, 0);
	}
	{
		const ctx = { get: () => undefined };
		assert.doesNotThrow(() => nameReviewSession(ctx, sessionWith(), { type: "uncommitted" }));
	}
	{
		const service = titleService({ fail: true });
		assert.doesNotThrow(() => nameReviewSession(contextWith(service), sessionWith(), { type: "uncommitted" }));
	}

	console.log("title: all assertions passed");
}

main();
