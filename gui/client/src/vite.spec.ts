import {
  DEFAULT_VEHICLE_SIL_GUI_TARGET,
  VEHICLE_SIL_PROXY_PATHS,
  vehicleSilViteProxy,
} from './vite';

describe('vehicleSilViteProxy', () => {
  it('returns proxy entries for all vehicle-sil GUI routes with default target', () => {
    const proxy = vehicleSilViteProxy();
    expect(Object.keys(proxy)).toEqual([...VEHICLE_SIL_PROXY_PATHS]);
    expect(proxy['/api']).toEqual({ target: DEFAULT_VEHICLE_SIL_GUI_TARGET, changeOrigin: true });
    expect(proxy['/ws']).toEqual({
      target: DEFAULT_VEHICLE_SIL_GUI_TARGET,
      changeOrigin: true,
      ws: true,
    });
    expect(proxy['/vsil']).toEqual({ target: DEFAULT_VEHICLE_SIL_GUI_TARGET, changeOrigin: true });
    expect(proxy['/timeline']).toEqual({
      target: DEFAULT_VEHICLE_SIL_GUI_TARGET,
      changeOrigin: true,
    });
    expect(proxy['/panels']).toEqual({
      target: DEFAULT_VEHICLE_SIL_GUI_TARGET,
      changeOrigin: true,
    });
    expect(proxy['/can-exports']).toEqual({
      target: DEFAULT_VEHICLE_SIL_GUI_TARGET,
      changeOrigin: true,
    });
  });

  it('normalizes ws://, wss://, trailing slashes, paths, and #token fragments', () => {
    expect(vehicleSilViteProxy('ws://127.0.0.1:9001/ws')['/api'].target).toBe(
      'http://127.0.0.1:9001',
    );
    expect(vehicleSilViteProxy('wss://localhost:9443/')['/ws'].target).toBe(
      'https://localhost:9443',
    );
    expect(vehicleSilViteProxy('http://127.0.0.1:36917/#token=secret123')['/vsil'].target).toBe(
      'http://127.0.0.1:36917',
    );
  });

  it('accepts an options object with custom target, changeOrigin, and secure', () => {
    const proxy = vehicleSilViteProxy({
      target: 'https://127.0.0.1:8443/',
      changeOrigin: false,
      secure: false,
    });
    expect(proxy['/api']).toEqual({
      target: 'https://127.0.0.1:8443',
      changeOrigin: false,
      secure: false,
    });
    expect(proxy['/ws']).toEqual({
      target: 'https://127.0.0.1:8443',
      changeOrigin: false,
      secure: false,
      ws: true,
    });
  });

  it('rejects empty, malformed, or unsupported protocol targets', () => {
    expect(() => vehicleSilViteProxy('')).toThrow(/non-empty/);
    expect(() => vehicleSilViteProxy('not-a-url')).toThrow(/invalid target URL/);
    expect(() => vehicleSilViteProxy('ftp://127.0.0.1:8765')).toThrow(
      /unsupported target protocol/,
    );
    expect(() => vehicleSilViteProxy({ target: 123 as unknown as string })).toThrow(TypeError);
  });
});
