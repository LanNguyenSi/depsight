// New file: the token rows are loaded in an effect, so no existing settings test renders them.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TokenRevokeButton } from '@/components/settings/TokenRevokeButton';

describe('TokenRevokeButton', () => {
  it('is named after its visible text and the token', () => {
    const html = renderToStaticMarkup(
      createElement(TokenRevokeButton, { label: 'Revoke', tokenName: 'ci', onClick: () => undefined }),
    );
    expect(html).toMatch(/<button[^>]*aria-label="Revoke: ci"[^>]*>Revoke<\/button>/);
  });
});
