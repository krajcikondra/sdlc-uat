// The run daemon: one long-lived process per run. It owns the headless Chrome, one isolated tab per
// scenario, the event log and the dashboard (HTTP + Server-Sent Events on 127.0.0.1). The CLI sends
// it commands over POST /api/cmd with a per-run token.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Browser } from "./cdp.mjs";
import { Page } from "./actions.mjs";
import { reduce, summary } from "./state.mjs";
import { fmtTokens } from "./usage.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DASHBOARD_HTML = join(ROOT, "dashboard", "index.html");
export const DEFAULT_PORT = 4790;
const IDLE_EXIT_MS = 60 * 60 * 1000;

/** KEY=VALUE lines of .uat/.env (quotes optional, # comments). */
export function readEnvFile(file) {
	const vars = {};
	if (!existsSync(file)) return vars;
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
		if (!m) continue;
		let v = m[2];
		if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
		vars[m[1]] = v;
	}
	return vars;
}

export function makeMasker(vars) {
	const secrets = Object.values(vars).filter((v) => v && v.length >= 3).sort((a, b) => b.length - a.length);
	return (value) => {
		if (typeof value === "string") {
			let s = value;
			for (const x of secrets) s = s.split(x).join("••••");
			return s;
		}
		if (Array.isArray(value)) return value.map((v) => makeMasker(vars)(v));
		if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, makeMasker(vars)(v)]));
		return value;
	};
}

export function expandVars(text, vars) {
	return String(text).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, name) => {
		if (!(name in vars)) throw new Error(`Variable {{${name}}} is not defined. Add ${name}=… to .uat/.env in the project folder.`);
		return vars[name];
	});
}

/** Self-contained report.html: the dashboard with the final state and screenshots inlined. */
export function buildReport(runDir, state) {
	const copy = structuredClone(state);
	copy.generatedAt = Date.now();
	for (const s of copy.scenarios)
		for (const st of s.steps) {
			if (!st.shot) continue;
			const f = join(runDir, st.shot);
			st.shot = existsSync(f) ? `data:image/jpeg;base64,${readFileSync(f).toString("base64")}` : null;
		}
	const html = readFileSync(DASHBOARD_HTML, "utf8");
	const json = JSON.stringify(copy).replace(/</g, "\\u003c");
	const out = html.replace("</head>", `<script>window.__UAT_STATE__ = ${json};</script>\n</head>`);
	const file = join(runDir, "report.html");
	writeFileSync(file, out);
	return file;
}

