/**
 * Guards on the theme layer.
 *
 * `src/lib/components/ui/` is vendored shadcn-svelte in the "luma" style, which
 * hardcodes `rounded-3xl` / `rounded-4xl` and ignores `--radius` entirely. Those files
 * have been edited to be square, which conflicts with `.prettierignore`'s stated
 * expectation that the directory is regenerable: running `shadcn-svelte add <thing>`
 * drops in a component that is rounded and translucent, and nothing else would notice.
 *
 * These tests are that notice. They are greps rather than rendered assertions because
 * `apps/web` deliberately has no jsdom or browser harness — see `vitest.config.ts`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const ui = path.join(here, 'components', 'ui');
const appCss = readFileSync(path.join(here, '..', 'app.css'), 'utf8');

function svelteFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return svelteFiles(full);
    return entry.name.endsWith('.svelte') ? [full] : [];
  });
}

describe('vendored components stay square', () => {
  it.each(svelteFiles(ui).map((f) => [path.relative(ui, f), f]))('%s', (_name, file) => {
    const rounded = [...readFileSync(file, 'utf8').matchAll(/rounded-(2xl|3xl|4xl)\b/g)].map(
      (m) => m[0],
    );
    expect(
      rounded,
      'this looks like an unmodified shadcn component — see the note in app.css',
    ).toEqual([]);
  });
});

describe('the radius scale is written out, not derived', () => {
  // calc(0rem - 4px) is -4px, which is an invalid border-radius: the browser drops the
  // whole declaration and the element silently keeps whatever radius it inherited.
  it('never subtracts from --radius', () => {
    expect(appCss).not.toMatch(/--radius-[a-z0-9]+:\s*calc\(/);
  });

  it.each(['sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl'])('--radius-%s is 0px', (step) => {
    expect(appCss).toContain(`--radius-${step}: 0px;`);
  });
});

describe('the brand orange is never used as text on a light surface', () => {
  // #F27200 on white is 2.92:1 and fails AA; #B35000 is 5.17:1 and passes. The split is
  // the whole reason --brand-ink exists, so a regression here is silent and real.
  it('defines both the fill and the ink', () => {
    expect(appCss).toContain('--brand: #f27200;');
    expect(appCss).toContain('--brand-ink: #b35000;');
  });

  it('puts black on the orange fill, not white, in every theme', () => {
    // White on #F27200 is 2.92:1 — the same failure as orange text on white, which is
    // why the live marketing site's orange button is itself non-compliant.
    expect(appCss).toContain('--brand-foreground: #000000;');
    expect(appCss).not.toMatch(/--brand-foreground:\s*#fff/i);
  });
});
