import { createElement, isValidElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ActionsMenuTrigger, EmptyRepos, RepoTabButton, tabCount } from '@/app/dashboard/DashboardChrome';

function tagOf(html: string): string {
  const m = html.match(/^<button[^>]*>/);
  if (!m) throw new Error(`no button tag in ${html}`);
  return m[0];
}

describe('RepoTabButton', () => {
  it('marks the active tab with aria-current="page"', () => {
    const tag = tagOf(
      renderToStaticMarkup(
        createElement(RepoTabButton, { active: true, label: 'CVE', count: 3, onSelect: () => undefined }),
      ),
    );
    expect(tag).toContain('aria-current="page"');
  });

  it('leaves inactive tabs without aria-current', () => {
    const tag = tagOf(
      renderToStaticMarkup(
        createElement(RepoTabButton, { active: false, label: 'Lizenzen', count: undefined, onSelect: () => undefined }),
      ),
    );
    expect(tag).not.toContain('aria-current');
  });

  it('shows the count only when it is above zero', () => {
    const withCount = renderToStaticMarkup(
      createElement(RepoTabButton, { active: false, label: 'CVE', count: 7, onSelect: () => undefined }),
    );
    const withoutCount = renderToStaticMarkup(
      createElement(RepoTabButton, { active: false, label: 'CVE', count: 0, onSelect: () => undefined }),
    );
    expect(withCount).toContain('>7</span>');
    expect(withoutCount).not.toContain('<span');
  });
});

describe('ActionsMenuTrigger', () => {
  it('is a closed menu button with haspopup and expanded=false', () => {
    const tag = tagOf(
      renderToStaticMarkup(
        createElement(ActionsMenuTrigger, { open: false, label: 'Aktionen', onClick: () => undefined }),
      ),
    );
    expect(tag).toContain('aria-haspopup="menu"');
    expect(tag).toContain('aria-expanded="false"');
  });

  it('reports expanded=true while the menu is open', () => {
    const tag = tagOf(
      renderToStaticMarkup(
        createElement(ActionsMenuTrigger, { open: true, label: 'Aktionen', onClick: () => undefined }),
      ),
    );
    expect(tag).toContain('aria-haspopup="menu"');
    expect(tag).toContain('aria-expanded="true"');
  });
});

describe('tabCount', () => {
  const counts = { cve: 4, license: 3, deps: 2, history: 8 };

  it.each([
    ['cve', 4],
    ['license', 3],
    ['deps', 2],
    ['history', 8],
    ['ci', undefined],
  ] as const)('gives the %s tab the count %s', (key, expected) => {
    expect(tabCount(key, counts)).toBe(expected);
  });
});

describe('EmptyRepos', () => {
  const labels = { message: 'No repositories', sync: 'Sync', syncing: 'Syncing' };

  it.each([
    [false, false, false, 'Sync'],
    [true, false, true, 'Syncing'],
    [false, true, true, 'Sync'],
    [true, true, true, 'Syncing'],
  ])('syncing=%s scanAllRunning=%s: disabled=%s, label %s', (syncing, scanAllRunning, disabled, label) => {
    const html = renderToStaticMarkup(
      createElement(EmptyRepos, { syncing, scanAllRunning, labels, onSync: () => undefined }),
    );
    const button = html.match(/<button[^>]*>([^<]*)<\/button>/)!;
    expect(button[0].includes('disabled=""')).toBe(disabled);
    expect(button[1]).toBe(label);
  });
});

describe('EmptyRepos sync button', () => {
  // no hooks, so the element tree can be read directly and the button pressed
  function findButton(node: ReactNode): { onClick: () => void } | undefined {
    if (Array.isArray(node)) return node.map(findButton).find(Boolean);
    if (!isValidElement<{ onClick: () => void; children?: ReactNode }>(node)) return undefined;
    return node.type === 'button' ? node.props : findButton(node.props.children);
  }

  it('starts the sync when pressed', () => {
    const onSync = vi.fn();
    const labels = { message: 'No repositories', sync: 'Sync', syncing: 'Syncing' };
    findButton(EmptyRepos({ syncing: false, scanAllRunning: false, labels, onSync }))!.onClick();
    expect(onSync).toHaveBeenCalledTimes(1);
  });
});
