import { describe, expect, it } from 'vitest';
import {
  BLUR_SELECTORS_SCRIPT,
  FILL_SCRIPT,
  HARVEST_LINKS_SCRIPT,
  SCROLL_SCRIPT,
  SUBMIT_SCRIPT,
} from '../../src/core/pageScripts';

const ALL_SCRIPTS = [SCROLL_SCRIPT, HARVEST_LINKS_SCRIPT, FILL_SCRIPT, SUBMIT_SCRIPT, BLUR_SELECTORS_SCRIPT];

describe('pageScripts', () => {
  it('exports every script as a non-empty serializable function source', () => {
    for (const script of ALL_SCRIPTS) {
      expect(typeof script).toBe('string');
      expect(script.length).toBeGreaterThan(20);
      // Serializable arrow-function sources start with '(' (single arg or destructured).
      expect(/^\(/.test(script) || script.includes('=>')).toBe(true);
    }
  });

  it('SCROLL_SCRIPT scrolls via scrollBy (lazy-loading trigger)', () => {
    expect(SCROLL_SCRIPT).toContain('scrollBy');
    expect(SCROLL_SCRIPT).toContain('pauseMs');
  });

  it('HARVEST_LINKS_SCRIPT queries the DOM for links', () => {
    expect(HARVEST_LINKS_SCRIPT).toContain('querySelectorAll');
    expect(HARVEST_LINKS_SCRIPT).toContain('linkSelector');
    expect(HARVEST_LINKS_SCRIPT).toContain('limit');
  });

  it('FILL_SCRIPT dispatches React/Vue-compatible input events', () => {
    expect(FILL_SCRIPT).toContain("new Event('input'");
    expect(FILL_SCRIPT).toContain('selectors');
    expect(FILL_SCRIPT).toContain('value');
  });

  it('SUBMIT_SCRIPT clicks the first visible match', () => {
    expect(SUBMIT_SCRIPT).toContain('click()');
    expect(SUBMIT_SCRIPT).toContain('selectors');
  });

  it('BLUR_SELECTORS_SCRIPT applies a blur filter for PII redaction', () => {
    expect(BLUR_SELECTORS_SCRIPT).toContain('blur(');
    expect(BLUR_SELECTORS_SCRIPT).toContain('querySelectorAll');
  });

  it('scripts are self-contained (no imports or closures leaking)', () => {
    for (const script of ALL_SCRIPTS) {
      expect(script).not.toContain('import ');
      expect(script).not.toContain('require(');
    }
  });
});
