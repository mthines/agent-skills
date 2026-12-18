// atelier-guard — Amp port.
//
// Same job as the Claude Code hooks (bin/guard.mjs): keep an /atelier session from moving past
// unresolved review threads or a merge gate that has not itself passed, and flag a session that
// drifts — opens a PR by hand and never records a stage with state.mjs. The decisions live in
// ./bin/core.mjs, shared with guard.mjs, so the two hosts never disagree about what counts as
// drift or what to deny.
//
// Event mapping (Claude hook → Amp event), see README.md § Amp port for the full table and the
// one Claude hook with no Amp equivalent (PreToolUse on the Skill tool):
//   UserPromptSubmit → agent.start   (inject the threads/gate rules, and THREADS:/CI: once a PR is named)
//   PreToolUse (Bash) → tool.call    (deny a merge with no passing gate call yet, or while threads are open; deny a Ready proceed while threads are open)
//   PostToolUse (new) → tool.result  (read a hand-rolled `gh pr create`'s PR URL, for drift; read a real merge-gate.mjs call's own MERGE_GATE: pass/refuse, to unlock or re-lock the merge guard)
//   Stop → agent.end                 (block once: threads reopened or the session drifted; and, up to three times per stage and head, while the PR's
//                                     sticky comment names an unrun stage with no hold, failed, refuse, or ask on the live head; past that the
//                                     stop passes and an abandoned hold is recorded on the PR)
//
// Amp never fires tool.call/tool.result for the `skill` tool (it runs on Amp's servers), so unlike
// the Claude plugin's PreToolUse-on-Skill handler, this plugin sees an atelier run start only through a
// message beginning with /atelier (any case) or a Bash call that writes the run's state with atelier.mjs.
// See README.md for this gap.
//
// Env: ATELIER_GUARD_DIR      marker directory (default: this plugin's cache directory)
//      ATELIER_GUARD_THREADS_FIXTURE=open|clear|error   stub the thread lookup (tests)
//      ATELIER_GUARD_STAGE_FIXTURE=<json>|error   stub the sticky-comment lookup (tests)
//      ATELIER_GUARD_ABANDON_LOG=<file>   append abandoned holds there instead of writing them to the PR (tests)

import { join } from 'node:path'

import type { AgentEndResult, AgentStartResult, PluginAPI, ToolCallResult } from '@ampcode/plugin'

import {
	bashDecision,
	buildContextLines,
	classify,
	driftDecision,
	extractOutputText,
	isAtelierPrompt,
	isAtelierScriptCall,
	isGhPrCreate,
	isRealGateCall,
	lookupCi,
	lookupThreads,
	noteBashCall,
	noteBashResult,
	noteApprovalResult,
	noteGateResult,
	noteNextResult,
	prFromPrompt,
	prTarget,
	readMarker,
	resealRequest,
	runFlags,
	stageStop,
	startSession,
	stopThreadsDecision,
	writeMarker,
} from './bin/core.mjs'

export const description =
	"Keeps an /atelier session from merging with no passing merge-gate.mjs call, merging or recording Ready while review threads are open, and flags a session that opens a PR and drifts without recording a stage."

