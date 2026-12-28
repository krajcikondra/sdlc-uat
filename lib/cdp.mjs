// Minimal Chrome DevTools Protocol client: launches a headless Chrome and talks to it over one
// browser-level WebSocket with flattened target sessions. No dependencies.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CANDIDATES = {
	linux: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"],
	darwin: [
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
	],
	win32: [
		`${process.env["PROGRAMFILES"]}\\Google\\Chrome\\Application\\chrome.exe`,
		`${process.env["PROGRAMFILES(X86)"]}\\Google\\Chrome\\Application\\chrome.exe`,
		`${process.env["LOCALAPPDATA"]}\\Google\\Chrome\\Application\\chrome.exe`,
		`${process.env["PROGRAMFILES(X86)"]}\\Microsoft\\Edge\\Application\\msedge.exe`,
	],
};

/** Path to a Chrome-family browser: $CHROME_PATH first, then the usual install locations. */
export function findChrome() {
	if (process.env.CHROME_PATH) {
		if (existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
		throw new Error(`CHROME_PATH points to a missing file: ${process.env.CHROME_PATH}`);
	}
	for (const c of CANDIDATES[process.platform] || CANDIDATES.linux) {
		if (c.includes("/") || c.includes("\\")) {
			if (existsSync(c)) return c;
		} else {
			const r = spawnSync("which", [c], { encoding: "utf8" });
			if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
		}
	}
	throw new Error("No Chrome or Chromium found. Install Google Chrome or set CHROME_PATH to the browser binary.");
}

export class CDP {
	constructor(ws) {
		this.ws = ws;
		this.id = 0;
		this.pending = new Map();
		this.listeners = new Map();
		this.closed = false;
		ws.addEventListener("message", (ev) => this.#onMessage(ev.data));
		ws.addEventListener("close", () => {
			this.closed = true;
			for (const { reject } of this.pending.values()) reject(new Error("browser connection closed"));
			this.pending.clear();
		});
	}

	static connect(url) {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(url);
			ws.addEventListener("open", () => resolve(new CDP(ws)), { once: true });
			ws.addEventListener("error", () => reject(new Error(`cannot connect to ${url}`)), { once: true });
		});
	}

	#onMessage(data) {
		const msg = JSON.parse(typeof data === "string" ? data : data.toString());
		if (msg.id !== undefined) {
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			clearTimeout(p.timer);
			if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
			else p.resolve(msg.result);
			return;
		}
		for (const fn of this.listeners.get(msg.method) || []) {
			try {
				fn(msg.params || {}, msg.sessionId);
			} catch (e) {
				console.error(`listener ${msg.method} failed:`, e);
			}
		}
	}

	send(method, params = {}, sessionId, timeoutMs = 30000) {
		if (this.closed) return Promise.reject(new Error("browser connection closed"));
		const id = ++this.id;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method}: timed out after ${timeoutMs} ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer, method });
			this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		});
	}

	on(method, fn) {
		if (!this.listeners.has(method)) this.listeners.set(method, new Set());
		this.listeners.get(method).add(fn);
		return () => this.listeners.get(method).delete(fn);
	}

	close() {
		try {
			this.ws.close();
		} catch {}
	}
}

/** A headless Chrome process plus its CDP connection. */
export class Browser {
	static async launch({ width = 1280, height = 800 } = {}) {
		const bin = findChrome();
		const profile = mkdtempSync(join(tmpdir(), "uat-chrome-"));
		const args = [
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			`--window-size=${width},${height}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-timer-throttling",
			"--disable-backgrounding-occluded-windows",
			"--disable-renderer-backgrounding",
			"--disable-features=Translate,MediaRouter",
			"--hide-scrollbars",
			"--mute-audio",
			"about:blank",
		];
		const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
		const wsUrl = await new Promise((resolve, reject) => {
			let buf = "";
			const timer = setTimeout(() => reject(new Error(`Chrome did not start within 20 s (${bin})`)), 20000);
			child.stderr.on("data", (d) => {
				buf += d.toString();
				const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
				if (m) {
					clearTimeout(timer);
					resolve(m[1]);
				}
			});
			child.on("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`Chrome exited with code ${code} before it was ready: ${buf.slice(-500)}`));
			});
		});
		child.stderr.removeAllListeners("data");
		child.stderr.resume();
		const cdp = await CDP.connect(wsUrl);
		return new Browser(child, cdp, profile, { width, height });
	}

	constructor(child, cdp, profile, viewport) {
		this.child = child;
		this.cdp = cdp;
		this.profile = profile;
		this.viewport = viewport;
	}

	/** A new tab in its own isolated browser context (own cookies and storage). */
	async newPage() {
		const { browserContextId } = await this.cdp.send("Target.createBrowserContext", { disposeOnDetach: true });
		const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
		const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
		return { browserContextId, targetId, sessionId };
	}

	async closePage({ browserContextId, targetId }) {
		await this.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
		await this.cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
	}

	async close() {
		await this.cdp.send("Browser.close").catch(() => {});
		this.cdp.close();
		await new Promise((r) => {
			if (this.child.exitCode !== null) return r();
			const t = setTimeout(() => {
				try {
					this.child.kill("SIGKILL");
				} catch {}
				r();
			}, 3000);
			this.child.once("exit", () => {
				clearTimeout(t);
				r();
			});
		});
		try {
			rmSync(this.profile, { recursive: true, force: true });
		} catch {}
	}
}
