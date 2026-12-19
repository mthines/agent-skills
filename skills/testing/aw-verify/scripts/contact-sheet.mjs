#!/usr/bin/env node
// contact-sheet.mjs — tile screenshots into one image, so a reviewing agent looks once instead of once per still.
//
//   node contact-sheet.mjs --out sheet.png shot1.png shot2.png …   (up to 8 stills, 4 per row)
//   node contact-sheet.mjs --self-test
//
// Prints `SHEET: <out> (<n> stills)`, or `SHEET: unavailable (no ffmpeg)` and exits 0: the caller then views the first,
// the middle, and the last still. Exit 2 is a real error (no input, a failed encode).

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CELL = { w: 480, h: 300 };
const hasFfmpeg = () => spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;

export function sheet(out, files) {
	if (!files.length) throw new Error("no screenshots given");
	if (!hasFfmpeg()) return "SHEET: unavailable (no ffmpeg)";
	const cols = Math.min(4, files.length);
	const rows = Math.ceil(files.length / cols);
	const cells = files.map((_, i) => `[${i}:v]scale=${CELL.w}:${CELL.h}:force_original_aspect_ratio=decrease,pad=${CELL.w}:${CELL.h}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1[v${i}]`);
	const graph = `${cells.join(";")};${files.map((_, i) => `[v${i}]`).join("")}concat=n=${files.length}:v=1:a=0,tile=${cols}x${rows}[out]`;
	const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...files.flatMap((f) => ["-i", f]), "-filter_complex", graph, "-map", "[out]", "-frames:v", "1", out], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`ffmpeg failed: ${(r.stderr || "").trim().split("\n")[0]}`);
	return `SHEET: ${out} (${files.length} stills)`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const argv = process.argv.slice(2);
	try {
		if (argv.includes("--self-test")) {
			if (!hasFfmpeg()) { console.log("contact-sheet self-test: skipped (no ffmpeg)"); process.exit(0); }
			const dir = mkdtempSync(join(tmpdir(), "sheet-"));
			const png = (name, color, size) => { spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${color}:s=${size}`, "-frames:v", "1", join(dir, name)]); return join(dir, name); };
			const line = sheet(join(dir, "out.png"), [png("a.png", "red", "800x600"), png("b.png", "blue", "320x640"), png("c.png", "green", "100x100")]);
			const ok = /^SHEET: .*out\.png \(3 stills\)$/.test(line) && existsSync(join(dir, "out.png")) && statSync(join(dir, "out.png")).size > 0;
			console.log(ok ? "contact-sheet self-test: all passed" : `contact-sheet self-test: FAILED ${line}`);
			process.exit(ok ? 0 : 1);
		}
		const i = argv.indexOf("--out");
		if (i < 0 || !argv[i + 1]) throw new Error("--out <sheet.png> is required");
		console.log(sheet(argv[i + 1], argv.filter((a, j) => j !== i && j !== i + 1)));
	} catch (e) {
		console.error(`contact-sheet: ${e.message}`);
		process.exit(2);
	}
}
