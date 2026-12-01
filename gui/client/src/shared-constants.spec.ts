import { DEFAULT_LIMITS } from './client';
import { PROTOCOL_VERSION, readAppInfo } from './protocol';
import { repoSchemas } from './testing/protocol-examples';

describe('shared repository constants', () => {
  it('matches DEFAULT_LIMITS against repository schemas and requires v5 fields in readAppInfo', async () => {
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
        speed_default: 1,
        step_ms_max: maxMillis,
        check_timeout_s: 30,
        watch_period_ms_min: 20,
        watch_period_ms_max: 60000,
        watches: 16,
        watch_variables: 64,
        writes_per_request: 64,
        write_at_ms_max: maxMillis,
        can: {
          max_frames: 20_000,
          max_frames_per_network: 10_000,
          max_bytes: 8 * 1024 * 1024,
          ws_batch_frames: 512,
          ws_period_ms_min: 50,
          ws_period_ms_default: 100,
          ws_period_ms_max: 5000,
        },
      },
      variables: {
        available: true,
        reason: null,
      },
    });
    expect(app.limits.step_ms_max).toBe(maxMillis);
    expect(app.limits.write_at_ms_max).toBe(maxMillis);
    expect(app.limits.can).toEqual(DEFAULT_LIMITS.can);

    expect(() =>
      readAppInfo({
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
      }),
    ).toThrow();
  });
});
