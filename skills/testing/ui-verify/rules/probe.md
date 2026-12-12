---
title: Probe — how the Playwright driver explores a criterion
impact: HIGH
tags:
  - aw-tester
  - playwright
---

# Probe

Part of [`aw-tester`](../agents/aw-tester.agent.md): how the Playwright driver carries out [`criterion-run.md`](./criterion-run.md).
A batch script cannot see the page between actions, so the driver explores by re-launching one small probe that replays the actions resolved so far and reports the page.

## The probe loop

You cannot see the page between steps of a batch script, so explore by
re-launching a small probe: it replays the actions resolved so far, then reports
the page. Write the probe once per run:

```ts
// $AW_DIR/probe.spec.ts — reads $AW_PROBE_DIR/probe-in.json on every launch
import { test } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.env.AW_PROBE_DIR as string;
const cfg = JSON.parse(readFileSync(join(DIR, 'probe-in.json'), 'utf8'));
const rx = (v: any) => {
  const m = typeof v === 'string' ? v.match(/^\/(.*)\/([a-z]*)$/) : null;
  return m ? new RegExp(m[1], m[2]) : v;
};

test('probe', async ({ browser }) => {
  test.setTimeout(120_000); // a multi-step replay outlives the 30 s default
  const bypass = cfg.bypassHeader; // { name, env } — the value is read from the env, never written to disk
  const context = await browser.newContext({
    baseURL: cfg.baseURL,
    storageState: cfg.storageState || undefined,
    extraHTTPHeaders: bypass ? { [bypass.name]: process.env[bypass.env] ?? '' } : undefined,
    // cfg.video: a .webm path, set only on a launch that grades the criterion (recording on)
    recordVideo: cfg.video ? { dir: join(DIR, 'video-raw'), size: { width: 1280, height: 720 } } : undefined,
  });
  // cfg.overlay: screencast's overlay.js — cursor, click ring, and the step caption on camera
  if (cfg.video && cfg.overlay) await context.addInitScript({ path: cfg.overlay }).catch(() => {});
  const page = await context.newPage();
  const t0 = Date.now();
  const timings: any[] = []; // { label, start, end, result } per step, seconds from newPage — screencast's contract
  const mark = async (label: string) => {
    timings.push({ label, start: (Date.now() - t0) / 1000 });
    await page.evaluate((l) => (window as any).__rec?.step(l), label).catch(() => {});
  };
  const done = (result: string) => Object.assign(timings.at(-1) ?? {}, { end: (Date.now() - t0) / 1000, result });
  const requests: string[] = [];
  page.on('response', (r) =>
    requests.push(`${r.request().method()} ${new URL(r.url()).pathname} → ${r.status()}`));
  // Mutating requests, recorded when ISSUED, to the app's own origins only — never telemetry.
  const apiOrigins = new Set([new URL(cfg.baseURL).origin, ...(cfg.apiOrigins ?? [])]);
  const mutations: string[] = [];
  page.on('request', (q) => {
    const u = new URL(q.url());
    if (/^(POST|PUT|PATCH|DELETE)$/.test(q.method()) && apiOrigins.has(u.origin))
      mutations.push(`${q.method()} ${u.pathname}`);
  });
  const find = (l: any): any => {
    const root = l.within ? find(l.within) : page;
    if (l.role) return root.getByRole(l.role, { name: rx(l.name), exact: l.exact ?? true });
    if (l.label) return root.getByLabel(rx(l.label));
    if (l.placeholder) return root.getByPlaceholder(rx(l.placeholder));
    if (l.text) return root.getByText(rx(l.text));
    if (l.testid) return root.getByTestId(l.testid);
    throw new Error(`unsupported locator ${JSON.stringify(l)}`);
  };
  const steps: any[] = [];
  let fatal: string | null = null;
  try { await page.goto(cfg.start); } catch (e) { fatal = String(e).slice(0, 300); }
  for (const s of fatal ? [] : cfg.steps ?? []) {
    if (cfg.video) await mark(s.label ?? `${s.action} ${s.locator?.name ?? s.value ?? ''}`.trim());
    try {
      if (s.action === 'goto') { await page.goto(s.value); steps.push({ ok: true }); done('ok'); continue; }
      const t = find(s.locator);
      const n = await t.count();
      if (n !== 1) throw new Error(`locator matched ${n} elements — name the instance`);
      if (s.dry) { steps.push({ ok: true, dry: true }); done('ok'); continue; } // resolve only — never act
      const before = mutations.length;
      if (s.action === 'click') await t.click({ timeout: 5000 });
      else if (s.action === 'fill') await t.fill(s.value, { timeout: 5000 });
      else if (s.action === 'press') await t.press(s.value, { timeout: 5000 });
      else if (s.action === 'select') await t.selectOption(s.value, { timeout: 5000 });
      else if (s.action === 'check') await t.check({ timeout: 5000 });
      else if (s.action === 'hover') await t.hover({ timeout: 5000 });
      else throw new Error(`unsupported action ${s.action}`);
      await page.waitForLoadState('domcontentloaded');
      // An explicit settle, not networkidle: networkidle returns at once on a page that already idled.
      await page.waitForTimeout(cfg.settleMs ?? 1500);
      // the mutating requests this step issued — the evidence that settles "was it a mutation?"
      steps.push({ ok: true, fired: mutations.slice(before) });
      done('ok');
    } catch (e) { steps.push({ ok: false, error: String(e).slice(0, 300) }); done('fail'); break; }
  }
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  const checks: any[] = [];
  for (const c of cfg.checks ?? []) {
    try {
      const t = find(c);
      const n = await t.count();
      checks.push({ n, visible: n === 1 ? await t.isVisible() : null,
        text: n === 1 ? (await t.innerText()).slice(0, 200) : null });
    } catch (e) { checks.push({ error: String(e).slice(0, 200) }); }
  }
  const body = page.locator('body');
  const aria = typeof body.ariaSnapshot === 'function' ? await body.ariaSnapshot() : await body.innerText();
  // the style option keeps the overlay out of evidence screenshots
  if (cfg.shot) await page.screenshot({ path: cfg.shot, fullPage: true, style: '#__screencast{display:none!important}' }).catch(() => {});
  writeFileSync(join(DIR, 'probe-out.json'), JSON.stringify(
    { url: page.url(), fatal, steps, checks, aria: aria.slice(0, 20000), requests: requests.slice(-100) }, null, 2));
  const video = page.video();
  await context.close();
  if (cfg.video && video) {
    await video.saveAs(cfg.video).then(() => video.delete()).catch(() => {});
    writeFileSync(cfg.video.replace(/\.webm$/, '.timings.json'), JSON.stringify(timings));
  }
});
```

