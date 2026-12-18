import { RedisConnectionService } from './redis-connection.service';
import * as startup from './redis-startup';

// #1058 — a client that failed its startup connect must be reported unhealthy.
describe('RedisConnectionService health (#1058)', () => {
  const config = { get: jest.fn().mockReturnValue(undefined) } as any;
  const client = { options: {} } as any;

  afterEach(() => jest.restoreAllMocks());

  it('is unhealthy before startup and healthy after a successful connect', async () => {
    jest.spyOn(startup, 'connectWithRetry').mockResolvedValue(undefined);
    const service = new RedisConnectionService(client, config);
    expect(service.isHealthy()).toBe(false);
    await service.onModuleInit();
    expect(service.isHealthy()).toBe(true);
  });

  it('stays unhealthy and rethrows when the startup connect fails', async () => {
    jest.spyOn(startup, 'connectWithRetry').mockRejectedValue(new Error('boom'));
    const service = new RedisConnectionService(client, config);
    await expect(service.onModuleInit()).rejects.toThrow('boom');
    expect(service.isHealthy()).toBe(false);
  });
});
