// Run state as a pure reduction of the event log (events.jsonl). The daemon appends events,
// the dashboard and the CLI read the reduced state.
//
// Events: run.start {plan, at} · scenario.start {id, at} · action {id, step, text, ok, error?, at}
//         step.result {id, n, status: pass|fail, reason?, shot?, url?, errors?, at}
//         scenario.fail {id, reason, at} · note {id, text, level?, at} · run.stop {at}

export const SCENARIO_STATUSES = ["waiting", "running", "passed", "failed"];
export const STEP_STATUSES = ["pending", "running", "passed", "failed", "skipped"];

export function reduce(events) {
	const state = { run: null, scenarios: [], totals: null };
	const byId = new Map();

	for (const e of events) {
		if (e.type === "run.start") {
			state.run = { title: e.plan.title, url: e.plan.url, startedAt: e.at, endedAt: null, stopped: false };
			state.scenarios = e.plan.scenarios.map((s) => ({
				id: s.id,
				name: s.name,
				description: s.description || null,
				status: "waiting",
				startedAt: null,
				endedAt: null,
				reason: null,
				notes: [],
				steps: s.steps.map((st) => ({ n: st.n, action: st.action, expect: st.expect || null, status: "pending", reason: null, shot: null, url: null, errors: [], actions: [], at: null })),
			}));
			byId.clear();
			for (const s of state.scenarios) byId.set(s.id, s);
			continue;
		}
		const s = byId.get(e.id);
		if (e.type === "run.stop") {
			if (state.run) {
				state.run.stopped = true;
				state.run.endedAt ??= e.at;
			}
			continue;
		}
		if (!s) continue;
		switch (e.type) {
			case "scenario.start": {
				if (s.status === "passed" || s.status === "failed") break;
				s.status = "running";
				s.startedAt ??= e.at;
				const first = s.steps.find((st) => st.status === "pending");
				if (first) first.status = "running";
				break;
			}
			case "action": {
				const st = s.steps.find((x) => x.n === e.step) || s.steps.find((x) => x.status === "running");
				if (st && st.actions.length < 100) st.actions.push({ text: e.text, ok: e.ok !== false, error: e.error || null, at: e.at });
				break;
			}
			case "step.result": {
				const st = s.steps.find((x) => x.n === e.n);
				if (!st || s.status === "failed" || s.status === "passed") break;
				if (s.status === "waiting") {
					s.status = "running";
					s.startedAt ??= e.at;
				}
				st.status = e.status === "pass" ? "passed" : "failed";
				st.reason = e.reason || null;
				st.shot = e.shot || null;
				st.url = e.url || null;
				st.errors = e.errors || [];
				st.at = e.at;
				if (st.status === "failed") {
					for (const x of s.steps) if (x.status === "pending" || x.status === "running") x.status = "skipped";
					s.status = "failed";
					s.reason = e.reason || `Step ${e.n} failed`;
					s.endedAt = e.at;
				} else {
					for (const x of s.steps) if (x.status === "running") x.status = "pending";
					const next = s.steps.find((x) => x.status === "pending");
					if (next) next.status = "running";
					else {
						s.status = "passed";
						s.endedAt = e.at;
					}
				}
				break;
			}
			case "scenario.fail": {
				if (s.status === "passed" || s.status === "failed") break;
				const running = s.steps.find((x) => x.status === "running");
				if (running) {
					running.status = "failed";
					running.reason = e.reason;
					running.shot = e.shot || null;
					running.url = e.url || null;
					running.errors = e.errors || [];
					running.at = e.at;
				}
				for (const x of s.steps) if (x.status === "pending" || x.status === "running") x.status = "skipped";
				s.status = "failed";
				s.reason = e.reason;
				s.startedAt ??= e.at;
				s.endedAt = e.at;
				break;
			}
			case "note":
				if (s.notes.length < 50) s.notes.push({ text: e.text, level: e.level || "info", at: e.at });
				break;
		}
	}

	const steps = state.scenarios.flatMap((s) => s.steps);
	const finishedSteps = steps.filter((x) => ["passed", "failed", "skipped"].includes(x.status)).length;
	const passed = state.scenarios.filter((s) => s.status === "passed").length;
	const failed = state.scenarios.filter((s) => s.status === "failed").length;
	const total = state.scenarios.length;
	const done = passed + failed;
	if (state.run && total && done === total) {
		state.run.endedAt = Math.max(...state.scenarios.map((s) => s.endedAt || 0));
	}
	state.totals = {
		scenarios: total,
		done,
		passed,
		failed,
		running: state.scenarios.filter((s) => s.status === "running").length,
		waiting: state.scenarios.filter((s) => s.status === "waiting").length,
		steps: steps.length,
		finishedSteps,
		progress: steps.length ? Math.round((finishedSteps / steps.length) * 100) : 0,
		finished: !!state.run && (done === total || state.run.stopped),
	};
	return state;
}

/** Short plain-text summary for the CLI. */
export function summary(state) {
	const t = state.totals;
	const lines = [`${state.run?.title || "UAT"}: ${t.progress}% · ${t.done}/${t.scenarios} done · ${t.passed} passed · ${t.failed} failed · ${t.running} running · ${t.waiting} waiting`];
	for (const s of state.scenarios) {
		const mark = { waiting: "…", running: "▶", passed: "✓", failed: "✗" }[s.status];
		const doneSteps = s.steps.filter((x) => x.status === "passed").length;
		lines.push(`${mark} ${s.id} ${s.name} [${s.status}, ${doneSteps}/${s.steps.length} steps]${s.status === "failed" ? ` - ${s.reason}` : ""}`);
	}
	return lines.join("\n");
}
