import { describe, expect, it } from 'vitest';
import { extractSlug } from '../src/tenancy/tenancy';

const base = { baseDomain: 'yourapp.com', allowHeader: false };

describe('extractSlug', () => {
  it('reads the sub-domain', () => {
    expect(extractSlug({ ...base, host: 'acme.yourapp.com', header: undefined })).toBe('acme');
    expect(extractSlug({ ...base, host: 'acme.yourapp.com:443', header: undefined })).toBe('acme');
  });

  it('ignores the header in production mode', () => {
    expect(extractSlug({ ...base, host: 'yourapp.com', header: 'acme' })).toBeNull();
  });

  it('accepts the header in development mode', () => {
    expect(extractSlug({ ...base, allowHeader: true, host: 'localhost:3001', header: 'demo' })).toBe('demo');
  });

  it('rejects malformed slugs and foreign hosts', () => {
    expect(extractSlug({ ...base, host: 'a.b.yourapp.com', header: undefined })).toBeNull();
    expect(extractSlug({ ...base, host: 'evil.com', header: undefined })).toBeNull();
    expect(extractSlug({ ...base, allowHeader: true, host: 'x', header: "demo'; drop table" })).toBeNull();
    expect(extractSlug({ ...base, host: undefined, header: undefined })).toBeNull();
  });
});
