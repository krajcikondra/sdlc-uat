// Validation of a test plan: the scenarios Claude extracted from the user's input.
//
// {
//   "title": "Checkout",                       optional
//   "url": "https://shop.test",                required, http(s) or file
//   "scenarios": [
//     { "id": "S1", "name": "Login works",     id optional (S1, S2… by default)
//       "steps": [ { "action": "Open the login page", "expect": "Login form is shown" }, "Click Sign in" ] }
//   ]
// }

const clip = (v, n) => String(v ?? "").trim().slice(0, n);

export function normalizePlan(input) {
	if (!input || typeof input !== "object") throw new Error("plan: expected a JSON object");
	const url = clip(input.url, 2000);
	if (!url) throw new Error('plan: "url" is required');
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`plan: "url" is not a valid URL: ${url}`);
	}
	if (!["http:", "https:", "file:"].includes(parsed.protocol)) throw new Error(`plan: "url" must be http(s) or file, got ${parsed.protocol}`);
	if (!Array.isArray(input.scenarios) || !input.scenarios.length) throw new Error('plan: "scenarios" must be a non-empty array');
	if (input.scenarios.length > 200) throw new Error("plan: at most 200 scenarios in one run");

	const ids = new Set();
	const scenarios = input.scenarios.map((s, i) => {
		if (!s || typeof s !== "object") throw new Error(`plan: scenario ${i + 1} is not an object`);
		const id = clip(s.id || `S${i + 1}`, 24).replace(/[^A-Za-z0-9_.-]/g, "-");
		if (ids.has(id)) throw new Error(`plan: duplicate scenario id "${id}"`);
		ids.add(id);
		const name = clip(s.name || s.title, 200);
		if (!name) throw new Error(`plan: scenario ${id} has no "name"`);
		if (!Array.isArray(s.steps) || !s.steps.length) throw new Error(`plan: scenario ${id} has no "steps"`);
		if (s.steps.length > 100) throw new Error(`plan: scenario ${id} has more than 100 steps`);
		const steps = s.steps.map((st, j) => {
			const step = typeof st === "string" ? { action: st } : st || {};
			const action = clip(step.action || step.step || step.text, 1000);
			if (!action) throw new Error(`plan: step ${j + 1} of scenario ${id} has no "action"`);
			const expect = clip(step.expect || step.expected, 1000);
			return { n: j + 1, action, ...(expect ? { expect } : {}) };
		});
		const startUrl = s.url ? clip(s.url, 2000) : undefined;
		return { id, name, ...(s.description ? { description: clip(s.description, 2000) } : {}), ...(startUrl ? { url: startUrl } : {}), steps };
	});
	return { title: clip(input.title, 200) || parsed.host || "UAT run", url, scenarios };
}