## Resolve Playwright

Resolve the binary once per worktree, first match wins, and reuse `$PLAYWRIGHT_BIN` for every launch:

```bash
AW_DIR=".agent/$(git branch --show-current)/.aw-tester"
mkdir -p "$AW_DIR"
if [ -x node_modules/.bin/playwright ]; then PLAYWRIGHT_BIN="$(pwd)/node_modules/.bin/playwright"   # 1. the project's own
elif [ -x "$AW_DIR/node_modules/.bin/playwright" ]; then PLAYWRIGHT_BIN="$AW_DIR/node_modules/.bin/playwright"   # 2. branch-local
else ( cd "$AW_DIR" && npm install --no-save --no-audit --no-fund --silent playwright@latest @playwright/test@latest ); PLAYWRIGHT_BIN="$AW_DIR/node_modules/.bin/playwright"   # 3. install once
fi
"$PLAYWRIGHT_BIN" install chromium   # idempotent
```

Never `npx --yes playwright@latest`: it re-resolves the tag on every launch.

Each launch: delete `probe-out.json`, write `$AW_DIR/probe-in.json`, run the
probe, read `probe-out.json`. Never read a file an earlier launch left: a
launch that writes no `probe-out.json` (it crashed or timed out) is a probe
error — keep the tail of its output for `diagnostics`, and it counts against
the probe budget. A `fatal` value means `start` itself did not load.

```bash
# probe-in.json: { baseURL, storageState, bypassHeader, apiOrigins, settleMs, start,
#                  steps: [{action, locator, value, dry, label}], checks: [locator, …], shot, video, overlay }
# video: a .webm path — set only on a grading launch under --record-video; absent otherwise.
#   The launch also writes <stem>.timings.json beside it for screencast's finish.mjs.
# overlay: "${SCREENCAST_DIR:-$HOME/.claude/skills/screencast}/scripts/overlay.js" when that file exists.
# label: the action in the criterion's words, shown as the video caption.
# apiOrigins: the app's own API origins besides the preview's (it is always included) —
#   the preview origin; never analytics or third-party hosts.
# settleMs: wait after each action before reading `fired` (default 1500; raise it for a debounced control).
# A locator is the single-braces form as JSON, optionally scoped:
#   {"role": "button", "name": "Rename", "within": {"role": "banner"}}
rm -f "$AW_DIR/probe-out.json"
AW_PROBE_DIR="$AW_DIR" "$PLAYWRIGHT_BIN" test --reporter=line --workers=1 "$AW_DIR/probe.spec.ts"
```

Walk each criterion with it ([`criterion-run.md` § 2](./criterion-run.md#2-explore)):

1. Probe with `steps: []` to see the `start` page.
2. For each action the statement implies, choose the locator from the `aria` snapshot (try `hints` first), append it to `steps`, and probe again.
   An action that comes back `ok: true` and changes the page as intended is done.
   `locator matched N elements` means name the instance: add a `name`, or scope it with `within`.
3. A route action that cannot be done gets at most 3 detours, each one probe, recorded as a deviation.
   The `target` action gets none: when its control is not in the snapshot, the criterion fails, unless `criterion-run.md` § 4 applies.
4. **Never replay a mutation.** Append a possibly mutating action with `"dry": true` (the probe checks its locator matches one element and does not act), then run one **commit launch** with `dry` removed, plus `checks` and `shot` when it is the last action.
   Read its `fired`, the mutating requests it issued to `apiOrigins` within `settleMs`:
   - **Empty, and it only opened a dialog, menu, or popover**: not the mutation. Mark it replayable and continue from `start`.
   - **Empty, and it did more**: treat it as the mutation anyway, and add `fired: [] — treated as a mutation` to `notes` (add the missing origin, or raise `settleMs`).
   - **Not empty**: the mutation happened, in that launch only. Set `start` to that launch's `url` and `steps` to the actions after it, so no later launch replays it.
     When the next action needs UI the mutation left open and the re-launched page lacks it, stop: the remaining outcomes are `unreachable: transient state lost`.
   Keep every commit launch's `requests` for network outcomes.
5. After the last action, probe once more with a locator for each outcome in `checks`, and `shot` set to `.agent/{branch}/verify/shots/<id>.full.png`; when the last action was a mutation, its commit launch is this probe.
   Grade each outcome from `checks` (`n: 1` and the claimed state), `requests` (the exact `METHOD /path → NNN`), or a check's `text`.
6. Record the final `steps` as the verdict's `route`, and the positions of the commit launches as `mutations`.

## Probe budget

At most **20 probe launches per criterion**. Hitting it is
`unreachable: budget`, exactly like the contract's 25-action budget, whichever runs out first.

Delete `probe-in.json` and `probe-out.json` when the run ends.
