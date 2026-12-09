// One Build episode spans the first observed blocker through the next successful
// early gate or completed Build. A new invocation or head does not reset it.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

export function transition(open, event) {
	if (event.kind === "mismatch") return { open, action: "mismatch" };
	if (event.kind === "blocked" || event.kind === "handoff") {
		const episode = open ?? { id: event.id, start: event.time, cause: event.cause, run: event.run };
		if (event.kind === "handoff" && episode.impediment !== event.impediment) {
			return { open: { ...episode, impediment: event.impediment }, action: "handoff" };
		}
		return { open: episode, action: open ? null : "opened" };
	}
	if (event.kind === "passed" && open) {
		const outcome = open.impediment ? "after_handoff" : open.run === event.run ? "autonomous" : "resumed_unknown";
		return { open: null, closed: open, action: "recovered", outcome };
	}
	return { open, action: null };
}

export function observe(dir, pr, observation) {
	const folder = join(dir, "friction");
	mkdirSync(folder, { recursive: true });
	const key = createHash("sha256").update(pr).digest("hex");
	const file = join(folder, key + ".jsonl");
	const event = { ...observation, id: randomUUID(), time: Date.now() };
	// O_APPEND establishes the order between concurrent workers. Replay only up
	// to our own row so two observers cannot both announce the same transition.
	appendFileSync(file, JSON.stringify(event) + "\n");
	let open = null;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		const result = transition(open, row);
		if (row.id === event.id) return { ...result, event };
		open = result.open;
	}
	throw new Error("friction observation missing after append");
}
