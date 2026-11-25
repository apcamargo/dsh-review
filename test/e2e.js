/**
 * End-to-end test: the full `/review` command flow against a real git
 * repository through a real `child_process` implementation of the subprocess
 * seam, with the review state over an in-memory domain table.
 *
 * @module @apcamargo/dsh-review/e2e
 */

import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { realSubprocess } from "./fixtures/real-subprocess.js";
import { injectable } from "./fixtures/cordis-mock.js";
import { runCommand as runProcess } from "../lib/git.js";
import { apply } from "../lib/index.js";

/** Real collect-mode implementation of the subprocess seam over child_process. */
const subprocess = realSubprocess;

/** In-memory KV table mock with durable-boundary validation. */
function makeTable() {
	const records = new Map();
	return {
		get: (key) => records.get(key),
		put: async (key, value) => {
			records.set(key, structuredClone(value));
		},
		delete: async (key) => records.delete(key),
		update: async (key, fn) => {
			const next = fn(records.get(key));
			records.set(key, structuredClone(next));
			return structuredClone(next);
		},
		entries: () => records.entries(),
		keys: () => records.keys(),
		get size() {
			return records.size;
		},
	};
}

const sharedTable = makeTable();
const storageDomain = {
	async open(spec) {
		return {
			name: spec.name,
			close: async () => {},
			table: () => sharedTable,
		};
	},
};

const registered = [];
const commands = {
	register(definition) {
		registered.push(definition);
		return () => registered.splice(registered.indexOf(definition), 1);
	},
};

const effects = [];
const titleState = { current: undefined, calls: [] };
const sessionTitle = {
	get() {
		return titleState.current;
	},
	rename(session, title) {
		titleState.calls.push(title);
		titleState.current = title;
	},
};
const ctx = injectable({
	commands,
	subprocess,
	storageDomain,
	sessionTitle,
	get(name) {
		return this[name];
	},
	listeners: [],
	on(event, listener) {
		this.listeners.push({ event, listener });
		return () => {};
	},
	effect(execute, label) {
		for (const disposer of execute()) effects.push({ label, disposer });
	},
});

const AGENT = {
	id: "session-e2e-0001",
	session: { header: {}, snapshotEvents: () => [] },
	followups: [],
	followup(message) {
		this.followups.push(message);
	},
};

async function runCommand(commandName, rawInput) {
	const definition = registered.find((entry) => entry.name === commandName);
	assert.ok(definition, `command ${commandName} registered`);
	return definition.handler({
		commandId: "e2e-command-id",
		agent: AGENT,
		rawInput,
		attachments: [],
		signal: new AbortController().signal,
	});
}