export async function startDaemon(runDir, { port: wantedPort = DEFAULT_PORT, projectDir = process.cwd() } = {}) {
	const eventsFile = join(runDir, "events.jsonl");
	const shotsDir = join(runDir, "shots");
	mkdirSync(shotsDir, { recursive: true });
	const plan = JSON.parse(readFileSync(join(runDir, "plan.json"), "utf8"));
	const envFile = join(projectDir, ".uat", ".env");
	const vars = readEnvFile(envFile);
	const mask = makeMasker(vars);
	const token = randomBytes(16).toString("hex");
	let baseOrigin = null;
	try {
		baseOrigin = new URL(plan.url).origin;
	} catch {}

	const events = existsSync(eventsFile)
		? readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
		: [];
	let state = reduce(events);
	const clients = new Set();
	const frames = new Map(); // scenario id -> latest JPEG
	const frameNotified = new Map();
	const pages = new Map(); // scenario id -> Page
	let browser = null;
	let browserStarting = null;
	let lastActivity = Date.now();
	let shotCounter = 0;
	let finishedHandled = state.totals.finished;

	function emit(event) {
		const e = mask({ ...event, at: Date.now() });
		events.push(e);
		appendFileSync(eventsFile, JSON.stringify(e) + "\n");
		state = reduce(events);
		broadcast("state", state);
		if (state.totals.finished && !finishedHandled) {
			finishedHandled = true;
			onFinished().catch((err) => console.error("finish failed:", err));
		}
	}

	function broadcast(type, data) {
		const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const res of clients) res.write(msg);
	}

	async function onFinished() {
		buildReport(runDir, state);
		broadcast("report", { file: "report.html" });
		for (const [id, p] of pages) {
			pages.delete(id);
			await p.close().catch(() => {});
		}
		if (browser) {
			const b = browser;
			browser = null;
			browserStarting = null;
			await b.close();
		}
	}

	async function getBrowser() {
		if (browser) return browser;
		browserStarting ??= Browser.launch().then((b) => (browser = b));
		return browserStarting;
	}

	function scenario(id) {
		const s = state.scenarios.find((x) => x.id === id);
		if (!s) throw new Error(`Unknown scenario "${id}". Known: ${state.scenarios.map((x) => x.id).join(", ")}`);
		return s;
	}

	function page(id) {
		const p = pages.get(id);
		if (!p) throw new Error(`Scenario ${id} has no open tab. Run: start ${id}`);
		return p;
	}

	function currentStep(id) {
		return scenario(id).steps.find((x) => x.status === "running")?.n ?? null;
	}

	async function capture(id, n) {
		const p = pages.get(id);
		if (!p) return {};
		const file = `shots/${id}-${String(n ?? 0).padStart(2, "0")}-${++shotCounter}.jpg`;
		let shot = null;
		try {
			writeFileSync(join(runDir, file), await p.screenshot());
			shot = file;
		} catch {}
		return { shot, url: await p.url(), errors: p.takeErrors() };
	}

	/** Runs one action on a scenario's tab and logs it; returns the text for the CLI. */
	async function act(id, text, fn, { snapAfter = false } = {}) {
		const s = scenario(id);
		if (s.status === "passed" || s.status === "failed") throw new Error(`Scenario ${id} is already ${s.status}.`);
		const p = page(id);
		const step = currentStep(id);
		try {
			const out = await fn(p);
			emit({ type: "action", id, step, text, ok: true });
			let result = out ? String(out) : "ok";
			if (snapAfter) result += "\n" + (await p.snapshot());
			return result;
		} catch (err) {
			emit({ type: "action", id, step, text, ok: false, error: err.message });
			throw err;
		}
	}

	const commands = {
		async start({ id }) {
			const s = scenario(id);
			if (s.status === "passed" || s.status === "failed") throw new Error(`Scenario ${id} is already ${s.status}.`);
			if (!pages.has(id)) {
				const b = await getBrowser();
				const p = new Page(b, await b.newPage(), {
					baseOrigin,
					onWarn: (text) => emit({ type: "note", id, text, level: "warn" }),
					onFrame: (buf) => {
						frames.set(id, buf);
						const last = frameNotified.get(id) || 0;
						if (Date.now() - last > 250) {
							frameNotified.set(id, Date.now());
							broadcast("frame", { id });
						}
					},
				});
				await p.init();
				pages.set(id, p);
				emit({ type: "scenario.start", id });
				const startUrl = plan.scenarios.find((x) => x.id === id)?.url || plan.url;
				try {
					await p.goto(expandVars(new URL(startUrl, plan.url).href, vars));
					emit({ type: "action", id, step: currentStep(id), text: `open ${startUrl}`, ok: true });
				} catch (err) {
					emit({ type: "action", id, step: currentStep(id), text: `open ${startUrl}`, ok: false, error: err.message });
					throw err;
				}
			}
			return pages.get(id).snapshot();
		},
		snap: ({ id, full }) => page(id).snapshot({ full: !!full }),
		text: ({ id }) => page(id).text(),
		click: ({ id, ref, double }) => act(id, `${double ? "double-click" : "click"} ${page(id).label(ref)}`, (p) => p.click(ref, { double: !!double }), { snapAfter: true }),
		hover: ({ id, ref }) => act(id, `hover ${page(id).label(ref)}`, (p) => p.hover(ref)),
		fill: ({ id, ref, value = "" }) => act(id, `fill ${page(id).label(ref)} = "${value}"`, (p) => p.fill(ref, expandVars(value, vars))),
		type: ({ id, text = "" }) => act(id, `type "${text}"`, (p) => p.type(expandVars(text, vars))),
		select: ({ id, ref, value }) => act(id, `select "${value}" in ${page(id).label(ref)}`, async (p) => `selected "${await p.select(ref, expandVars(value, vars))}"`),
		check: ({ id, ref, checked = true }) => act(id, `${checked ? "check" : "uncheck"} ${page(id).label(ref)}`, (p) => p.setChecked(ref, !!checked)),
		press: ({ id, key }) => act(id, `press ${key}`, (p) => p.press(key), { snapAfter: true }),
		goto: ({ id, url }) => act(id, `open ${url}`, (p) => p.goto(new URL(expandVars(url, vars), plan.url).href), { snapAfter: true }),
		back: ({ id }) => act(id, "go back", (p) => p.back(), { snapAfter: true }),
		reload: ({ id }) => act(id, "reload", (p) => p.reload(), { snapAfter: true }),
		wait: ({ id, text, gone, timeout = 10 }) =>
			act(id, `wait for "${text}" to ${gone ? "disappear" : "appear"}`, async (p) => {
				await p.waitText(expandVars(text, vars), { gone: !!gone, timeoutMs: Number(timeout) * 1000 });
				return gone ? `"${text}" is gone` : `"${text}" is visible`;
			}),
		eval: ({ id, js }) =>
			act(id, `eval ${js.length > 80 ? js.slice(0, 79) + "…" : js}`, async (p) => {
				const v = await p.evaluate(expandVars(js, vars));
				return typeof v === "string" ? v : JSON.stringify(v, null, 1);
			}),
		async look({ id }) {
			const file = join(runDir, `look-${id}-${++shotCounter}.jpg`);
			writeFileSync(file, await page(id).screenshot());
			return file;
		},
		async step({ id, n, status, reason }) {
			const s = scenario(id);
			n = Number(n);
			if (!s.steps.some((x) => x.n === n)) throw new Error(`Scenario ${id} has no step ${n} (it has ${s.steps.length}).`);
			if (!["pass", "fail"].includes(status)) throw new Error('status must be "pass" or "fail"');
			if (status === "fail" && !reason) throw new Error("A failed step needs --reason: what was expected, what happened instead.");
			if (s.status === "passed" || s.status === "failed") throw new Error(`Scenario ${id} is already ${s.status}.`);
			const ev = await capture(id, n);
			emit({ type: "step.result", id, n, status, reason: reason || null, ...ev });
			const after = scenario(id);
			if (after.status === "passed" || after.status === "failed") await closePage(id);
			const next = after.steps.find((x) => x.status === "running");
			return `${id} step ${n}: ${status}. Scenario is ${after.status}.${next ? ` Next: step ${next.n} - ${next.action}${next.expect ? ` (expect: ${next.expect})` : ""}` : ""}`;
		},
		async fail({ id, reason }) {
			if (!reason) throw new Error("fail needs --reason");
			const s = scenario(id);
			if (s.status === "passed" || s.status === "failed") throw new Error(`Scenario ${id} is already ${s.status}.`);
			const ev = await capture(id, currentStep(id));
			emit({ type: "scenario.fail", id, reason, ...ev });
			await closePage(id);
			return `${id}: failed.`;
		},
		usage({ id, usage }) {
			scenario(id);
			if (!usage || !Number.isFinite(usage.total)) throw new Error("usage needs a token count");
			emit({ type: "scenario.usage", id, usage });
			return `${id}: ${fmtTokens(usage.total)} tokens recorded.`;
		},
		note({ id, text, level }) {
			scenario(id);
			emit({ type: "note", id, text, level: level === "warn" ? "warn" : "info" });
			return "ok";
		},
		state: () => state,
		status: () => summary(state),
		report: () => buildReport(runDir, state),
		async stop() {
			if (!state.run?.stopped) emit({ type: "run.stop" });
			const file = buildReport(runDir, state);
			setTimeout(() => shutdown(0), 100);
			return file;
		},
	};

	async function closePage(id) {
		const p = pages.get(id);
		if (!p) return;
		pages.delete(id);
		await p.close().catch(() => {});
	}

	async function shutdown(code) {
		for (const res of clients) res.end();
		for (const p of pages.values()) await p.close().catch(() => {});
		if (browser) await browser.close().catch(() => {});
		server.close();
		process.exit(code);
	}

	const server = createServer(async (req, res) => {
		lastActivity = Date.now();
		const url = new URL(req.url, "http://localhost");
		const path = url.pathname;
		try {
			if (req.method === "POST" && path === "/api/cmd") {
				if (req.headers["x-uat-token"] !== token) {
					res.writeHead(403).end("forbidden");
					return;
				}
				let body = "";
				for await (const chunk of req) body += chunk;
				const { cmd, args = {} } = JSON.parse(body || "{}");
				const fn = commands[cmd];
				if (!fn) throw Object.assign(new Error(`Unknown command ${cmd}`), { status: 400 });
				try {
					const out = await fn(args);
					res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, out: mask(out) }));
				} catch (err) {
					res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, error: mask(err.message) }));
				}
				return;
			}
			if (req.method !== "GET") {
				res.writeHead(405).end();
				return;
			}
			if (path === "/" || path === "/index.html") {
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(readFileSync(DASHBOARD_HTML));
				return;
			}
			if (path === "/api/state") {
				res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(state));
				return;
			}
			if (path === "/events") {
				res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
				res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
				clients.add(res);
				req.on("close", () => clients.delete(res));
				return;
			}
			let m = path.match(/^\/live\/([A-Za-z0-9_.-]+)\.jpg$/);
			if (m) {
				const buf = frames.get(m[1]);
				if (!buf) res.writeHead(404).end();
				else res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" }).end(buf);
				return;
			}
			m = path.match(/^\/shots\/([A-Za-z0-9_.-]+\.(?:jpg|png))$/);
			if (m && existsSync(join(shotsDir, m[1]))) {
				res.writeHead(200, { "Content-Type": m[1].endsWith(".png") ? "image/png" : "image/jpeg", "Cache-Control": "max-age=3600" }).end(readFileSync(join(shotsDir, m[1])));
				return;
			}
			if (path === "/report.html" && existsSync(join(runDir, "report.html"))) {
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(readFileSync(join(runDir, "report.html")));
				return;
			}
			res.writeHead(404).end("not found");
		} catch (err) {
			if (!res.headersSent) res.writeHead(err.status || 500, { "Content-Type": "text/plain" });
			res.end(String(err.message));
		}
	});

	const port = await new Promise((resolveP, rejectP) => {
		let p = wantedPort;
		const tryListen = () => {
			server.once("error", (err) => {
				if (err.code === "EADDRINUSE" && p < wantedPort + 30) {
					p++;
					tryListen();
				} else rejectP(err);
			});
			server.listen(p, "127.0.0.1", () => resolveP(p));
		};
		tryListen();
	});

	if (!events.length) emit({ type: "run.start", plan });
	const info = { pid: process.pid, port, token, url: `http://127.0.0.1:${port}/` };
	writeFileSync(join(runDir, "daemon.json"), JSON.stringify(info, null, 2));

	setInterval(() => {
		const idle = Date.now() - lastActivity;
		if (idle > IDLE_EXIT_MS && clients.size === 0) shutdown(0);
	}, 60 * 1000).unref();
	for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => shutdown(0));
	return info;
}
