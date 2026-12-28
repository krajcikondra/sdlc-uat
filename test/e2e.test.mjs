// Drives the bundled demo app end to end through the CLI and the daemon (needs Chrome).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { findChrome } from "../lib/cdp.mjs";

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/uat.mjs");
let chrome = true;
try {
	findChrome();
} catch {
	chrome = false;
}
const dir = mkdtempSync(join(tmpdir(), "uat-e2e-"));
const DEMO_PORT = 4891;
let demo;
const uat = (...args) => execFileSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8" });
const ref = (snap, pattern) => snap.split("\n").find((l) => pattern.test(l))?.match(/\[ref=(e\d+)\]/)?.[1];

before(async () => {
	if (!chrome) return;
	demo = spawn(process.execPath, [CLI, "demo", "--port", String(DEMO_PORT)], { stdio: "ignore" });
	await new Promise((r) => setTimeout(r, 500));
	execFileSync("mkdir", ["-p", join(dir, ".uat")]);
	writeFileSync(join(dir, ".uat", ".env"), "DEMO_PASSWORD=demo1234\n");
	writeFileSync(
		join(dir, "plan.json"),
		JSON.stringify({
			url: `http://127.0.0.1:${DEMO_PORT}/`,
			scenarios: [
				{ id: "S1", name: "Sign in", steps: [{ action: "Sign in", expect: "My tasks" }] },
				{ id: "S2", name: "Counter", steps: [{ action: "Sign in" }, { action: "Tick a task", expect: "1 open task" }] },
			],
		}),
	);
});

after(() => {
	try {
		uat("stop");
	} catch {}
	demo?.kill();
	rmSync(dir, { recursive: true, force: true });
});

test("a run passes and fails scenarios through the daemon", { skip: !chrome && "no Chrome installed", timeout: 90000 }, async () => {
	const init = uat("init", "--plan", "plan.json", "--port", "4890");
	assert.match(init, /Dashboard: http:\/\/127\.0\.0\.1:\d+\//);

	let snap = uat("start", "S1");
	uat("fill", "S1", ref(snap, /textbox "Email"/), "demo@example.com");
	uat("fill", "S1", ref(snap, /textbox "Password"/), "{{DEMO_PASSWORD}}");
	snap = uat("click", "S1", ref(snap, /button "Sign in"/));
	assert.match(snap, /heading "My tasks"/);
	assert.match(uat("step", "S1", "1", "pass"), /Scenario is passed/);

	snap = uat("start", "S2");
	uat("fill", "S2", ref(snap, /textbox "Email"/), "demo@example.com");
	uat("fill", "S2", ref(snap, /textbox "Password"/), "{{DEMO_PASSWORD}}");
	snap = uat("press", "S2", "Enter");
	uat("step", "S2", "1", "pass");
	uat("check", "S2", ref(snap, /checkbox "Write the release notes"/));
	assert.match(uat("text", "S2"), /2 open tasks/);
	uat("step", "S2", "2", "fail", "--reason", "Counter still says 2 open tasks");

	const state = JSON.parse(uat("state"));
	assert.equal(state.totals.passed, 1);
	assert.equal(state.totals.failed, 1);
	assert.equal(state.totals.finished, true);
	assert.ok(state.scenarios[1].steps[1].shot, "failed step has a screenshot");

	const runDir = resolve(dir, ".uat", readFileSync(join(dir, ".uat", "current"), "utf8").trim());
	const events = readFileSync(join(runDir, "events.jsonl"), "utf8");
	assert.ok(!events.includes("demo1234"), "the secret never reaches the event log");
	const report = uat("report").replace("Report: ", "").trim();
	assert.ok(existsSync(report));
	assert.match(readFileSync(report, "utf8"), /__UAT_STATE__.*data:image\/jpeg;base64/s);
});
