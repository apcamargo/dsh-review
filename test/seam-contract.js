import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { SubagentRuntime } from "@deepseek-ai/dsh-subagent";
import * as spawn from "@deepseek-ai/dsh-subagent-spawn-in-process";
import { runAgent } from "../lib/fleet/agents.js";
import { REVIEWER_SCHEMA } from "../lib/fleet/schemas.js";
import { readHarnessActivationCapacity } from "../lib/subagent-pool.js";

const parent = {
	id: "session-seam-canary-0001",
	options: {},
	session: { header: { id: "session-seam-canary-0001" } },
	ctx: { get: () => undefined },
};
const agents = new Map([[parent.id, parent]]);
const ctx = new Context();
ctx.provide("workingDirectory", { ensure: async () => process.cwd() });
// The caller-delivered external run needs no projection state. The real runtime
// still registers all three projections while it initializes.
ctx.provide("sessionProjections", { register: async () => ({ stateOf: () => ({}) }) });
ctx.provide("agents", { get: (id) => agents.get(id) });
ctx.provide("tools", { get: (name) => ({ name }) });
await ctx.plugin(SubagentRuntime, { maxDepth: 2, maxActiveSubagents: 6 });
spawn.apply(ctx, { providerName: "spawn" });
assert.equal(readHarnessActivationCapacity(ctx.subagents), 6, "the real runtime exposes its live maxActiveSubagents limit publicly");

let received;
let disposals = 0;
const structured = { findings: [], sideEffects: [] };
ctx.subagents.registerProvider({
	name: "seam-external",
	capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
	inheritsParentContext: false,
	async start(request) {
		received = request;
		return {
			id: "child-seam-canary-0001",
			result: Promise.resolve({ stopReason: "completed", structured, output: [{ type: "text", text: "worker output" }] }),
			dispose: async () => { disposals++; },
		};
	},
});

const settings = {
	reviewerProvider: "seam-external",
	reviewerAgentOptions: { provider: "contract-provider", model: "contract-model", reasoningEffort: "high", maxTokens: 1234 },
	reviewerTools: ["bash"],
	reviewerTimeoutMs: 10_000,
};
const result = await runAgent({
	ctx,
	settings,
	kind: "reviewer",
	label: "seam-canary",
	prompt: "review the fixture",
	persona: "be exact",
	outputSchema: REVIEWER_SCHEMA,
	parent,
	signal: new AbortController().signal,
	guardProfile: "static",
});

assert.equal(result.ok, true, `runAgent did not complete through the real activation manager: ${result.reason ?? "unknown error"}`);
assert.deepEqual(result.structured, structured);
assert.deepEqual(result.output, [{ type: "text", text: "worker output" }]);
assert.ok(received, "the provider did not receive a resolved request");
assert.deepEqual(received.prompt, [{ type: "text", text: "be exact\n\nreview the fixture" }]);
assert.equal(received.parent, parent);
assert.equal(received.outputSchema, REVIEWER_SCHEMA);
assert.deepEqual(received.agentOptions, settings.reviewerAgentOptions);
assert.equal(received.cwd, process.cwd());
assert.equal(disposals, 1, "the completed activation must dispose its provider run exactly once");

console.log("seam contract: all assertions passed");
