import { HttpError } from './http';
import { webSocketUrl } from './urls';

describe('HttpError.code', () => {
  it('returns problem.code when a server problem is attached', () => {
    const direct = new HttpError(409, 'Conflict', {
      code: 'parameter-locked',
      message: 'Parameters cannot be changed after step 0.',
    });
    expect(direct.code).toBe('parameter-locked');

    const parsed = HttpError.from(400, 'Bad Request', {
      error: { code: 'bad-value', message: 'Invalid value.' },
    });
    expect(parsed.code).toBe('bad-value');
  });

  it('returns undefined when problem is null', () => {
    expect(new HttpError(500, 'Internal Server Error', null).code).toBeUndefined();
    expect(HttpError.from(502, 'Bad Gateway', 'down').code).toBeUndefined();
    expect(HttpError.noAnswer('POST', 'api/write', 5000).code).toBeUndefined();
  });
});

describe('HttpError.detail', () => {
  it('returns problem.detail when present', () => {
    const direct = new HttpError(422, 'Unprocessable Entity', {
      code: 'invalid-codec',
      message: 'Invalid codec.',
      detail: { reason: 'invalid-yaml', filename: 'bad.yaml' },
    });
    expect(direct.detail).toEqual({ reason: 'invalid-yaml', filename: 'bad.yaml' });

    const parsed = HttpError.from(409, 'Conflict', {
      error: {
        code: 'codec-conflict',
        message: 'Conflict.',
        detail: { conflicts: [{ network: 'CAN1' }] },
      },
    });
    expect(parsed.detail).toEqual({ conflicts: [{ network: 'CAN1' }] });
  });

  it('returns undefined when detail is omitted or problem is null', () => {
    expect(
      new HttpError(400, 'Bad Request', {
        code: 'bad-value',
        message: 'Invalid value.',
      }).detail,
    ).toBeUndefined();
    expect(
      HttpError.from(400, 'Bad Request', {
        error: { code: 'bad-value', message: 'Invalid value.' },
      }).detail,
    ).toBeUndefined();
    expect(new HttpError(500, 'Internal Server Error', null).detail).toBeUndefined();
    expect(HttpError.from(502, 'Bad Gateway', 'down').detail).toBeUndefined();
    expect(HttpError.noAnswer('POST', 'api/write', 5000).detail).toBeUndefined();
  });
});

describe('webSocketUrl', () => {
  it('resolves against the base href and switches the scheme', () => {
    expect(webSocketUrl('http://127.0.0.1:8765/', 'ws')).toBe('ws://127.0.0.1:8765/ws');
    expect(webSocketUrl('https://example.test/gui/', 'ws')).toBe('wss://example.test/gui/ws');
    expect(webSocketUrl('http://127.0.0.1:8765/gui/smoke', 'ws')).toBe(
      'ws://127.0.0.1:8765/gui/ws',
    );
  });
});
