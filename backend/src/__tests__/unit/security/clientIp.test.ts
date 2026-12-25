/** Real visitor IP behind browser → Vercel → Cloudflare, without trusting forged headers. */
const SECRET = 'a'.repeat(64);
const mockConfig = { webProxySecret: SECRET };
jest.mock('../../../config', () => ({ config: mockConfig }));

import { getClientIP, webProxyStatus } from '../../../utils/getClientIP';

const VISITOR = '198.51.100.7';
const VERCEL = '203.0.113.50';
const req = (headers: Record<string, string>): any => ({ headers, ip: '127.0.0.1', socket: {} });

describe('getClientIP', () => {
  beforeEach(() => { mockConfig.webProxySecret = SECRET; });

  it('uses the visitor address for verified website traffic', () => {
    const r = req({ 'x-web-proxy-secret': SECRET, 'cf-connecting-ip': VERCEL, 'x-forwarded-for': `${VISITOR}, ${VERCEL}` });
    expect(webProxyStatus(r)).toBe('verified');
    expect(getClientIP(r)).toBe(VISITOR);
  });

  it.each([
    ['no secret', {}],
    ['a wrong secret', { 'x-web-proxy-secret': 'b'.repeat(64) }],
    ['the unexpanded Vercel placeholder', { 'x-web-proxy-secret': '$WEB_PROXY_SECRET' }],
  ])('ignores a forged X-Forwarded-For with %s', (_name, extra) => {
    expect(getClientIP(req({ ...extra, 'cf-connecting-ip': VERCEL, 'x-forwarded-for': VISITOR }))).toBe(VERCEL);
  });

  it.each(['', 'short', '$WEB_PROXY_SECRET'])('never verifies against a missing or weak server secret (%p)', (weak) => {
    mockConfig.webProxySecret = weak;
    expect(getClientIP(req({ 'x-web-proxy-secret': weak, 'cf-connecting-ip': VERCEL, 'x-forwarded-for': VISITOR }))).toBe(VERCEL);
  });

  it('falls back when the forwarded value is not an IP, and accepts IPv6', () => {
    const base = { 'x-web-proxy-secret': SECRET, 'cf-connecting-ip': VERCEL };
    expect(getClientIP(req({ ...base, 'x-forwarded-for': 'junk' }))).toBe(VERCEL);
    expect(getClientIP(req(base))).toBe(VERCEL);
    expect(getClientIP(req({ ...base, 'x-forwarded-for': '2001:db8::1' }))).toBe('2001:db8::1');
  });
});
