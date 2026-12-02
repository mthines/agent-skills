#!/usr/bin/env node
// screencast annotate — mark up a live page with tone-coded boxes, arrows, and
// labels, then save one PNG. Ported from the `pr-screenshot` skill's
// `shoot.mjs` + `annotate.js`: the capability screencast's own `sheet.png`
// frames and `capture.mjs` screenshots lack today — a plain, unmarked image a
// reviewer has to hunt across for what changed.
//
//   node annotate.mjs <spec.json>
//   node annotate.mjs --self-test
//
// spec.json:
//   {
//     "url": "http://localhost:3000/settings",
//     "out": ".agent/<branch>/recordings/callout.png",   // default: .agent/<current branch>/recordings/annotate.png
//     "viewport": { "width": 1280, "height": 720 },
//     "fullPage": false,
//     "waitFor": "#root",                 // optional: wait for this selector before annotating
//     "hide": [".cookie-banner"],          // optional: display:none these, e.g. banners that mount after load
//     "clip": { "selector": "#root", "padding": 20 },  // optional: crop to this element plus padding
//     "title": "Caption drawn at the top left",        // optional
//     "require": "Save",                  // optional regex the page text must match, or the run refuses to save
//     "storageState": ".auth/local.json", // optional Playwright storage state
//     "annotations": [
//       { "selector": "#save", "label": "Disabled while saving", "tone": "bad", "side": "right" },
//       { "selector": "[data-slot=row]", "index": 2, "label": "Third row only", "tone": "good" },
//       { "selector": "button", "text": "Save", "label": "Matched by its text", "tone": "info", "gap": 80 }
//     ]
//   }
//
// tone: bad red | good green | info blue | warn orange — the same four colors `overlay.js`'s
// `highlight` step uses, so a still and a video mark the same thing the same way.
// side: right | left | top | bottom — which edge the label sits off; labels that would collide
// are pushed down and stay inside the captured frame. `index` and `text` disambiguate a selector
// that matches several nodes, the norm in a list that renders the same component repeatedly.
//
// Exit codes: 0 ok · 2 bad arguments · 4 `playwright` does not resolve · 7 a `clip` or
// annotation selector matched nothing, or `require` did not match — read the exit code: a
// silently unannotated screenshot is worse than none.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// A refusal the CLI maps to exit 7: a missing selector, a `require` mismatch, or a bad clip.
// Thrown rather than exiting in place, so a caller (the self-test, a future script) can catch it.
class AnnotateRefused extends Error {}

function loadPlaywright() {
  try {
    return createRequire(path.join(process.cwd(), 'noop.js'))('playwright');
  } catch {
    const err = new Error("screencast: `playwright` does not resolve from this directory. Run from a project that has it, or `npm i playwright` in a scratch dir and run from there.");
    err.exitCode = 4;
    throw err;
  }
}

function branchDir() {
  const b = spawnSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).stdout.trim() || 'detached';
  return path.join('.agent', b, 'recordings');
}

export async function annotate(spec) {
  if (!spec.url || !spec.out) {
    const err = new Error('spec needs "url" and "out"');
    err.exitCode = 2;
    throw err;
  }
  const { chromium } = loadPlaywright();
  const viewport = spec.viewport ?? { width: 1280, height: 720 };
  const out = path.isAbsolute(spec.out) ? spec.out : path.resolve(path.join(branchDir(), '..'), spec.out);

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport,
    ...(spec.storageState && fs.existsSync(spec.storageState) ? { storageState: spec.storageState } : {}),
  });
  const page = await context.newPage();

  try {
    await page.goto(spec.url, { waitUntil: 'load' });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
    const waited = spec.waitFor
      ? await page.waitForSelector(spec.waitFor, { timeout: 30_000 }).then(() => true, () => false)
      : true;
    if (!waited) throw new AnnotateRefused(`waitFor selector never appeared: ${spec.waitFor}`);

    // Consent banners and other late arrivals: a stylesheet hides them even once they mount.
    if (spec.hide?.length) await page.addStyleTag({ content: `${spec.hide.join(',')}{display:none!important}` });

    if (spec.require) {
      const text = await page.evaluate(() => document.body?.innerText ?? '');
      if (!new RegExp(spec.require, 'i').test(text)) {
        throw new AnnotateRefused(
          `Page does not match require=/${spec.require}/i — refusing to save. First 300 chars on screen: ${text.slice(0, 300).replace(/\s+/g, ' ')}`,
        );
      }
    }

    const annotator = fs.readFileSync(path.join(HERE, 'annotate.js'), 'utf8');
    const drawn = await page.evaluate(
      ({ src, opts }) => new Function('return (' + src + ')')()(opts),
      {
        src: annotator,
        opts: {
          annotations: spec.annotations ?? [],
          title: spec.title ?? null,
          fullPage: Boolean(spec.fullPage) || Boolean(spec.clip?.selector),
        },
      },
    );
    const missing = drawn.filter((d) => !d.found).map((d) => d.selector);
    if (missing.length) console.error(`No element matched: ${missing.join(', ')}`);

    let clip;
    if (spec.clip?.selector) {
      const pad = spec.clip.padding ?? 24;
      const target = page.locator(spec.clip.selector).first();
      const box = (await target.count()) ? await target.boundingBox() : null;
      if (!box) throw new AnnotateRefused(`clip selector matched nothing: ${spec.clip.selector}`);
      const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
      clip = {
        x: Math.max(0, box.x + scroll.x - pad),
        y: Math.max(0, box.y + scroll.y - pad),
        width: box.width + pad * 2,
        height: box.height + pad * 2,
      };
    }

    fs.mkdirSync(path.dirname(out), { recursive: true });
    await page.screenshot({
      path: out,
      fullPage: Boolean(clip) || Boolean(spec.fullPage),
      ...(clip ? { clip } : {}),
    });
    const result = { out, bytes: fs.statSync(out).size, annotated: drawn.filter((d) => d.found).length, missing };
    // A silently unannotated screenshot is worse than none: a selector miss always refuses, even
    // though the PNG itself was written (left on disk for a caller that wants to see it anyway).
    if (missing.length) {
      const err = new AnnotateRefused(`No element matched: ${missing.join(', ')}`);
      err.result = result;
      throw err;
    }
    return result;
  } finally {
    await context.close();
    await browser.close();
  }
}

