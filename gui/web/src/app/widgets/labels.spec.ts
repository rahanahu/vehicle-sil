import { conditionText } from './labels';

describe('variable condition text', () => {
  it('distinguishes stop-point confirmation from a reported read failure', () => {
    const stale = {
      kind: 'stale',
      why: 'reading',
      reading: { value: 30, sampleMs: 500, simMs: 500, paused: true },
    } as const;
    expect(conditionText({ ...stale, awaitingStopPoint: true })).toEqual({
      mark: '…',
      text: '停止時点の値を取得しています',
    });
    expect(conditionText(stale)).toEqual({ mark: '⚠', text: '古い値: 値を読めていません' });
  });
});
