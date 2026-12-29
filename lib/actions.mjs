// One scenario's tab: accessibility snapshot with stable element refs, user-like actions
// (real mouse and keyboard input over CDP), waiting for the page to settle, console errors,
// JS dialogs and a live screencast.

const INTERACTIVE = new Set([
	"button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option",
	"menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch", "spinbutton", "slider",
	"treeitem", "gridcell", "columnheader", "rowheader", "textarea", "img",
]);
const SKIP_ROLES = new Set(["InlineTextBox", "LineBreak", "LabelText"]);
const LEAF_ROLES = new Set(["textbox", "searchbox", "spinbutton", "button", "img"]);
const FLATTEN_ROLES = new Set(["generic", "none", "presentation", "group", "Section", "div", "paragraph", "LayoutTable", "LayoutTableRow", "LayoutTableCell"]);
const MAX_SNAPSHOT_LINES = 350;

const KEYS = {
	Enter: { code: "Enter", keyCode: 13, text: "\r" },
	Tab: { code: "Tab", keyCode: 9 },
	Escape: { code: "Escape", keyCode: 27 },
	Backspace: { code: "Backspace", keyCode: 8 },
	Delete: { code: "Delete", keyCode: 46 },
	Space: { code: "Space", keyCode: 32, text: " ", key: " " },
	ArrowUp: { code: "ArrowUp", keyCode: 38 },
	ArrowDown: { code: "ArrowDown", keyCode: 40 },
	ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
	ArrowRight: { code: "ArrowRight", keyCode: 39 },
	Home: { code: "Home", keyCode: 36 },
	End: { code: "End", keyCode: 35 },
	PageDown: { code: "PageDown", keyCode: 34 },
	PageUp: { code: "PageUp", keyCode: 33 },
};