async function selfTest() {
  // CI has no browser; the self-test runs where playwright and its chromium resolve.
  let executable;
  try {
    executable = createRequire(path.join(process.cwd(), 'noop.js'))('playwright').chromium.executablePath();
  } catch {}
  if (!executable || !fs.existsSync(executable)) {
    console.log('self-test SKIP (playwright or its chromium does not resolve from this directory)');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screencast-annot-'));
  const html = path.join(dir, 'page.html');
  fs.writeFileSync(html, `<!doctype html><title>t</title><body style="font:20px system-ui;padding:60px 200px">
    <button id="save" disabled>Save</button>
    <ul><li data-row>One</li><li data-row>Two</li><li data-row>Three</li></ul>
  </body>`);

  const failures = [];

  const r = await annotate({
    url: `file://${html}`,
    out: path.join(dir, 'shot.png'),
    annotations: [
      { selector: '#save', label: 'Disabled while saving', tone: 'bad', side: 'right' },
      { selector: '[data-row]', index: 2, label: 'Third row only', tone: 'good', side: 'left' },
    ],
  });
  if (!fs.existsSync(r.out)) failures.push('shot.png missing');
  if (r.annotated !== 2) failures.push(`expected 2 annotated, got ${r.annotated}`);
  if (r.missing.length) failures.push(`unexpected missing: ${r.missing.join(', ')}`);

  // A selector that matches nothing must refuse (throw), never silently ship an unannotated PNG.
  let threw = null;
  try {
    await annotate({
      url: `file://${html}`,
      out: path.join(dir, 'shot-missing.png'),
      annotations: [{ selector: '#nope', label: 'Ghost', tone: 'warn' }],
    });
  } catch (e) {
    threw = e;
  }
  if (!(threw instanceof AnnotateRefused)) failures.push(`expected a refusal for a missing selector, got ${threw}`);

  // `require` guards against annotating the wrong page.
  let requireThrew = null;
  try {
    await annotate({
      url: `file://${html}`,
      out: path.join(dir, 'shot-require.png'),
      require: 'text nowhere on the page',
    });
  } catch (e) {
    requireThrew = e;
  }
  if (!(requireThrew instanceof AnnotateRefused)) failures.push(`expected a require() refusal, got ${requireThrew}`);

  if (failures.length) {
    console.error(`self-test FAIL: ${failures.join('; ')}`);
    process.exit(1);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`self-test PASS (${r.annotated} annotations, ${r.bytes} bytes)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    await selfTest();
  } else if (!args[0] || args[0].startsWith('--')) {
    console.error('usage: annotate.mjs <spec.json> | --self-test');
    process.exit(2);
  } else {
    const spec = JSON.parse(fs.readFileSync(args[0], 'utf8'));
    try {
      console.log(JSON.stringify(await annotate(spec), null, 2));
    } catch (e) {
      console.error(e.message);
      process.exit(e instanceof AnnotateRefused ? 7 : e.exitCode ?? 1);
    }
  }
}
