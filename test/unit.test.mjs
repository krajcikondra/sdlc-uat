import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizePlan } from "../lib/plan.mjs";
import { reduce } from "../lib/state.mjs";
import { expandVars, makeMasker } from "../lib/server.mjs";
import { sameSite } from "../lib/actions.mjs";
import { transcriptUsage, fmtTokens } from "../lib/usage.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const plan = normalizePlan({
	url: "http://127.0.0.1:4791/",
	scenarios: [
		{ name: "A", steps: ["one", { action: "two", expect: "ok" }] },
		{ id: "TC 2", name: "B", steps: [{ action: "x" }, { action: "y" }, { action: "z" }] },
	],
});

test("plan: default ids, string steps and sanitised ids", () => {
	assert.equal(plan.scenarios[0].id, "S1");
	assert.equal(plan.scenarios[1].id, "TC-2");
	assert.deepEqual(plan.scenarios[0].steps[0], { n: 1, action: "one" });
	assert.equal(plan.scenarios[0].steps[1].expect, "ok");
	assert.equal(plan.title, "127.0.0.1:4791");
});

test("plan: rejects bad input", () => {
	assert.throws(() => normalizePlan({ scenarios: [] }), /url/);
	assert.throws(() => normalizePlan({ url: "ftp://x", scenarios: [{ name: "a", steps: ["b"] }] }), /http/);
	assert.throws(() => normalizePlan({ url: "http://x", scenarios: [{ name: "a", steps: [] }] }), /steps/);
	assert.throws(() => normalizePlan({ url: "http://x", scenarios: [{ id: "A", name: "a", steps: ["b"] }, { id: "A", name: "c", steps: ["d"] }] }), /duplicate/);
});

const ev = (type, extra, at = 1000) => ({ type, at, ...extra });

test("state: pass flow advances steps and finishes the scenario", () => {
	const s = reduce([ev("run.start", { plan }), ev("scenario.start", { id: "S1" }, 1100), ev("step.result", { id: "S1", n: 1, status: "pass" }, 1200)]);
	assert.equal(s.scenarios[0].status, "running");
	assert.equal(s.scenarios[0].steps[1].status, "running");
	assert.equal(s.totals.progress, 20);
	const s2 = reduce([ev("run.start", { plan }), ev("scenario.start", { id: "S1" }), ev("step.result", { id: "S1", n: 1, status: "pass" }), ev("step.result", { id: "S1", n: 2, status: "pass" }, 1500)]);
	assert.equal(s2.scenarios[0].status, "passed");
	assert.equal(s2.scenarios[0].endedAt, 1500);
	assert.equal(s2.totals.done, 1);
	assert.equal(s2.totals.finished, false);
});

test("state: a failed step skips the rest and the run ends when all are done", () => {
	const s = reduce([
		ev("run.start", { plan }),
		ev("scenario.start", { id: "S1" }),
		ev("step.result", { id: "S1", n: 1, status: "pass" }),
		ev("step.result", { id: "S1", n: 2, status: "pass" }, 1300),
		ev("scenario.start", { id: "TC-2" }),
		ev("step.result", { id: "TC-2", n: 1, status: "fail", reason: "boom" }, 2000),
		ev("run.stop", {}, 9000),
	]);
	const b = s.scenarios[1];
	assert.equal(b.status, "failed");
	assert.equal(b.reason, "boom");
	assert.deepEqual(b.steps.map((x) => x.status), ["failed", "skipped", "skipped"]);
	assert.equal(s.totals.progress, 100);
	assert.equal(s.totals.finished, true);
	assert.equal(s.run.endedAt, 2000, "end time is the last verdict, not the stop");
});

test("state: scenario.fail without steps and stray events", () => {
	const s = reduce([ev("run.start", { plan }), ev("scenario.fail", { id: "S1", reason: "site down" }), ev("step.result", { id: "S1", n: 2, status: "pass" }), ev("note", { id: "nope", text: "x" })]);
	assert.equal(s.scenarios[0].status, "failed");
	assert.deepEqual(s.scenarios[0].steps.map((x) => x.status), ["skipped", "skipped"]);
});

test("variables expand and secrets are masked", () => {
	const vars = { USER: "demo@example.com", PASSWORD: "hunter22", X: "ab" };
	assert.equal(expandVars("{{USER}} / {{ PASSWORD }}", vars), "demo@example.com / hunter22");
	assert.throws(() => expandVars("{{NOPE}}", vars), /not defined/);
	const mask = makeMasker(vars);
	assert.equal(mask("typed hunter22 for demo@example.com, ab"), "typed •••• for ••••, ab");
	assert.deepEqual(mask({ a: ["hunter22"], n: 1 }), { a: ["••••"], n: 1 });
});

test("sameSite: a www redirect stays on the tested site, other hosts do not", () => {
	assert.equal(sameSite("https://www.seznam.cz/", "https://seznam.cz"), true);
	assert.equal(sameSite("https://seznam.cz/x", "https://www.seznam.cz"), true);
	assert.equal(sameSite("https://seznam.cz/x", "https://seznam.cz"), true);
	assert.equal(sameSite("https://cmp.seznam.cz/", "https://seznam.cz"), false);
	assert.equal(sameSite("https://www.novinky.cz/", "https://seznam.cz"), false);
	assert.equal(sameSite("http://www.seznam.cz/", "https://seznam.cz"), false);
	assert.equal(sameSite("http://127.0.0.1:4792/", "http://127.0.0.1:4791"), false);
});

test("usage: sums a transcript, the last line of each API call counts", () => {
	const u = (i, cw, cr, o) => ({ input_tokens: i, cache_creation_input_tokens: cw, cache_read_input_tokens: cr, output_tokens: o });
	const lines = [
		{ type: "user", message: { role: "user", content: "Scenario S1" } },
		{ type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", usage: u(2, 6000, 0, 10) } },
		{ type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", usage: u(2, 6000, 0, 100) } },
		{ type: "assistant", message: { id: "m2", model: "claude-sonnet-5-5", usage: u(2, 500, 6000, 50) } },
	];
	const f = join(mkdtempSync(join(tmpdir(), "uat-")), "agent.jsonl");
	writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
	assert.deepEqual(transcriptUsage(f), { input: 4, cacheWrite: 6500, cacheRead: 6000, output: 150, total: 12654, calls: 2, model: "claude-sonnet-5-5" });
	writeFileSync(f, JSON.stringify(lines[0]));
	assert.throws(() => transcriptUsage(f), /No token usage/);
});

test("usage: token formatting and run totals", () => {
	assert.deepEqual([0, 950, 1234, 12000, 134371, 2500000].map(fmtTokens), ["0", "950", "1.2k", "12k", "134k", "2.5M"]);
	const usage = { input: 4, cacheWrite: 6500, cacheRead: 6000, output: 150, total: 12654, calls: 2, model: "m" };
	const s = reduce([ev("run.start", { plan }), ev("scenario.usage", { id: plan.scenarios[0].id, usage }), ev("scenario.usage", { id: plan.scenarios[1].id, usage: { ...usage, total: 1000 } })]);
	assert.equal(s.scenarios[0].usage.total, 12654);
	assert.equal(s.totals.usage.total, 13654);
	assert.equal(s.totals.usage.scenarios, 2);
	assert.equal(s.totals.usage.detailedTotal, 13654);
	assert.equal(reduce([ev("run.start", { plan })]).totals.usage, null);
});