async function main() {
	const root = await mkdtemp(path.join(tmpdir(), "dsh-review-e2e-"));
	try {
		const git = async (...args) => {
			const result = await runProcess(ctx, ["git", ...args], root, undefined);
			assert.equal(result.code, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
		};
		await git("init", "-b", "main");
		await git("config", "user.email", "test@example.com");
		await git("config", "user.name", "Test");
		await writeFile(path.join(root, "README.md"), "# test\n");
		await git("add", ".");
		await git("commit", "-m", "initial commit");
		await git("checkout", "-b", "feature");

		AGENT.session.header.cwd = root;

		// apply() over the harness-shaped context.
		await apply(ctx);

		// Bare invocation defaults to an uncommitted-changes review.
		let result = await runCommand("review", "");
		assert.equal(result.kind, "success");
		assert.match(result.text, /Review started: current changes/);
		assert.equal(AGENT.followups.length, 1);
		assert.deepEqual(titleState.calls, ["Review uncommitted changes"]);
		await runCommand("end-review", "done");

		// Branch review against main through REAL git.
		result = await runCommand("review", "branch main");
		assert.equal(result.kind, "success");
		assert.match(result.text, /Review started: changes against 'main'/);
		assert.equal(AGENT.followups.length, 2);
		assert.equal(titleState.calls.length, 1, "a second review leaves the title unchanged");
		const prompt = AGENT.followups[1].content[0].text;
		assert.match(prompt, /Review the code changes against the base branch 'main'/);
		assert.match(prompt, /merge base commit for this comparison is [0-9a-f]{40}/);

		// Project guidelines: REVIEW_GUIDELINES.md anchored on a DSH .agents marker.
		await mkdir(path.join(root, ".agents"), { recursive: true });
		await writeFile(path.join(root, "REVIEW_GUIDELINES.md"), "Always check the error budget.\n");
		await runCommand("end-review", "done");

		// Bare `/review branch` (no name) compares against the default branch
		// through REAL git: no remote in this repo, so the local main wins. The
		// prompt content itself is pinned by the named-branch review above.
		result = await runCommand("review", "branch");
		assert.equal(result.kind, "success");
		assert.match(result.text, /Review started: changes against 'main'/);
		assert.equal(AGENT.followups.length, 3);
		await runCommand("end-review", "done");

		// Explicit uncommitted review through REAL git; the project guidelines
		// read from the real .agents anchor ride the prompt.
		result = await runCommand("review", "uncommitted");
		assert.equal(result.kind, "success");
		assert.ok(AGENT.followups[3].content[0].text.includes("Always check the error budget."));

		// Finish this review so the following scenario starts clean.
		result = await runCommand("end-review", "summarize");
		assert.equal(result.kind, "success");

		// Outside a git repository: git-dependent modes fail loud, path reviews work.
		const plainDir = await mkdtemp(path.join(tmpdir(), "dsh-review-norepo-"));
		try {
			AGENT.session.header.cwd = plainDir;
			result = await runCommand("review", "uncommitted");
			assert.equal(result.kind, "error");
			assert.match(result.text, /Not a git repository/);
			assert.match(result.text, /\/review path/);
			result = await runCommand("review", "path .");
			assert.equal(result.kind, "success");
			assert.match(result.text, /Review started: paths: \./);
			assert.ok(AGENT.followups[5].content[0].text.includes("Review the code in the following paths: ."));
			await runCommand("end-review", "done");

			// Bare @path input (the composer file picker's text) promotes to the
			// path snapshot review with the marker stripped — outside a git
			// repository, where the snapshot review is at home.
			result = await runCommand("review", "@.");
			assert.equal(result.kind, "success");
			assert.match(result.text, /Review started: paths: \./);
			assert.ok(AGENT.followups[6].content[0].text.includes("Review the code in the following paths: ."));
			await runCommand("end-review", "done");
		} finally {
			await rm(plainDir, { recursive: true, force: true });
			AGENT.session.header.cwd = root;
		}

		// A repository with no `main` branch anywhere (master default, no
		// remote): the bare branch review falls back to master through REAL git.
		const masterRoot = await mkdtemp(path.join(tmpdir(), "dsh-review-master-"));
		try {
			const gitMaster = async (...args) => {
				const masterResult = await runProcess(ctx, ["git", ...args], masterRoot, undefined);
				assert.equal(masterResult.code, 0, `git ${args.join(" ")} failed: ${masterResult.stderr}`);
			};
			await gitMaster("init", "-b", "master");
			await gitMaster("config", "user.email", "test@example.com");
			await gitMaster("config", "user.name", "Test");
			await writeFile(path.join(masterRoot, "README.md"), "# test\n");
			await gitMaster("add", ".");
			await gitMaster("commit", "-m", "initial commit");
			AGENT.session.header.cwd = masterRoot;
			result = await runCommand("review", "branch");
			assert.equal(result.kind, "success");
			assert.match(result.text, /Review started: changes against 'master'/);
			assert.equal(AGENT.followups.length, 8);
			// Finish the review with the bare `/end-review` command.
			result = await runCommand("end-review", "");
			assert.equal(result.kind, "success");
		} finally {
			await rm(masterRoot, { recursive: true, force: true });
			AGENT.session.header.cwd = root;
		}

		// An unreadable project guidelines file fails the review loudly instead of
		// silently reviewing without the project's rules. (A root user can read any
		// file, so the permission cannot be withheld from it.)
		if (process.getuid?.() !== 0) {
			const guidelinesRoot = await mkdtemp(path.join(tmpdir(), "dsh-review-guidelines-"));
			try {
				await mkdir(path.join(guidelinesRoot, ".agents"));
				const guidelinesPath = path.join(guidelinesRoot, "REVIEW_GUIDELINES.md");
				await writeFile(guidelinesPath, "Always check the error budget.\n");
				await chmod(guidelinesPath, 0o000);
				AGENT.session.header.cwd = guidelinesRoot;
				const followupsBefore = AGENT.followups.length;
				const result = await runCommand("review", "path .");
				assert.equal(result.kind, "error");
				assert.match(result.text, /REVIEW_GUIDELINES\.md/);
				assert.equal(AGENT.followups.length, followupsBefore);
				assert.match((await runCommand("review", "status")).text, /no review active/);
			} finally {
				await rm(guidelinesRoot, { recursive: true, force: true });
				AGENT.session.header.cwd = root;
			}
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
	console.log("e2e: all assertions passed");
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
