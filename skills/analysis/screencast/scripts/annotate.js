/**
 * The static-screenshot annotator, as one self-contained expression.
 *
 * Evaluates to a function that draws an SVG overlay of boxes, tone-coded
 * arrows, and labels on the live page, then reports which annotations found
 * their element. `annotate.mjs` reads this file and passes it to
 * `page.evaluate`, so a reviewer's screenshot carries the same marks a
 * person would draw by hand — real SVG nodes over the real DOM, nothing
 * composited after the capture.
 *
 * Ported from the `pr-screenshot` skill's `annotate.js`
 * (github.com/dash0hq/agent-marketplace-internal), unchanged in shape so a
 * spec written for one works with the other; the tone palette also matches
 * `overlay.js`'s live `highlight` step, so a video and a still use the same
 * four colors for the same meaning.
 *
 * Returns one entry per annotation saying whether its selector matched, so a
 * caller can refuse to report success on a screenshot that annotated nothing.
 */
(function (opts) {
  const { annotations = [], title = null, fullPage = false } = opts || {};
  const NS = 'http://www.w3.org/2000/svg';
  const TONES = { bad: '#e5484d', good: '#30a46c', info: '#0090ff', warn: '#f76b15' };

  document.getElementById('__annot')?.remove();
  const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth);
  const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight);

  const svg = document.createElementNS(NS, 'svg');
  svg.id = '__annot';
  svg.setAttribute('width', String(docW));
  svg.setAttribute('height', String(docH));
  Object.assign(svg.style, {
    position: 'absolute',
    left: '0',
    top: '0',
    width: docW + 'px',
    height: docH + 'px',
    zIndex: '2147483647',
    pointerEvents: 'none',
    overflow: 'visible',
  });

  const defs = document.createElementNS(NS, 'defs');
  for (const [tone, color] of Object.entries(TONES)) {
    const marker = document.createElementNS(NS, 'marker');
    marker.setAttribute('id', 'arrow-' + tone);
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '9');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '5');
    marker.setAttribute('markerHeight', '5');
    marker.setAttribute('orient', 'auto-start-reverse');
    const tip = document.createElementNS(NS, 'path');
    tip.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
    tip.setAttribute('fill', color);
    marker.appendChild(tip);
    defs.appendChild(marker);
  }
  svg.appendChild(defs);
  document.body.appendChild(svg);

  const results = [];
  const chips = [];
  let reserveTop = 0;
  const frameBottom = fullPage ? docH : window.innerHeight;

  const add = (name, attrs) => {
    const el = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.appendChild(el);
    return el;
  };

  if (title) {
    const t = add('text', {
      x: 20,
      y: 32,
      fill: '#11181c',
      'font-family': 'ui-sans-serif, -apple-system, Segoe UI, sans-serif',
      'font-size': 17,
      'font-weight': 700,
    });
    t.textContent = title;
    const b = t.getBBox();
    const bg = document.createElementNS(NS, 'rect');
    for (const [k, v] of Object.entries({
      x: b.x - 12,
      y: b.y - 8,
      width: b.width + 24,
      height: b.height + 16,
      rx: 8,
      fill: '#ffffff',
      stroke: '#d7dbdf',
    }))
      bg.setAttribute(k, String(v));
    svg.insertBefore(bg, t);
    reserveTop = b.y + b.height + 16;
  }

  // A real app reuses one selector across every row of a list, so a bare
  // querySelector cannot address the third one. `text` picks the match
  // whose content contains a string; `index` picks by position.
  const find = (a) => {
    const all = Array.from(document.querySelectorAll(a.selector));
    if (a.text) {
      const needle = String(a.text).toLowerCase();
      return all.find((e) => (e.textContent || '').toLowerCase().includes(needle));
    }
    return all[a.index || 0];
  };

  for (const a of annotations) {
    const el = find(a);
    if (!el) {
      results.push({ selector: a.selector, text: a.text || null, index: a.index || 0, found: false });
      continue;
    }
    const r = el.getBoundingClientRect();
    const box = {
      x: r.left + window.scrollX,
      y: r.top + window.scrollY,
      w: r.width,
      h: r.height,
    };
    const color = TONES[a.tone] || TONES.info;
    const tone = TONES[a.tone] ? a.tone : 'info';

    add('rect', {
      x: box.x - 3,
      y: box.y - 3,
      width: box.w + 6,
      height: box.h + 6,
      rx: 6,
      fill: 'none',
      stroke: color,
      'stroke-width': 3,
    });

    if (!a.label) {
      results.push({ selector: a.selector, found: true, label: null });
      continue;
    }

    const side = a.side || 'right';
    const gap = a.gap || 64;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
    const tallerThanFrame = box.h > frameBottom - reserveTop;
    const midY = tallerThanFrame
      ? clamp(Math.max(box.y, reserveTop) + 72, reserveTop + 24, frameBottom - 24)
      : clamp(
          box.y + box.h / 2,
          clamp(box.y + 14, reserveTop + 24, frameBottom - 24),
          clamp(box.y + box.h - 14, reserveTop + 24, frameBottom - 24),
        );
    const midX = clamp(box.x + box.w / 2, box.x + 14, box.x + box.w - 14);
    const anchor = {
      right: { x: box.x + box.w, y: midY },
      left: { x: box.x, y: midY },
      top: { x: midX, y: box.y },
      bottom: { x: midX, y: box.y + box.h },
    }[side];
    const step = { right: [gap, 0], left: [-gap, 0], top: [0, -gap], bottom: [0, gap] }[side];

    const text = add('text', {
      fill: '#ffffff',
      'font-family': 'ui-sans-serif, -apple-system, Segoe UI, sans-serif',
      'font-size': 13,
      'font-weight': 700,
      'dominant-baseline': 'middle',
    });
    text.textContent = a.label;
    const tb = text.getBBox();
    const padX = 10;
    const padY = 7;
    const chipW = tb.width + padX * 2;
    const chipH = tb.height + padY * 2;

    let cx = anchor.x + step[0] + (side === 'left' ? -chipW : side === 'right' ? 0 : -chipW / 2);
    let cy = anchor.y + step[1] + (side === 'top' ? -chipH : side === 'bottom' ? 0 : -chipH / 2);
    for (let guard = 0; guard < 20; guard++) {
      const hit = chips.some(
        (c) => cx < c.x + c.w + 6 && cx + chipW + 6 > c.x && cy < c.y + c.h + 6 && cy + chipH + 6 > c.y,
      );
      if (!hit) break;
      cy += chipH + 8;
    }
    cx = Math.max(6, Math.min(cx, docW - chipW - 6));
    cy = Math.max(reserveTop + 6, Math.min(cy, frameBottom - chipH - 6));
    chips.push({ x: cx, y: cy, w: chipW, h: chipH });

    const chip = document.createElementNS(NS, 'rect');
    for (const [k, v] of Object.entries({
      x: cx,
      y: cy,
      width: chipW,
      height: chipH,
      rx: chipH / 2,
      fill: color,
      stroke: '#ffffff',
      'stroke-width': 2,
    }))
      chip.setAttribute(k, String(v));
    svg.insertBefore(chip, text);
    text.setAttribute('x', String(cx + padX));
    text.setAttribute('y', String(cy + chipH / 2));

    const from = {
      x: Math.max(cx, Math.min(anchor.x, cx + chipW)),
      y: Math.max(cy, Math.min(anchor.y, cy + chipH)),
    };
    const line = add('line', {
      x1: from.x,
      y1: from.y,
      x2: anchor.x,
      y2: anchor.y,
      stroke: color,
      'stroke-width': 2.5,
    });
    line.setAttribute('marker-end', 'url(#arrow-' + tone + ')');

    results.push({ selector: a.selector, found: true, label: a.label });
  }
  return results;
})
