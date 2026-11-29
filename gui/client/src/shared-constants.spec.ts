import { DEFAULT_LIMITS } from './client';
import { PROTOCOL_VERSION, readAppInfo } from './protocol';
import { repoSchemas } from './testing/protocol-examples';

describe('shared repository constants', () => {
  it('matches DEFAULT_LIMITS and readAppInfo fallback defaults against repository schemas', async () => {
    const { simulation, runRequest } = await repoSchemas();
    const maxMillis = simulation.definitions.millis.maximum;
    const speedRange = runRequest.properties.speed.oneOf[0];

    expect(DEFAULT_LIMITS.speed_min).toBe(speedRange.minimum);
    expect(DEFAULT_LIMITS.speed_max).toBe(speedRange.maximum);
    expect(DEFAULT_LIMITS.step_ms_max).toBe(maxMillis);
    expect(DEFAULT_LIMITS.write_at_ms_max).toBe(maxMillis);

    const app = readAppInfo({
      vehicle_sil_gui: PROTOCOL_VERSION,
      version: '0.7.0',
      instance: '0123456789abcdef',
      root: '/work',
      initial_file: null,
      launcher: { path: null, usable: true, problems: [], version: null },
      limits: {
        speed_min: speedRange.minimum,
        speed_max: speedRange.maximum,
      },
    });
    expect(app.limits.step_ms_max).toBe(maxMillis);
    expect(app.limits.write_at_ms_max).toBe(maxMillis);
  });
});
