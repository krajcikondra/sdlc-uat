// Token usage of one runner subagent, summed from its Claude Code transcript (JSONL).
// Every API call of the agent is an "assistant" line whose message.usage holds that call's tokens.
// One call can be written as several lines (one per content block) with the same message.id,
// so the last line of each id counts.
import { readFileSync } from "node:fs";

const FIELDS = { input: "input_tokens", cacheWrite: "cache_creation_input_tokens", cacheRead: "cache_read_input_tokens", output: "output_tokens" };

/** Sum of tokens over the transcript's API calls: { input, cacheWrite, cacheRead, output, total, calls, model }. */
export function transcriptUsage(file) {
	const last = new Map();
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.includes('"usage"')) continue;
		let o;
		try {
			o = JSON.parse(line);
		} catch {
			continue;
		}
		const m = o?.message;
		if (o?.type !== "assistant" || !m?.usage) continue;
		last.set(m.id || `line${last.size}`, m);
	}
	if (!last.size) throw new Error(`No token usage found in ${file}. Is it the runner's transcript?`);
	const sum = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0, calls: last.size, model: null };
	for (const m of last.values()) {
		for (const [k, f] of Object.entries(FIELDS)) sum[k] += Number(m.usage[f]) || 0;
		sum.model ??= m.model || null;
	}
	sum.total = sum.input + sum.cacheWrite + sum.cacheRead + sum.output;
	return sum;
}

/** 950 -> "950", 1234 -> "1.2k", 134371 -> "134k", 2500000 -> "2.5M". */
export function fmtTokens(n) {
	if (!n) return "0";
	if (n < 1000) return String(n);
	if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}
