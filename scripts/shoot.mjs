// Screenshot a page with the bundled headless Chrome: node scripts/shoot.mjs <url> <out.png> [width] [height] [--click selector]...
// Used to make the README screenshots of the dashboard.
import { writeFileSync } from "node:fs";
import { Browser } from "../lib/cdp.mjs";

const [url, out, w = "1280", h = "900", ...rest] = process.argv.slice(2);
if (!url || !out) {
	console.error("usage: node scripts/shoot.mjs <url> <out.png> [width] [height] [--click <css>]... [--full]");
	process.exit(1);
}
const clicks = [];
for (let i = 0; i < rest.length; i++) if (rest[i] === "--click") clicks.push(rest[++i]);
const full = rest.includes("--full");
const browser = await Browser.launch({ width: Number(w), height: Number(h) });
try {
	const { sessionId } = await browser.newPage();
	const send = (m, p = {}) => browser.cdp.send(m, p, sessionId);
	await send("Page.enable");
	await send("Emulation.setDeviceMetricsOverride", { width: Number(w), height: Number(h), deviceScaleFactor: 2, mobile: false });
	await send("Page.navigate", { url });
	await new Promise((r) => setTimeout(r, 1500));
	for (const sel of clicks) {
		await send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(sel)})?.click()` });
		await new Promise((r) => setTimeout(r, 800));
	}
	let clip;
	if (full) {
		const { cssContentSize } = await send("Page.getLayoutMetrics");
		clip = { x: 0, y: 0, width: Number(w), height: Math.ceil(cssContentSize.height), scale: 1 };
	}
	const { data } = await send("Page.captureScreenshot", { format: "png", ...(clip ? { clip, captureBeyondViewport: true } : {}) });
	writeFileSync(out, Buffer.from(data, "base64"));
	console.log(out);
} finally {
	await browser.close();
}
