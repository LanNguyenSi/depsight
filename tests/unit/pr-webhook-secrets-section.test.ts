import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
// The reveal box appears only after a click, which the node environment cannot
// make: the shim sets one of the component's null-initialised states by position.
const preset = vi.hoisted(() => ({ value: null as unknown, slot: 0, seen: 0 }));
vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: (init: unknown) => {
      const state = actual.useState(init);
      if (preset.value === null || init !== null || ++preset.seen !== preset.slot) return state;
      return [preset.value, state[1]];
    },
  };
});

import { LocaleProvider } from '@/lib/i18n/context';
import { PrWebhookSecrets } from '@/components/settings/PrWebhookSecrets';

function render(): string {
  return renderToString(createElement(LocaleProvider, { initialLocale: 'en' }, createElement(PrWebhookSecrets)));
}

function payloadUrlOf(html: string): string {
  const m = html.match(/<code[^>]*>([^<]*\/api\/webhooks\/github)<\/code>/);
  if (!m) throw new Error(`no payload URL in ${html}`);
  return m[1];
}

describe('PrWebhookSecrets payload URL on the first render', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['no window', undefined],
    ['a window with an origin', { location: { origin: 'https://depsight.example' } }],
  ])('is the same relative path with %s', (_name, win) => {
    if (win) vi.stubGlobal('window', win);
    expect(payloadUrlOf(render())).toBe('/api/webhooks/github');
  });
});

describe('PrWebhookSecrets reveal box', () => {
  afterEach(() => {
    preset.value = null;
    preset.seen = 0;
  });

  it('shows the new secret wrapped in full and does not repeat it in an attribute', () => {
    preset.value = { repository: 'acme/api', secret: 'whsec-test-value' };
    preset.slot = 2; // busyId, revealed
    const html = render();
    expect(html).toMatch(/<code class="[^"]*\bbreak-all\b[^"]*">whsec-test-value<\/code>/);
    expect(html).not.toMatch(/="[^"]*whsec-test-value/);
    expect(html).not.toMatch(/<code class="[^"]*truncate/);
  });
});