export default function (amp: PluginAPI) {
	const markerDir = () => process.env.ATELIER_GUARD_DIR || join(amp.system.cacheDirectory, 'markers')

	amp.on('agent.start', async (event, ctx) => {
		if (!isAtelierPrompt(event.message)) return {}
		const id = event.thread.id
		const dir = markerDir()
		const marker = startSession(dir, id, prFromPrompt(event.message), { ...runFlags(event.message), resetStops: true })
		const [th, c] = marker.pr ? await Promise.all([lookupThreads(marker.pr), lookupCi(marker.pr)]) : [null, null]
		const lines = buildContextLines({ pr: marker.pr, th, ci: c })
		ctx.logger.log(`atelier-guard: session ${id} started${marker.pr ? ` for ${marker.pr}` : ''}`)
		const result: AgentStartResult = { message: { content: lines.join('\n'), display: false } }
		return result
	})

	amp.on('tool.call', async (event, ctx): Promise<ToolCallResult> => {
		const sh = amp.helpers.shellCommandFromToolCall(event)
		if (!sh) return { action: 'allow' }
		const id = event.thread.id
		const dir = markerDir()
		let marker = readMarker(dir, id)
		if (!marker && isAtelierScriptCall(sh.command)) marker = startSession(dir, id, prTarget(sh.command)) // atelier loaded through the skill tool, which Amp never reports
		if (!marker) return { action: 'allow' }
		marker = noteBashCall(marker, sh.command)
		writeMarker(dir, id, marker)
		const kind = classify(sh.command)
		if (!kind) return { action: 'allow' }
		if (kind === 'reseal') {
			const denied = bashDecision({ command: sh.command, threads: null, marker })!
			const request = resealRequest(sh.command)
			if (!request) return { action: 'reject-and-continue', message: denied.reason }
			try {
				const approved = await ctx.ui.confirm({
					title: 'Approve criterion reseal?',
					message: request.message,
					confirmButtonText: 'Approve reseal',
					requireHuman: true,
				})
				if (!approved) return { action: 'reject-and-continue', message: 'Reseal declined. Keep the run blocked; do not retry unless the person asks.' }
				if (resealRequest(sh.command)?.body !== request.body) return { action: 'reject-and-continue', message: 'The intent file changed while approval was pending. Show the revised criteria and request a new confirmation.' }
				return { action: 'allow' }
			} catch {
				return { action: 'reject-and-continue', message: 'Reseal confirmation unavailable. Keep the run blocked with Needs you: approve; the person can retry the confirmation later or run the command directly.' }
			}
		}
		const pr = prTarget(sh.command) ?? marker.pr
		const threads = await lookupThreads(pr)
		const denied = bashDecision({ command: sh.command, threads, marker })
		if (denied) return { action: 'reject-and-continue', message: denied.reason }
		writeMarker(dir, id, { ...marker, pr: pr ?? marker.pr, proceeded: true })
		return { action: 'allow' }
	})

	amp.on('tool.result', async (event) => {
		const sh = amp.helpers.shellCommandFromToolCall(event)
		if (!sh) return
		const id = event.thread.id
		const dir = markerDir()
		let marker = readMarker(dir, id)
		if (!marker) return
		if (isGhPrCreate(sh.command)) marker = noteBashResult(marker, sh.command, extractOutputText(event.output))
		if (isRealGateCall(sh.command)) marker = noteGateResult(marker, sh.command, extractOutputText(event.output))
		marker = noteNextResult(marker, sh.command, extractOutputText(event.output))
		marker = noteApprovalResult(marker, sh.command, extractOutputText(event.output))
		writeMarker(dir, id, marker)
	})

	amp.on('agent.end', async (event, ctx): Promise<AgentEndResult> => {
		const id = event.thread.id
		const dir = markerDir()
		const marker = readMarker(dir, id)
		if (!marker) return undefined

		const threads = marker.proceeded ? await lookupThreads(marker.pr) : null
		const reopened = stopThreadsDecision(marker, threads)
		if (reopened) {
			writeMarker(dir, id, { ...marker, stopBlocked: true })
			ctx.logger.log(`atelier-guard: blocking — threads reopened on ${marker.pr}`)
			return { action: 'continue', userMessage: reopened.reason }
		}

		const drifted = driftDecision(marker)
		if (drifted) {
			writeMarker(dir, id, { ...marker, driftBlocked: true })
			ctx.logger.log(`atelier-guard: blocking — drift on ${marker.pr}`)
			return { action: 'continue', userMessage: drifted.reason }
		}

		const judged = await stageStop(marker)
		writeMarker(dir, id, judged.marker)
		if (judged.abandoned) ctx.logger.log(`atelier-guard: ${judged.abandoned.stage} abandoned on ${marker.pr} at ${judged.abandoned.head.slice(0, 7)}`)
		if (judged.abandonFailed) ctx.logger.log(`atelier-guard: ${judged.abandonFailed.stage} abandoned on ${marker.pr} at ${judged.abandonFailed.head.slice(0, 7)}, but the abandoned hold could not be written`)
		if (judged.decision) {
			ctx.logger.log(`atelier-guard: blocking — ${judged.decision.stage} has not run on ${marker.pr}`)
			return { action: 'continue', userMessage: judged.decision.reason }
		}

		return undefined
	})
}
