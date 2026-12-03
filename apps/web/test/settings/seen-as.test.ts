import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SeenAsCard } from '../../src/pages/settings/sections/NetworkSection';

describe('How the server sees you', () => {
  const html = (client: { ip: string; forwarded: boolean; https: boolean }) => renderToStaticMarkup(createElement(SeenAsCard, { client }));

  it('says when the address came from a trusted proxy', () => {
    const out = html({ ip: '203.0.113.7', forwarded: true, https: true });
    expect(out).toContain('203.0.113.7');
    expect(out).toContain('via a trusted proxy');
    expect(out).toContain('HTTPS');
  });

  it('points at Trusted proxies when every visitor would look like loopback', () => {
    const out = html({ ip: '127.0.0.1', forwarded: false, https: false });
    expect(out).toContain('direct connection');
    expect(out).toMatch(/add the proxy to Trusted proxies/);
    expect(html({ ip: '192.168.1.9', forwarded: false, https: false })).toMatch(/no proxy is involved/);
  });
});
