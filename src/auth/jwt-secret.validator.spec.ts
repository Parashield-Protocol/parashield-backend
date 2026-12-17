import { validateJwtSecret } from './jwt-secret.validator';

// #1056 — confirm the validator rejects short/common secrets when
// NODE_ENV=production, so a weak JWT_SECRET can't slip into a production
// deploy and allow token forgery.
describe('validateJwtSecret — production enforcement (#1056)', () => {
  it('rejects a short secret in production', () => {
    const result = validateJwtSecret('short', 'production');
    expect(result.valid).toBe(false);
  });

  it('rejects a common/placeholder secret in production', () => {
    const result = validateJwtSecret('change-me-in-production-change-me-in-production', 'production');
    expect(result.valid).toBe(false);
  });

  it('rejects a missing secret in production', () => {
    const result = validateJwtSecret(undefined, 'production');
    expect(result.valid).toBe(false);
  });

  it('accepts a sufficiently long, high-entropy secret in production', () => {
    const strong = 'f3a1c9d8e7b6054321aa9988bb7766cc5544ddeeff0011223344';
    const result = validateJwtSecret(strong, 'production');
    expect(result.valid).toBe(true);
  });
});
