import { loadVaultSecrets, VaultSecretsError } from './vault-secrets.loader';

// #1057 — Vault failures must fail closed (throw), in production and elsewhere.
describe('loadVaultSecrets fail-closed (#1057)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      VAULT_ADDR: 'https://vault.example.com',
      VAULT_TOKEN: 's.token',
      VAULT_KV_PATH: 'secret/data/parashield',
    };
    global.fetch = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')) as unknown as typeof fetch;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('throws instead of starting with empty secrets when Vault is unreachable in production', async () => {
    await expect(loadVaultSecrets()).rejects.toBeInstanceOf(VaultSecretsError);
  });
});
