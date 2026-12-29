#!/usr/bin/env node
// uat - browser acceptance tester driven by Claude. Run `uat.mjs help`.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { transcriptUsage } from "../lib/usage.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), "..");

// Node 20 has WebSocket only behind a flag; the daemon needs it for CDP.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 20 || (major === 20 && minor < 10)) {
	console.error(`uat needs Node.js 20.10 or newer (you have ${process.versions.node}).`);
	process.exit(1);
}

const HELP = `uat - acceptance tests clicked through in a headless browser, with a live dashboard.

Run lifecycle
  init --plan <plan.json|->  [--port 4790]   validate the plan, create .uat/runs/<id>/, start the daemon
                                              (headless Chrome + dashboard); prints the dashboard URL
  status                                      progress and every scenario's state
  report                                      write the self-contained report.html, print its path
  stop                                        write the report, close the browser and the daemon
  runs                                        list runs in this folder

Driving one scenario (S = scenario id, e.g. S1; ref = element ref from the snapshot, e.g. e12)
  start S                       open S's own isolated tab at its URL, print the page snapshot
  snap S [--full]               accessibility snapshot: roles, names, values and [ref=eN] handles
  text S                        visible text of the page
  look S                        save a screenshot and print its path (open it to check the look)
  click S <ref> [--double]      real mouse click; prints the new snapshot
  fill S <ref> <value>          replace an input's value ({{VAR}} comes from .uat/.env, masked in logs)
  type S <text>                 type into the focused element
  select S <ref> <value|label>  choose an option of a <select>
  check S <ref> [--off]         tick (or untick) a checkbox / switch
  hover S <ref>
  press S <key>                 Enter, Tab, Escape, Backspace, ArrowDown, … or one character
  goto S <url>                  open a URL (relative to the plan URL)
  back S | reload S
  wait S <text> [--gone] [--timeout 10]   wait for a text to appear (or disappear)
  eval S <js>                   evaluate JavaScript in the page, print the result

Results
  step S <n> pass               step n verified - a screenshot, URL and console errors are attached
  step S <n> fail --reason "…"  step n failed: say what was expected and what happened instead;
                                the remaining steps are skipped and the scenario is failed
  fail S --reason "…"           fail the scenario outside a step (site down, cannot start)
  note S <text> [--warn]        add a note shown in the scenario detail
  usage S --transcript <file>   record the tokens S's runner used, summed from its transcript (JSONL);
                                or --tokens <n> when only a total is known

Other
  demo [--port 4791]            serve the bundled demo app (for trying uat out) in the foreground
  help

Global: --run <dir> picks a run (default: the latest in ./.uat). Variables for {{VAR}} live in ./.uat/.env.`;

// ---- argument parsing ----------------------------------------------------------------------

function parseArgs(argv) {
	const pos = [];
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--")) {
			const [k, v] = a.slice(2).split(/=(.*)/s);
			if (v !== undefined) flags[k] = v;
			else if (i + 1 < argv.length && !argv[i + 1].startsWith("--") && !["full", "double", "gone", "off", "warn", "foreground"].includes(k)) flags[k] = argv[++i];
			else flags[k] = true;
		} else pos.push(a);
	}
	return { pos, flags };
}

const die = (msg, code = 1) => {
	console.error(msg);
	process.exit(code);
};

// ---- run discovery -------------------------------------------------------------------------

const UAT_DIR = resolve(process.cwd(), ".uat");

function runDir(flags) {
	if (flags.run) return resolve(flags.run);
	const cur = join(UAT_DIR, "current");
	if (!existsSync(cur)) die("No run yet. Start one with: uat.mjs init --plan plan.json");
	return resolve(UAT_DIR, readFileSync(cur, "utf8").trim());
}

function daemonInfo(dir) {
	const f = join(dir, "daemon.json");
	if (!existsSync(f)) die(`The run in ${dir} has no daemon. Start a new run with init.`);
	return JSON.parse(readFileSync(f, "utf8"));
}

async function call(dir, cmd, args = {}) {
	const info = daemonInfo(dir);
	let res;
	try {
		res = await fetch(`${info.url}api/cmd`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-UAT-Token": info.token },
			body: JSON.stringify({ cmd, args }),
		});
	} catch {
		die(`The run daemon is not running (${info.url}). Its results stay in ${dir}; start a new run with init.`);
	}
	const body = await res.json();
	if (!body.ok) die(`Error: ${body.error}`, 2);
	return body.out;
}

// ---- commands ------------------------------------------------------------------------------

async function init(flags) {
	const { normalizePlan } = await import("../lib/plan.mjs");
	const src = flags.plan;
	if (!src) die("init needs --plan <file> (or --plan - to read JSON from stdin)");
	const raw = src === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(src), "utf8");
	let plan;
	try {
		plan = normalizePlan(JSON.parse(raw));
	} catch (e) {
		die(`Invalid plan: ${e.message}`);
	}
	const d = new Date();
	const pad = (n) => String(n).padStart(2, "0");
	let id = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
	while (existsSync(join(UAT_DIR, "runs", id))) id += "b";
	const dir = join(UAT_DIR, "runs", id);
	mkdirSync(join(dir, "shots"), { recursive: true });
	writeFileSync(join(dir, "plan.json"), JSON.stringify(plan, null, 2));
	if (!existsSync(join(UAT_DIR, ".gitignore"))) writeFileSync(join(UAT_DIR, ".gitignore"), "*\n");
	writeFileSync(join(UAT_DIR, "current"), relative(UAT_DIR, dir));

	const log = openSync(join(dir, "daemon.log"), "a");
	const nodeArgs = typeof WebSocket === "undefined" ? ["--experimental-websocket"] : [];
	const child = spawn(process.execPath, [...nodeArgs, SELF, "daemon", "--run", dir, "--port", String(flags.port || 4790)], {
		detached: true,
		stdio: ["ignore", log, log],
		cwd: process.cwd(),
	});
	child.unref();
	const start = Date.now();
	while (!existsSync(join(dir, "daemon.json"))) {
		if (Date.now() - start > 15000) die(`The daemon did not start. See ${join(dir, "daemon.log")}`);
		if (child.exitCode !== null) die(`The daemon exited. See ${join(dir, "daemon.log")}:\n${readFileSync(join(dir, "daemon.log"), "utf8").slice(-1500)}`);
		await new Promise((r) => setTimeout(r, 100));
	}
	const info = daemonInfo(dir);
	const steps = plan.scenarios.reduce((n, s) => n + s.steps.length, 0);
	console.log(`Run ${id}: ${plan.scenarios.length} scenarios, ${steps} steps, target ${plan.url}`);
	console.log(`Dashboard: ${info.url}`);
	console.log(`Run folder: ${dir}`);
	console.log(`Scenarios: ${plan.scenarios.map((s) => s.id).join(" ")}`);
}

