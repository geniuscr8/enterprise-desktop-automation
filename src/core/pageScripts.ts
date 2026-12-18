/**
 * Pure DOM scripts — src/core/pageScripts.ts
 *
 * Serializable function sources evaluated inside the page by TabDriver
 * adapters (`page.evaluate(script, arg)`). No imports, no closures —
 * every script is self-contained and typed by its argument.
 *
 * Ported from lib/core.mjs (scrollToBottom, link harvesting) plus the
 * PII-blur pass used by the capture adapter.
 */

/**
 * Smoothly scroll to the bottom of the page in steps to trigger lazy
 * loading, then return to the top. Argument: pause between steps in ms.
 * Ported 1:1 from core.mjs scrollToBottom (400px steps, safety cap 300).
 */
export const SCROLL_SCRIPT = `(pauseMs) => new Promise((resolve) => {
  const step = 400;
  const maxIter = 300;
  let itr = 0;
  let lastH = 0;
  const timer = setInterval(() => {
    window.scrollBy(0, step);
    itr++;
    const h = document.body ? document.body.scrollHeight : 0;
    if (itr >= maxIter || (h === lastH && itr > 3)) {
      clearInterval(timer);
      window.scrollTo(0, 0);
      resolve(null);
    }
    lastH = h;
  }, pauseMs);
})`;

/**
 * Harvest up to `limit` hrefs matching `linkSelector` on the current page.
 * Argument: { linkSelector: string, limit: number } → returns string[] of
 * absolute URLs (resolved against the current origin), preserving order.
 */
export const HARVEST_LINKS_SCRIPT = `({ linkSelector, limit }) => {
  const nodes = Array.from(document.querySelectorAll(linkSelector || 'a[href]'));
  const base = window.location.href;
  const out = [];
  for (const n of nodes) {
    if (out.length >= limit) break;
    const href = n.getAttribute && n.getAttribute('href');
    if (!href) continue;
    try {
      const u = new URL(href, base);
      out.push(u.href);
    } catch { /* skip unparseable href */ }
  }
  return out;
}`;

/**
 * DOM fallback fill: fill the first VISIBLE field matching one of the
 * selectors (React/Vue compatible input events). Returns true when filled.
 * Argument: { selectors: string[], value: string }.
 */
export const FILL_SCRIPT = `({ selectors, value }) => {
  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none';
  };
  const setNativeValue = (el, v) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    if (setter) setter.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  for (const sel of selectors || []) {
    const el = document.querySelector(sel);
    if (el && isVisible(el)) {
      el.focus();
      setNativeValue(el, value);
      return true;
    }
  }
  return false;
}`;

/**
 * DOM fallback submit: click the first visible matching element. Returns
 * true when clicked. Argument: { selectors: string[] }.
 */
export const SUBMIT_SCRIPT = `({ selectors }) => {
  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none';
  };
  for (const sel of selectors || []) {
    const el = document.querySelector(sel);
    if (el && isVisible(el)) {
      el.click();
      return true;
    }
  }
  return false;
}`;

/**
 * PII redaction: apply a hard blur to every element matching any selector
 * (used before screenshots). Returns the number of blurred elements.
 * Argument: string[] of CSS selectors.
 */
export const BLUR_SELECTORS_SCRIPT = `(selectors) => {
  let count = 0;
  for (const sel of selectors || []) {
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(sel)); } catch { continue; }
    for (const el of nodes) {
      el.style.filter = 'blur(14px)';
      el.style.backgroundColor = 'transparent';
      count++;
    }
  }
  return count;
}`;
