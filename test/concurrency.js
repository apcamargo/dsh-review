import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { scopeTarget } from "@deepseek-ai/dsh-scope";
import { apply } from "../lib/index.js";

function makeTable() {
	const records = new Map();
	return {
		get: (key) => records.get(key),
		update: async (key, transform) => {
			const next = transform(records.get(key) ?? { active: false });
			records.set(key, structuredClone(next));
			return structuredClone(next);
		},
	};
}

async function makeHarness({ id = "session-regular-concurrency", capacity = 8 } = {}) {
	const table = makeTable();
	const commands = {
		registered: [],
		register(definition) {
			this.registered.push(definition);
			return () => {
				const index = this.registered.indexOf(definition);
				if (index >= 0) this.registered.splice(index, 1);
			};
		},
	};
	const ctx = new Context();
	ctx.provide("commands", commands);
	ctx.provide("subprocess", {});
	ctx.provide("storageDomain", {
		async open() {
			return { close: async () => {}, table: () => table };
		},
	});
	const tools = {};
	const subagents = { config: { maxActiveSubagents: { get: () => capacity } } };
	ctx.provide("tools", tools);
	ctx.provide("subagents", subagents);
	const agent = {
		id,
		session: { header: { cwd: process.cwd() }, snapshotEvents: () => [] },
		followups: [],
		followup(message) { this.followups.push(message); },
	};
	await apply(ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	return { ctx, agent, table, tools, subagents, commands };
}

async function runCommand(commands, agent, name, rawInput) {
	const definition = commands.registered.find((entry) => entry.name === name);
	assert.ok(definition, `${name} is registered`);
	return definition.handler({
		commandId: `command-${rawInput}`,
		agent,
		rawInput,
		attachments: [],
		signal: new AbortController().signal,
	});
}

function makeDelegationDriver({ ctx, agent, tools, subagents }) {
	const active = new Map();
	let nextId = 0;
	let peak = 0;
	function finish(info) {
		if (!active.delete(info.runId)) return;
		ctx.emit(scopeTarget(subagents, agent), "subagent/end", { ...info, stopReason: "completed" });
	}
	function delegate(name, { signal = new AbortController().signal, failStart = false, finishImmediately = false } = {}) {
		const exec = { name, agent, signal };
		return ctx.waterfall(scopeTarget(tools, agent), "tools/execute", exec, async () => {
			if (failStart) return { isError: true, content: [{ type: "text", text: "provider rejected" }] };
			const id = ++nextId;
			const info = {
				runId: `run-${id}`,
				id: `child-${id}`,
				parentSessionId: agent.id,
				provider: "spawn",
				local: true,
			};
			active.set(info.runId, info);
			peak = Math.max(peak, active.size);
			ctx.emit(scopeTarget(subagents, agent), "subagent/start", info);
			if (finishImmediately) finish(info);
			return { isError: false, content: [{ type: "text", text: `started ${info.id}` }] };
		});
	}
	return { active, delegate, finish, peak: () => peak };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// Ordinary reviews use one shared acquisition path for both direct delegation
// tools. Background children, not immediate tool results, own their slots.
{
	const harness = await makeHarness();
	const { agent, commands } = harness;
	const driver = makeDelegationDriver(harness);
	const start = await runCommand(commands, agent, "review", "inspect delegation --concurrency 2");
	assert.equal(start.kind, "success", `regular --concurrency should start: ${start.text}`);
	assert.match(start.text, /Workers at once: 2/);
	assert.match((await runCommand(commands, agent, "review", "status")).text, /\(workers 2\)/);

	const first = driver.delegate("subagent");
	const second = driver.delegate("subagent_fork");
	let thirdSettled = false;
	const third = driver.delegate("subagent").finally(() => { thirdSettled = true; });
	await tick();
	assert.equal(driver.peak(), 2, "only two ordinary children may start at once");
	assert.equal(thirdSettled, false, "the third ordinary delegation waits for a slot");

	driver.finish(driver.active.get("run-1"));
	await third;
	await Promise.all([first, second]);
	for (const info of [...driver.active.values()]) driver.finish(info);
	await runCommand(commands, agent, "end-review", "done");
}

// The live Harness capacity clamp is shared with deep mode, but the requested
// value remains visible in durable status exactly as it is for fleet reviews.
{
	const harness = await makeHarness({ id: "session-regular-capacity", capacity: 2 });
	const { agent, commands } = harness;
	const driver = makeDelegationDriver(harness);
	const start = await runCommand(commands, agent, "review", "inspect capacity --concurrency 4");
	assert.equal(start.kind, "success", start.text);
	assert.match(start.text, /Workers at once: 2/);
	assert.match(start.text, /Warning: Requested review concurrency 4/);
	assert.match(start.text, /active-subagent limit \(2\)/);
	assert.match((await runCommand(commands, agent, "review", "status")).text, /\(workers 4\)/);

	void driver.delegate("subagent");
	void driver.delegate("subagent");
	let thirdSettled = false;
	const third = driver.delegate("subagent").finally(() => { thirdSettled = true; });
	await tick();
	assert.equal(driver.peak(), 2);
	assert.equal(thirdSettled, false);
	driver.finish(driver.active.get("run-1"));
	await third;
	for (const info of [...driver.active.values()]) driver.finish(info);
	await runCommand(commands, agent, "end-review", "done");
}

// Failed starts return their leases. A child that finishes synchronously also
// releases exactly once, before the tool result reaches the adapter.
{
	const harness = await makeHarness({ id: "session-regular-failure" });
	const { agent, commands } = harness;
	const driver = makeDelegationDriver(harness);
	await runCommand(commands, agent, "review", "inspect failures --concurrency 1");
	const failed = await driver.delegate("subagent", { failStart: true });
	assert.equal(failed.isError, true);
	const afterFailure = await driver.delegate("subagent");
	assert.equal(afterFailure.isError, false);
	assert.equal(driver.active.has("run-1"), true, "the failed start left capacity for the next child");
	driver.finish(driver.active.get("run-1"));
	await driver.delegate("subagent", { finishImmediately: true });
	const afterImmediate = await driver.delegate("subagent");
	assert.equal(afterImmediate.isError, false);
	assert.equal(driver.active.has("run-3"), true, "the synchronous completion returned capacity");
	driver.finish(driver.active.get("run-3"));
	await runCommand(commands, agent, "end-review", "done");
}

// Queue cancellation uses the calling tool's signal. /end-review also rejects
// waiters and unmounts the adapter without interrupting an admitted child.
{
	const harness = await makeHarness({ id: "session-regular-cancellation" });
	const { agent, commands } = harness;
	const driver = makeDelegationDriver(harness);
	await runCommand(commands, agent, "review", "inspect cancellation --concurrency 1");
	void driver.delegate("subagent");
	const controller = new AbortController();
	const cancelled = driver.delegate("subagent_fork", { signal: controller.signal });
	controller.abort();
	await assert.rejects(cancelled, (error) => error?.name === "AbortError");
	let lastSettled = false;
	const last = driver.delegate("subagent").finally(() => { lastSettled = true; });
	await tick();
	assert.equal(lastSettled, false, "the cancelled waiter did not consume a slot");
	driver.finish(driver.active.get("run-1"));
	await last;
	let queuedSettled = false;
	const queued = driver.delegate("subagent").finally(() => { queuedSettled = true; });
	await tick();
	assert.equal(queuedSettled, false, "the next call waits behind the admitted child");
	const done = await runCommand(commands, agent, "end-review", "done");
	assert.equal(done.kind, "success", done.text);
	await assert.rejects(queued, (error) => error?.name === "AbortError");
	assert.equal(driver.active.has("run-2"), true, "finishing a review does not kill its running child");
	driver.finish(driver.active.get("run-2"));
}

// Capacity belongs to the review tree, not a process-global setting.
{
	const a = await makeHarness({ id: "session-regular-a" });
	const b = await makeHarness({ id: "session-regular-b" });
	await runCommand(a.commands, a.agent, "review", "inspect A --concurrency 1");
	await runCommand(b.commands, b.agent, "review", "inspect B --concurrency 1");
	const driverA = makeDelegationDriver(a);
	const driverB = makeDelegationDriver(b);
	void driverA.delegate("subagent");
	void driverB.delegate("subagent");
	let aWaiterSettled = false;
	let bWaiterSettled = false;
	const aWaiter = driverA.delegate("subagent").finally(() => { aWaiterSettled = true; });
	const bWaiter = driverB.delegate("subagent").finally(() => { bWaiterSettled = true; });
	await tick();
	assert.equal(driverA.active.size, 1);
	assert.equal(driverB.active.size, 1, "the other session keeps its own independent slot");
	assert.equal(aWaiterSettled, false);
	assert.equal(bWaiterSettled, false);
	driverA.finish(driverA.active.get("run-1"));
	await aWaiter;
	await tick();
	assert.equal(bWaiterSettled, false, "ending A's child does not admit work into B's tree");
	driverB.finish(driverB.active.get("run-1"));
	await bWaiter;
	for (const driver of [driverA, driverB]) for (const info of [...driver.active.values()]) driver.finish(info);
	await runCommand(a.commands, a.agent, "end-review", "done");
	await runCommand(b.commands, b.agent, "end-review", "done");
}

// Omitting the flag preserves the old regular path: no local slot pool and no
// listeners intercepting generic delegation.
{
	const harness = await makeHarness({ id: "session-regular-unflagged" });
	const { agent, commands } = harness;
	const driver = makeDelegationDriver(harness);
	await runCommand(commands, agent, "review", "inspect without a local limit");
	await Promise.all([driver.delegate("subagent"), driver.delegate("subagent"), driver.delegate("subagent")]);
	assert.equal(driver.peak(), 3);
	for (const info of [...driver.active.values()]) driver.finish(info);
	await runCommand(commands, agent, "end-review", "done");
}

// A child publication and its tool result form one admission transaction.
// Otherwise a later call can publish first, be paired to the earlier call's
// pending lease, and have its own lease released while its child stays live.
{
	const harness = await makeHarness({ id: "session-regular-reordered-starts" });
	const { ctx, agent, tools, subagents, commands } = harness;
	await runCommand(commands, agent, "review", "inspect reordered starts --concurrency 2");
	const calls = [];
	const live = new Set();
	let nextId = 0;
	let peak = 0;
	const deferred = () => {
		const exec = { name: "subagent", agent, signal: new AbortController().signal };
		return ctx.waterfall(scopeTarget(tools, agent), "tools/execute", exec, () => new Promise((resolve) => {
			const id = ++nextId;
			const info = { runId: `run-${id}`, id: `child-${id}`, parentSessionId: agent.id, provider: "spawn", local: true };
			calls.push({
				info,
				publish() {
					live.add(info.runId);
					peak = Math.max(peak, live.size);
					ctx.emit(scopeTarget(subagents, agent), "subagent/start", info);
					resolve({ isError: false, content: [{ type: "text", text: `started ${info.id}` }] });
				},
			});
		}));
	};
	const first = deferred();
	const second = deferred();
	await tick();
	if (calls.length === 2) {
		// Reproduce the race in an adapter that admits both calls immediately.
		calls[1].publish();
		await second;
		const third = deferred();
		await tick();
		calls[2].publish();
		await third;
		calls[0].publish();
		await first;
	} else {
		// An adapter that serializes admission gives the children concurrent
		// lifetimes without ever allowing their launch identities to cross.
		calls[0].publish();
		await first;
		await tick();
		calls[1].publish();
		await second;
		const third = deferred();
		await tick();
		assert.equal(calls.length, 2, "the third start waits for an actual free slot");
		live.delete("run-1");
		ctx.emit(scopeTarget(subagents, agent), "subagent/end", { runId: "run-1", id: "child-1", parentSessionId: agent.id, provider: "spawn", local: true, stopReason: "completed" });
		await tick();
		calls[2].publish();
		await third;
	}
	assert.ok(peak <= 2, `reordered publication must never admit ${peak} live children`);
	for (const runId of [...live]) {
		ctx.emit(scopeTarget(subagents, agent), "subagent/end", { runId, id: `child-${runId.slice(4)}`, parentSessionId: agent.id, provider: "spawn", local: true, stopReason: "completed" });
	}
	await runCommand(commands, agent, "end-review", "done");
}

// Leases acquired behind another admission remain abortable and close with
// the review. Already-running admissions are not interrupted by teardown.
for (const mode of ["abort", "close"]) {
	const harness = await makeHarness({ id: `session-regular-admission-${mode}` });
	const { ctx, agent, tools, subagents, commands } = harness;
	await runCommand(commands, agent, "review", `inspect admission ${mode} --concurrency 2`);
	const controller = new AbortController();
	const delegate = (signal = new AbortController().signal) => {
		const exec = { name: "subagent", agent, signal };
		return ctx.waterfall(scopeTarget(tools, agent), "tools/execute", exec, () => new Promise((resolve) => {
			setTimeout(() => {
				const info = { runId: "admitted-child", id: "admitted-child", parentSessionId: agent.id, provider: "spawn", local: true };
				ctx.emit(scopeTarget(subagents, agent), "subagent/start", info);
				resolve({ isError: false, content: [{ type: "text", text: "started" }] });
			}, 100);
		}));
	};
	const first = delegate();
	const waiter = delegate(controller.signal);
	if (mode === "abort") controller.abort();
	else await runCommand(commands, agent, "end-review", "done");
	let timer;
	try {
		await assert.rejects(
			Promise.race([
				waiter,
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error(`${mode} left the leased waiter blocked`), 50));
				}),
			]),
			(error) => error?.name === "AbortError",
			`${mode} must settle the queued admission before the predecessor finishes`,
		);
	} finally {
		clearTimeout(timer);
		await first;
		await waiter.catch(() => undefined);
		if (mode === "abort") await runCommand(commands, agent, "end-review", "done");
	}
}

console.log("concurrency: all assertions passed");