async function daemon(flags) {
	if (typeof WebSocket === "undefined") die("The daemon needs WebSocket: run it on Node 22+ or with --experimental-websocket.");
	const { startDaemon } = await import("../lib/server.mjs");
	await startDaemon(resolve(flags.run), { port: Number(flags.port) || 4790, projectDir: process.cwd() });
}

function runs() {
	const base = join(UAT_DIR, "runs");
	if (!existsSync(base)) return console.log("No runs in this folder.");
	for (const id of readdirSync(base).sort()) {
		const dir = join(base, id);
		const has = existsSync(join(dir, "report.html")) ? "report.html" : "no report";
		console.log(`${id}  ${has}  ${dir}`);
	}
}

function demo(flags) {
	const dir = join(ROOT, "examples", "demo-app");
	const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
	const port = Number(flags.port) || 4791;
	createServer((req, res) => {
		const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
		let f = join(dir, p === "/" ? "index.html" : p);
		if (!f.startsWith(dir) || !existsSync(f)) f = join(dir, "index.html");
		res.writeHead(200, { "Content-Type": types[extname(f)] || "application/octet-stream" }).end(readFileSync(f));
	}).listen(port, "127.0.0.1", () => console.log(`Demo app: http://127.0.0.1:${port}/  (Ctrl+C to stop)`));
}

const SCENARIO_CMDS = {
	start: (p) => ({}),
	snap: (p, f) => ({ full: !!f.full }),
	text: () => ({}),
	look: () => ({}),
	click: (p, f) => ({ ref: need(p[1], "ref"), double: !!f.double }),
	hover: (p) => ({ ref: need(p[1], "ref") }),
	fill: (p) => ({ ref: need(p[1], "ref"), value: p.slice(2).join(" ") }),
	type: (p) => ({ text: need(p.slice(1).join(" "), "text") }),
	select: (p) => ({ ref: need(p[1], "ref"), value: need(p.slice(2).join(" "), "value") }),
	check: (p, f) => ({ ref: need(p[1], "ref"), checked: !f.off }),
	press: (p) => ({ key: need(p[1], "key") }),
	goto: (p) => ({ url: need(p[1], "url") }),
	back: () => ({}),
	reload: () => ({}),
	wait: (p, f) => ({ text: need(p.slice(1).join(" "), "text"), gone: !!f.gone, timeout: f.timeout || 10 }),
	eval: (p) => ({ js: need(p.slice(1).join(" "), "js") }),
	step: (p, f) => ({ n: need(p[1], "step number"), status: need(p[2], "pass|fail"), reason: typeof f.reason === "string" ? f.reason : undefined }),
	fail: (p, f) => ({ reason: typeof f.reason === "string" ? f.reason : p.slice(1).join(" ") || undefined }),
	note: (p, f) => ({ text: need(p.slice(1).join(" "), "text"), level: f.warn ? "warn" : "info" }),
	usage: (p, f) => {
		if (typeof f.transcript === "string") {
			try {
				return { usage: transcriptUsage(f.transcript) };
			} catch (e) {
				die(e.message);
			}
		}
		const n = Number(f.tokens);
		if (!Number.isFinite(n) || n < 0) die("usage needs --transcript <file> or --tokens <n>. See: uat.mjs help");
		return { usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: Math.round(n), calls: 0, model: null, totalOnly: true } };
	},
};

function need(v, what) {
	if (v === undefined || v === "") die(`Missing ${what}. See: uat.mjs help`);
	return v;
}

async function main() {
	const [cmd, ...rest] = process.argv.slice(2);
	const { pos, flags } = parseArgs(rest);
	switch (cmd) {
		case undefined:
		case "help":
		case "--help":
		case "-h":
			return console.log(HELP);
		case "init":
			return init(flags);
		case "daemon":
			return daemon(flags);
		case "runs":
			return runs();
		case "demo":
			return demo(flags);
		case "status":
		case "report":
		case "stop": {
			const out = await call(runDir(flags), cmd);
			return console.log(cmd === "status" ? out : `Report: ${out}`);
		}
		case "state":
			return console.log(JSON.stringify(await call(runDir(flags), "state"), null, 1));
	}
	if (!SCENARIO_CMDS[cmd]) die(`Unknown command "${cmd}".\n\n${HELP}`);
	const id = need(pos[0], "scenario id");
	const out = await call(runDir(flags), cmd, { id, ...SCENARIO_CMDS[cmd](pos, flags) });
	console.log(out);
}

main().catch((e) => die(e.stack || String(e)));
