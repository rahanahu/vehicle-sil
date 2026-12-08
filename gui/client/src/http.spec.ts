import { HttpError } from './http';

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
