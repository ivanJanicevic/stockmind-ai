// @vitest-environment node
// Lint check (E11-T1 acceptance): user-visible text must come from the
// message files, never be hard-coded in components. Scans every .tsx file in
// src/ for JSX text and for text in user-visible attributes.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const LETTER = /\p{L}/u;
// Text that contains code punctuation is a TypeScript generic or arrow body
// caught between "<…>" and the next tag, not JSX text.
const CODE = /[;=()'"`]/;
const ATTRIBUTE = /\b(?:aria-label|aria-description|placeholder|title|alt|label)=(?:"([^"]*)"|'([^']*)')/g;

export function hardcodedStrings(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const found: string[] = [];
  for (const m of code.matchAll(/(?<![=-])>([^<>{}]+)(?=[<{])/g)) {
    const text = (m[1] ?? '').trim();
    if (LETTER.test(text) && !CODE.test(text)) found.push(text);
  }
  for (const m of code.matchAll(ATTRIBUTE)) {
    const text = m[1] ?? m[2] ?? '';
    if (LETTER.test(text)) found.push(text);
  }
  return found;
}

const tsxFiles = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx'));

describe('no hard-coded user-visible strings', () => {
  it('catches JSX text and visible attributes', () => {
    expect(hardcodedStrings('<p>Zdravo</p>')).toEqual(['Zdravo']);
    expect(hardcodedStrings('<Button variant="primary">\n  Sign in\n</Button>')).toEqual(['Sign in']);
    expect(hardcodedStrings('<input placeholder="E-mail" />')).toEqual(['E-mail']);
    expect(hardcodedStrings('<nav aria-label="Main">{x}</nav>')).toEqual(['Main']);
  });

  it('allows translated text, code and symbols', () => {
    expect(hardcodedStrings("<p>{t('nav.inbox')}</p>")).toEqual([]);
    expect(hardcodedStrings('const [a, setA] = useState<string | null>(null);\nreturn <p>{a}</p>;')).toEqual([]);
    expect(hardcodedStrings('<span aria-hidden="true">×</span>')).toEqual([]);
  });

  it.each(tsxFiles)('%s', (file) => {
    expect(hardcodedStrings(readFileSync(join(SRC, file), 'utf8'))).toEqual([]);
  });
});
