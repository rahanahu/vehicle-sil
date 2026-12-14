import { DEFAULT_LIMITS } from './client';
import { readAppInfo } from './protocol';
import { repoSchemas } from './testing/protocol-examples';
import { buildProtocolExample } from './testing/protocol-fixtures';

describe('shared repository constants', () => {
  it('matches DEFAULT_LIMITS against repository schemas and requires v5 fields in readAppInfo', async () => {
    const { simulation, runRequest } = await repoSchemas();
    const maxMillis = simulation.definitions.millis.maximum;
    const speedRange = runRequest.properties.speed.oneOf[0];

    expect(DEFAULT_LIMITS.speed_min).toBe(speedRange.minimum);
    expect(DEFAULT_LIMITS.speed_max).toBe(speedRange.maximum);
    expect(DEFAULT_LIMITS.step_ms_max).toBe(maxMillis);
    expect(DEFAULT_LIMITS.write_at_ms_max).toBe(maxMillis);

    const appFixture = (buildProtocolExample('app') as { response: Record<string, unknown> })
      .response;
    const app = readAppInfo({
      ...appFixture,
      limits: { ...(appFixture['limits'] as Record<string, unknown>), can: DEFAULT_LIMITS.can },
    });
    expect(app.limits.step_ms_max).toBe(maxMillis);
    expect(app.limits.write_at_ms_max).toBe(maxMillis);
    expect(app.limits.can).toEqual(DEFAULT_LIMITS.can);

    expect(() =>
      readAppInfo({
        ...appFixture,
        limits: { speed_min: speedRange.minimum, speed_max: speedRange.maximum },
      }),
    ).toThrow();
  });
});
