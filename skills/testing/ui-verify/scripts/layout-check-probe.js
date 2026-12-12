// layout-check-probe.js — in-page layout collector for ui-verify's layout check
// (rules/layout-check.md). Plain browser script, no imports, idempotent.
//
// Usage, in the page, after the viewport for this pass is already set:
//   window.__layoutCheckProbe.collect(config)
// config: { exclude_selectors: string[], min_intersection_ratio: number,
//           overflow_tolerance_px: number }
// Returns { width, height, findings: [...] } — see rules/layout-check.md for
// the finding shape.
(() => {
  if (window.__layoutCheckProbe) return;

  function isExcluded(el, excludeSelectors) {
    let node = el;
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.closest) {
        for (const sel of excludeSelectors) {
          try {
            if (node.matches && node.matches(sel)) return true;
          } catch {
            /* an invalid selector in config excludes nothing, never throws */
          }
        }
      }
      node = node.parentElement;
    }
    return false;
  }

  // Built-in exclusions for widely-recognized overlay roles — never
  // dash0-specific, these are ARIA/HTML semantics any app can use.
  const BUILTIN_OVERLAY_SELECTORS = [
    '[role="tooltip"]',
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[popover]',
    '[aria-hidden="true"]',
  ];

  // The part of an element a user can see: its box cut by the viewport and by every ancestor that clips
  // (overflow other than visible). Text scrolled out of a list, or off the page, overlaps nothing.
  function visibleRect(el) {
    const r = el.getBoundingClientRect();
    let left = Math.max(r.left, 0), top = Math.max(r.top, 0);
    let right = Math.min(r.right, window.innerWidth), bottom = Math.min(r.bottom, window.innerHeight);
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === "visible" && s.overflowY === "visible" && s.clipPath === "none") continue;
      const c = p.getBoundingClientRect();
      left = Math.max(left, c.left); top = Math.max(top, c.top);
      right = Math.min(right, c.right); bottom = Math.min(bottom, c.bottom);
    }
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  // Under ~2px on a side is a screen-reader-only or collapsed element, never seen.
  const MIN_SIDE = 2;

  function visibleTextLeaves(root) {
    const leaves = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node = walker.nextNode();
    while (node) {
      const hasOwnText = Array.from(node.childNodes).some(
        (n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0
      );
      if (hasOwnText) {
        const rect = visibleRect(node);
        if (rect.width >= MIN_SIDE && rect.height >= MIN_SIDE) {
          leaves.push({ el: node, rect, text: node.textContent.trim() });
        }
      }
      node = walker.nextNode();
    }
    return leaves;
  }

  function rectIntersectionArea(a, b) {
    const left = Math.max(a.left, b.left);
    const right = Math.min(a.right, b.right);
    const top = Math.max(a.top, b.top);
    const bottom = Math.min(a.bottom, b.bottom);
    if (right <= left || bottom <= top) return 0;
    return (right - left) * (bottom - top);
  }

  function isAncestorOrDescendant(a, b) {
    return a.contains(b) || b.contains(a);
  }

  function findOverlaps(leaves, excludeSelectors, minRatio) {
    const findings = [];
    for (let i = 0; i < leaves.length; i++) {
      for (let j = i + 1; j < leaves.length; j++) {
        const A = leaves[i];
        const B = leaves[j];
        if (isAncestorOrDescendant(A.el, B.el)) continue;
        if (isExcluded(A.el, excludeSelectors) || isExcluded(B.el, excludeSelectors)) continue;
        const area = rectIntersectionArea(A.rect, B.rect);
        if (area <= 0) continue;
        const smallerArea = Math.min(A.rect.width * A.rect.height, B.rect.width * B.rect.height);
        if (smallerArea <= 0) continue;
        const ratio = area / smallerArea;
        if (ratio < minRatio) continue;
        // Both lie under a third layer (a modal backdrop, a drawer, a loading veil): the user sees neither.
        const x = (Math.max(A.rect.left, B.rect.left) + Math.min(A.rect.right, B.rect.right)) / 2;
        const y = (Math.max(A.rect.top, B.rect.top) + Math.min(A.rect.bottom, B.rect.bottom)) / 2;
        const top = document.elementFromPoint(x, y);
        if (top && !(A.el.contains(top) || B.el.contains(top) || top.contains(A.el) || top.contains(B.el))) continue;
        {
          findings.push({
            type: "overlap",
            ratio: Math.round(ratio * 100) / 100,
            a: { text: A.text.slice(0, 60), selector: describeEl(A.el), box: box(A.rect) },
            b: { text: B.text.slice(0, 60), selector: describeEl(B.el), box: box(B.rect) },
          });
        }
      }
    }
    return findings;
  }

  const box = (r) => [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];

  function describeEl(el) {
    const id = el.id ? `#${el.id}` : "";
    const cls = el.className && typeof el.className === "string"
      ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
      : "";
    return `${el.tagName.toLowerCase()}${id}${cls}`;
  }

  function findOverflowAndClipped(root, excludeSelectors, tolerancePx) {
    const findings = [];
    const docEl = document.documentElement;
    if (docEl.scrollWidth - docEl.clientWidth > tolerancePx) {
      findings.push({
        type: "overflow",
        kind: "document",
        scrollWidth: docEl.scrollWidth,
        clientWidth: docEl.clientWidth,
      });
    }
    const all = root.querySelectorAll("*");
    for (const el of all) {
      if (isExcluded(el, excludeSelectors)) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const seen = visibleRect(el);
      if (seen.width < MIN_SIDE || seen.height < MIN_SIDE) continue;
      const overflowsBox = el.scrollWidth - el.clientWidth > tolerancePx;
      if (!overflowsBox) continue;
      const text = el.textContent ? el.textContent.trim() : "";
      if (!text) continue;
      const clipsText = style.textOverflow === "ellipsis" || style.overflowX === "hidden";
      if (!clipsText) continue;
      const hasFallback = Boolean(
        el.getAttribute("title") ||
          el.getAttribute("aria-label") ||
          el.closest("[title]") ||
          el.querySelector('[role="tooltip"]')
      );
      if (hasFallback) continue;
      findings.push({
        type: "clipped",
        selector: describeEl(el),
        text: text.slice(0, 80),
        box: box(seen),
      });
    }
    return findings;
  }

  window.__layoutCheckProbe = {
    collect(config) {
      config = config || {};
      const excludeSelectors = BUILTIN_OVERLAY_SELECTORS.concat(config.exclude_selectors || []);
      const minRatio = typeof config.min_intersection_ratio === "number" ? config.min_intersection_ratio : 0.15;
      const tolerancePx = typeof config.overflow_tolerance_px === "number" ? config.overflow_tolerance_px : 1;
      const leaves = visibleTextLeaves(document.body);
      const findings = [
        ...findOverlaps(leaves, excludeSelectors, minRatio),
        ...findOverflowAndClipped(document.body, excludeSelectors, tolerancePx),
      ];
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        findings,
      };
    },
  };
})();
