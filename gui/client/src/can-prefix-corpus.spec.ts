import corpus from '../../../tests/can_log/corpus_prefix_match.json';
import { matchesJ1939Pgn, matchesRawCanId } from './can-j1939';

describe('shared CAN/J1939 3-rule prefix matching corpus', () => {
  it('matches all raw CAN ID cases identically to C++ and Python', () => {
    expect(corpus.raw_can_id_cases.length).toBeGreaterThan(0);
    for (const c of corpus.raw_can_id_cases) {
      expect(matchesRawCanId(c.can_id, c.extended, c.query), c.id).toBe(c.expect);
    }
  });

  it('matches all J1939 PGN cases identically to C++ and Python (with and without pgnHex)', () => {
    expect(corpus.j1939_pgn_cases.length).toBeGreaterThan(0);
    for (const c of corpus.j1939_pgn_cases) {
      expect(matchesJ1939Pgn(c.pgn, c.pgn_hex, c.query), `${c.id} (pgnHex)`).toBe(c.expect);
      expect(matchesJ1939Pgn(c.pgn, '', c.query), `${c.id} (fallback)`).toBe(c.expect);
    }
  });
});