// Remembers when the DOM last changed, so settle() can wait for the UI to stop moving.
const MUTATION_TRACKER = `(() => {
	window.__uatLastMutation = Date.now();
	const start = () => new MutationObserver(() => { window.__uatLastMutation = Date.now(); })
		.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
	if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** True when url is on the tested site: the same origin, or the same scheme and port with only a leading "www." added or removed. */
export function sameSite(url, baseOrigin) {
	const u = new URL(url), b = new URL(baseOrigin);
	if (u.origin === b.origin) return true;
	const host = (h) => h.replace(/^www\./, "");
	return u.protocol === b.protocol && u.port === b.port && host(u.hostname) === host(b.hostname);
}

export class Page {
	/**
	 * @param browser  Browser from cdp.mjs
	 * @param ids      { browserContextId, targetId, sessionId }
	 * @param hooks    { onFrame(jpegBuffer), onWarn(text), baseOrigin }
	 */
	constructor(browser, ids, hooks = {}) {
		this.browser = browser;
		this.cdp = browser.cdp;
		this.ids = ids;
		this.session = ids.sessionId;
		this.hooks = hooks;
		this.refs = new Map(); // ref -> backendNodeId
		this.refByNode = new Map(); // backendNodeId -> ref
		this.refLabels = new Map(); // ref -> 'button "Sign in"' (for the action log)
		this.nextRef = 1;
		this.errors = []; // console errors since the last step result
		this.inflight = new Map(); // requestId -> url
		this.lastNetworkActivity = Date.now();
		this.loading = false;
		this.unsubs = [];
	}

	send(method, params = {}, timeoutMs) {
		return this.cdp.send(method, params, this.session, timeoutMs);
	}

	#on(method, fn) {
		this.unsubs.push(
			this.cdp.on(method, (p, sid) => {
				if (sid === this.session) fn(p);
			}),
		);
	}

	async init() {
		const { width, height } = this.browser.viewport;
		this.#on("Runtime.consoleAPICalled", (p) => {
			if (p.type !== "error" && p.type !== "assert") return;
			const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ");
			this.#error(`console.error: ${text}`);
		});
		this.#on("Runtime.exceptionThrown", (p) => {
			const d = p.exceptionDetails || {};
			this.#error(`Uncaught ${d.exception?.description?.split("\n")[0] || d.text || "exception"}`);
		});
		this.#on("Log.entryAdded", (p) => {
			if (p.entry?.level === "error") this.#error(`${p.entry.source}: ${p.entry.text}${p.entry.url ? ` (${p.entry.url})` : ""}`);
		});
		this.#on("Network.requestWillBeSent", (p) => {
			if (p.type === "WebSocket" || p.type === "EventSource") return;
			this.inflight.set(p.requestId, p.request.url);
			this.lastNetworkActivity = Date.now();
		});
		const done = (p) => {
			if (this.inflight.delete(p.requestId)) this.lastNetworkActivity = Date.now();
		};
		this.#on("Network.loadingFinished", done);
		this.#on("Network.loadingFailed", done);
		this.#on("Network.responseReceived", (p) => {
			const s = p.response?.status;
			if (s >= 500 && (p.type === "XHR" || p.type === "Fetch" || p.type === "Document")) this.#error(`HTTP ${s} ${p.response.url}`);
		});
		this.#on("Page.frameStartedLoading", () => (this.loading = true));
		this.#on("Page.frameStoppedLoading", () => (this.loading = false));
		this.#on("Page.loadEventFired", () => (this.loading = false));
		this.#on("Page.frameNavigated", (p) => {
			if (p.frame.parentId) return;
			this.refs.clear();
			this.refByNode.clear();
			this.refLabels.clear();
			const base = this.hooks.baseOrigin;
			try {
				const origin = new URL(p.frame.url).origin;
				if (base && origin !== "null" && !p.frame.url.startsWith("about:") && !sameSite(p.frame.url, base)) this.hooks.onWarn?.(`Navigated outside the tested site: ${p.frame.url}`);
			} catch {}
		});
		this.#on("Page.javascriptDialogOpening", (p) => {
			this.hooks.onWarn?.(`JS ${p.type} dialog "${clip(p.message, 200)}" was accepted automatically`);
			this.send("Page.handleJavaScriptDialog", { accept: true, promptText: p.defaultPrompt || "" }).catch(() => {});
		});
		this.#on("Page.screencastFrame", (p) => {
			this.send("Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => {});
			this.hooks.onFrame?.(Buffer.from(p.data, "base64"));
		});
		await Promise.all([
			this.send("Page.enable"),
			this.send("Runtime.enable"),
			this.send("Log.enable"),
			this.send("Network.enable"),
			this.send("DOM.enable"),
			this.send("Accessibility.enable"),
		]);
		await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
		await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
		await this.send("Page.addScriptToEvaluateOnNewDocument", { source: MUTATION_TRACKER });
		await this.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
	}

	#error(text) {
		if (this.errors.length < 50) this.errors.push(clip(text, 400));
	}

	takeErrors() {
		const e = this.errors;
		this.errors = [];
		return e;
	}

	async close() {
		for (const u of this.unsubs) u();
		await this.send("Page.stopScreencast").catch(() => {});
		await this.browser.closePage(this.ids);
	}

	// ---- waiting -------------------------------------------------------------------------

	/** Wait until the document is loaded and the network has been quiet for 400 ms (max timeoutMs). */
	async settle(timeoutMs = 8000) {
		const start = Date.now();
		await sleep(500);
		while (Date.now() - start < timeoutMs) {
			let info = { ready: "loading", sinceMutation: 0 };
			try {
				info = await this.evaluate("({ ready: document.readyState, sinceMutation: Date.now() - (window.__uatLastMutation || 0) })", 2000);
			} catch {}
			const quiet = this.inflight.size === 0 && Date.now() - this.lastNetworkActivity > 400;
			if (info.ready === "complete" && !this.loading && quiet && info.sinceMutation > 300) return;
			await sleep(100);
		}
	}

	async evaluate(expression, timeoutMs = 15000) {
		const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
		if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] || r.exceptionDetails.text);
		return r.result.value;
	}

	// ---- snapshot ------------------------------------------------------------------------

	/** Text outline of the page from the accessibility tree; interactive elements get refs (e1, e2…). */
	async snapshot({ full = false } = {}) {
		const { nodes } = await this.send("Accessibility.getFullAXTree", {});
		const byId = new Map(nodes.map((n) => [n.nodeId, n]));
		const root = nodes.find((n) => !n.parentId) || nodes[0];
		const lines = [];
		const limit = full ? 5000 : MAX_SNAPSHOT_LINES;
		let truncated = false;

		const prop = (n, name) => n.properties?.find((p) => p.name === name)?.value?.value;

		const visit = (n, depth, parentName) => {
			if (!n || lines.length >= limit) {
				if (n) truncated = true;
				return;
			}
			const role = n.role?.value || "";
			const name = (n.name?.value || "").replace(/\s+/g, " ").trim();
			const kids = (n.childIds || []).map((id) => byId.get(id)).filter(Boolean);
			if (SKIP_ROLES.has(role)) return;
			if (n.ignored || role === "RootWebArea" || role === "WebArea" || (FLATTEN_ROLES.has(role) && !name)) {
				for (const k of kids) visit(k, role === "RootWebArea" ? depth : depth, parentName);
				return;
			}
			if (role === "StaticText") {
				if (!name || (parentName && parentName.includes(name))) return;
				lines.push(`${"  ".repeat(depth)}- text "${clip(name, 160)}"`);
				return;
			}
			let line = `${"  ".repeat(depth)}- ${role}`;
			if (name) line += ` "${clip(name, 120)}"`;
			const focusable = prop(n, "focusable");
			if (n.backendDOMNodeId && (INTERACTIVE.has(role) || focusable) && role !== "img") {
				let ref = this.refByNode.get(n.backendDOMNodeId);
				if (!ref) {
					ref = `e${this.nextRef++}`;
					this.refByNode.set(n.backendDOMNodeId, ref);
					this.refs.set(ref, n.backendDOMNodeId);
				}
				line += ` [ref=${ref}]`;
				this.refLabels.set(ref, `${role}${name ? ` "${clip(name, 60)}"` : ""}`);
			}
			const value = n.value?.value;
			if (value !== undefined && value !== "" && role !== "link") line += ` value="${clip(String(value), 80)}"`;
			for (const p of ["checked", "selected", "expanded", "disabled", "required", "invalid", "level"]) {
				const v = prop(n, p);
				if (v === undefined || v === false || v === "false") continue;
				if (p === "level" && role !== "heading") continue;
				line += v === true || v === "true" ? ` [${p}]` : ` [${p}=${v}]`;
			}
			lines.push(line);
			if (LEAF_ROLES.has(role) && (name || role !== "button")) return;
			for (const k of kids) visit(k, depth + 1, name || parentName);
		};
		visit(root, 0, "");
		const info = await this.evaluate("({url: location.href, title: document.title})").catch(() => ({ url: "?", title: "" }));
		let out = `URL: ${info.url}\nTitle: ${info.title}\n${lines.join("\n")}`;
		if (truncated) out += `\n… (truncated at ${limit} lines; use snap --full or text to see more)`;
		return out;
	}

	// ---- element helpers ---------------------------------------------------------------

	label(ref) {
		return this.refLabels.get(ref) || ref;
	}

	#node(ref) {
		const id = this.refs.get(ref);
		if (!id) throw new Error(`Unknown ref "${ref}". Refs change after navigation: run snap again and use a ref from the new snapshot.`);
		return id;
	}

	async #objectId(ref) {
		const { object } = await this.send("DOM.resolveNode", { backendNodeId: this.#node(ref) });
		return object.objectId;
	}

	async #call(ref, fn, args = []) {
		const objectId = await this.#objectId(ref);
		const r = await this.send("Runtime.callFunctionOn", {
			objectId,
			functionDeclaration: fn,
			arguments: args.map((value) => ({ value })),
			returnByValue: true,
			awaitPromise: true,
		});
		if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] || r.exceptionDetails.text);
		return r.result.value;
	}

	async #center(ref) {
		const backendNodeId = this.#node(ref);
		await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => {});
		let quads;
		try {
			({ quads } = await this.send("DOM.getContentQuads", { backendNodeId }));
		} catch {
			throw new Error(`Element ${ref} is not rendered (hidden or detached). Run snap again.`);
		}
		if (!quads?.length) throw new Error(`Element ${ref} has no visible box (hidden or zero size).`);
		const q = quads[0];
		return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
	}

	async #mouse(type, x, y, extra = {}) {
		await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", ...extra });
	}

	// ---- actions -----------------------------------------------------------------------

	async goto(url) {
		const r = await this.send("Page.navigate", { url });
		if (r.errorText) throw new Error(`Navigation to ${url} failed: ${r.errorText}`);
		await this.settle(30000);
	}

	async back() {
		await this.evaluate("history.back()");
		await this.settle();
	}

	async reload() {
		await this.send("Page.reload", {});
		await this.settle(30000);
	}

	async click(ref, { double = false } = {}) {
		const disabled = await this.#call(ref, "function(){return !!this.disabled || this.getAttribute('aria-disabled')==='true'}").catch(() => false);
		if (disabled) throw new Error(`Element ${ref} is disabled.`);
		const { x, y } = await this.#center(ref);
		await this.#mouse("mouseMoved", x, y);
		await this.#mouse("mousePressed", x, y, { clickCount: 1 });
		await this.#mouse("mouseReleased", x, y, { clickCount: 1 });
		if (double) {
			await this.#mouse("mousePressed", x, y, { clickCount: 2 });
			await this.#mouse("mouseReleased", x, y, { clickCount: 2 });
		}
		await this.settle();
	}

	async hover(ref) {
		const { x, y } = await this.#center(ref);
		await this.#mouse("mouseMoved", x, y);
		await sleep(300);
	}

	async fill(ref, value) {
		await this.#center(ref);
		await this.#call(
			ref,
			`function(){
				this.focus();
				if (typeof this.select === 'function' && 'value' in this) this.select();
				else if (this.isContentEditable) { const r = document.createRange(); r.selectNodeContents(this); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
			}`,
		);
		if (value === "") await this.press("Backspace", { settle: false });
		else await this.send("Input.insertText", { text: value });
		await this.#call(ref, "function(){ this.dispatchEvent(new Event('change', {bubbles: true})); }").catch(() => {});
		await this.settle(3000);
	}

	async select(ref, value) {
		const chosen = await this.#call(
			ref,
			`function(v){
				if (this.tagName !== 'SELECT') throw new Error('select works on <select> only; for custom dropdowns click the option instead');
				const o = [...this.options].find(o => o.value === v) || [...this.options].find(o => o.label.trim().toLowerCase() === v.trim().toLowerCase());
				if (!o) throw new Error('No option "' + v + '". Options: ' + [...this.options].map(o => o.label.trim()).join(', '));
				this.value = o.value;
				this.dispatchEvent(new Event('input', {bubbles: true}));
				this.dispatchEvent(new Event('change', {bubbles: true}));
				return o.label.trim();
			}`,
			[value],
		);
		await this.settle(3000);
		return chosen;
	}

	async setChecked(ref, want) {
		const now = await this.#call(ref, "function(){ return 'checked' in this ? this.checked : this.getAttribute('aria-checked') === 'true' }");
		if (now !== want) await this.click(ref);
	}

	async press(key, { settle = true } = {}) {
		const k = KEYS[key] || (key.length === 1 ? { code: "", keyCode: key.toUpperCase().charCodeAt(0), text: key, key } : null);
		if (!k) throw new Error(`Unknown key "${key}". Known: ${Object.keys(KEYS).join(", ")} or a single character.`);
		const base = { key: k.key || key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
		await this.send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) });
		await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
		if (settle) await this.settle();
	}

	async type(text) {
		await this.send("Input.insertText", { text });
		await this.settle(3000);
	}

	/** Wait until the visible text contains (or, with gone, no longer contains) the given text. */
	async waitText(text, { gone = false, timeoutMs = 10000 } = {}) {
		const start = Date.now();
		const needle = text.toLowerCase();
		while (Date.now() - start < timeoutMs) {
			const body = (await this.evaluate("document.body ? document.body.innerText : ''").catch(() => "")) || "";
			const has = body.toLowerCase().includes(needle);
			if (has !== gone) return true;
			await sleep(200);
		}
		throw new Error(`Timed out after ${timeoutMs / 1000} s waiting for text "${text}" to ${gone ? "disappear" : "appear"}.`);
	}

	async text() {
		const t = (await this.evaluate("document.body ? document.body.innerText : ''")) || "";
		return t.length > 12000 ? t.slice(0, 12000) + "\n… (truncated)" : t;
	}

	async url() {
		return this.evaluate("location.href").catch(() => "");
	}

	async screenshot() {
		const { data } = await this.send("Page.captureScreenshot", { format: "jpeg", quality: 80 });
		return Buffer.from(data, "base64");
	}
}
