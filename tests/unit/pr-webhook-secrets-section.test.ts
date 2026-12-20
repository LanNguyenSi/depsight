import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
