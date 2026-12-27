import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/overview',
}));

vi.mock('@/app/actions', () => ({
  logout: () => undefined,
}));

import { AppShell } from '@/components/AppShell';
import { LocaleProvider } from '@/lib/i18n';

function render(): string {
  return renderToStaticMarkup(
    createElement(LocaleProvider, { initialLocale: 'de' },
      createElement(AppShell, {}, createElement('span', null, 'content'))),
  );
}

function menuButtonTag(html: string): string {
  const match = html.match(/<button[^>]*aria-controls="mobile-nav"[^>]*>/);
  if (!match) throw new Error('no mobile nav menu button in rendered markup');
  return match[0];
}

describe('AppShell mobile nav button', () => {
  it('is a collapsed disclosure while the mobile nav is closed', () => {
    const tag = menuButtonTag(render());
    expect(tag).toContain('aria-expanded="false"');
    expect(tag).toContain('aria-controls="mobile-nav"');
  });
});

describe('AppShell user menu trigger', () => {
  it('is a menu button the keyboard handlers can find', () => {
    const html = render();
    expect(html).toMatch(/<button[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"/);
  });
});

describe('AppShell desktop navigation', () => {
  it('marks only the link of the current page with aria-current="page"', () => {
    const nav = render().match(/<nav\b[^>]*>[\s\S]*?<\/nav>/)![0];
    const links = [...nav.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]);
    expect(links.length).toBeGreaterThan(1);
    const current = links.filter((l) => l.includes('aria-current'));
    expect(current).toHaveLength(1);
    expect(current[0]).toContain('href="/overview"');
    expect(current[0]).toContain('aria-current="page"');
  });
});

describe('AppShell mobile menu', () => {
  // The menu renders only after a click, which the node test environment cannot
  // make, so the link list is read at source level; the browser check reads the
  // opened menu.
  it('marks the link of the current page in the mobile list the same way as in the desktop list', () => {
    const src = readFileSync(resolve(__dirname, '../../components/AppShell.tsx'), 'utf8');
    const mobile = src.slice(src.indexOf('id="mobile-nav"'));
    const list = mobile.slice(0, mobile.indexOf('href="/settings"'));
    expect(list).toContain("aria-current={active ? 'page' : undefined}");
  });
});

describe('AppShell skip link', () => {
  it('is the first focusable element and targets the focusable main', () => {
    const html = render();
    const first = html.match(/<(?:a|button|input|select|textarea)\b[^>]*>|<[a-z]+\b[^>]*tabindex="0"[^>]*>/i)![0];
    expect(first).toContain('href="#main-content"');
    // hidden until focused, then shown above the sticky header
    const cls = first.match(/class="([^"]*)"/)![1].split(/\s+/);
    expect(cls).toEqual(expect.arrayContaining(['sr-only', 'focus:not-sr-only', 'focus:fixed', 'focus:z-50']));
    const main = html.match(/<main\b[^>]*>/)![0];
    expect(main).toContain('id="main-content"');
    expect(main).toContain('tabindex="-1"');
    // the sticky header must not cover the start of the content after the jump
    expect(main).toContain('scroll-mt-16');
  });
});
