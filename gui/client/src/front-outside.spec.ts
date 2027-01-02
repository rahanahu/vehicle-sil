import { selectConnectChoice, stepConnectLink } from './front-outside';
import { ActionError, type ConnectTarget } from './front-types';
import { httpExample } from './testing/protocol-examples';
import {
  alreadyRunning,
  notRunning,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
  helloMsg,
} from './testing/front-harness';

describe('the front door: connecting outside', () => {
  const { event, open, running } = useFrontHarness();

  describe('connecting outside', () => {
    /** The answer of api/connections with `networks` as the launcher's list of that network. */
    const listed = (networks: unknown[], more: Record<string, unknown> = {}) => ({
      file: 'connect.yaml',
      network: 'ETH_EXT',
      exit_code: 0,
      connections: {
        vehicle_sil_connections: 1,
        result: 'listed',
        networks,
        findings: [],
        ...more,
      },
    });

    it('lists one network of the file when asked, as one list of every backend in the answer order', async () => {
      const rig = await open();
      const example = httpExample('connections');
      const list = rig.front.connections({ network: 'ETH_EXT' }, { file: 'connect.yaml' });
      const request = rig.http.expectOne('api/connections');
      expect(request.request).toMatchObject({
        method: 'POST',
        body: { file: 'connect.yaml', network: 'ETH_EXT' },
      });
      request.flush(example.response);
      const entries = await list;
      expect(entries[0]).toEqual({
        backend: 'packet',
        value: 'fake0',
        label: 'fake0',
        detail: 'up, connected; Fake Ethernet adapter with a device that answers',
        usable: true,
        reason: null,
      });
      expect(entries.at(-1)).toEqual({
        backend: 'tap',
        value: 'tap:lo',
        label: 'lo',
        detail: 'not Ethernet (link type 772), down',
        usable: false,
        reason: 'not Ethernet (link type 772)',
      });
      expect(entries.map((e) => e.backend)).toEqual([
        ...Array<string>(entries.length - 1).fill('packet'),
        'tap',
      ]);
    });

    it("gives a backend that cannot list as an entry with the launcher's sentence, not as a failure", async () => {
      const rig = await open();
      const list = rig.front.connections({ network: 'ETH_EXT' }, { file: 'connect.yaml' });
      rig.http.expectOne('api/connections').flush(
        listed(
          [
            {
              name: 'ETH_EXT',
              backend: 'packet',
              list: {
                backend: 'packet',
                targets: [
                  { value: 'eth0', label: 'eth0', detail: 'up', usable: true, reason: null },
                ],
                error: null,
              },
            },
            {
              name: 'ETH_EXT',
              backend: 'tap',
              list: {
                backend: null,
                targets: [],
                error: { code: 'tool-missing', message: 'no bridge.' },
              },
            },
            { name: 'ETH_EXT', backend: null, list: null },
          ],
          { result: 'incomplete' },
        ),
      );
      expect(await list).toEqual([
        {
          backend: 'packet',
          value: 'eth0',
          label: 'eth0',
          detail: 'up',
          usable: true,
          reason: null,
        },
        { backend: 'tap', error: 'no bridge.' },
      ]);
    });

    it('gives an error finding of a file that cannot be listed as an entry of its own', async () => {
      const rig = await open();
      const list = rig.front.connections({ network: 'ETH_EXT' }, { file: 'connect.yaml' });
      const answer = listed([], {
        findings: [
          { severity: 'error', code: 'yaml', message: 'connect.yaml: line 3 is not YAML.' },
          { severity: 'warning', code: 'w', message: 'only a warning.' },
        ],
      });
      rig.http.expectOne('api/connections').flush({ ...answer, exit_code: 1 });
      expect(await list).toEqual([{ backend: null, error: 'connect.yaml: line 3 is not YAML.' }]);
    });

    it("rejects with the server's code, and refuses without a file", async () => {
      const rig = await open();
      const list = rig.front
        .connections({ network: 'ETH_EXT' }, { file: 'connect.yaml' })
        .catch((e: unknown) => e as ActionError);
      rig.http
        .expectOne('api/connections')
        .flush(
          { error: { code: 'check-busy', message: 'a check is running.', detail: null } },
          { status: 503, statusText: 'Service Unavailable' },
        );
      expect(await list).toMatchObject({ code: 'check-busy', outcome: 'refused' });
      // The app example has no start-up file
      await expect(rig.front.connections({ network: 'ETH_EXT' })).rejects.toMatchObject({
        code: 'no-file',
      });
      rig.http.expectNone('api/connections');
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('checks the intent as a start would send it, and leaves a refusal out of the problem', async () => {
      const rig = await open();
      const example = httpExample('check-connect');
      const check = rig.front.check(
        { connect: { ETH_EXT: 'fake0' }, time_policy: 'free' },
        { file: 'connect.yaml' },
      );
      const request = rig.http.expectOne('api/check');
      expect(request.request.body).toEqual({
        file: 'connect.yaml',
        disable: [],
        connect: { ETH_EXT: 'fake0' },
        time_policy: 'free',
      });
      request.flush(example.response);
      const result = await check;
      expect(result.findings.map((f) => f.code)).toContain('outside-speed-set');
      expect(result.raw?.['time_lock']).toEqual({ locked: true, because: ['ETH_EXT'] });

      const refused = rig.front
        .check({ connect: { ETH_EXT: 'fake9' } }, { file: 'connect.yaml' })
        .catch((e: unknown) => e as ActionError);
      rig.http
        .expectOne('api/check')
        .flush(
          { error: { code: 'target-not-listed', message: 'list it again.', detail: null } },
          { status: 400, statusText: 'Bad Request' },
        );
      expect(await refused).toMatchObject({ code: 'target-not-listed', message: 'list it again.' });
      expect(rig.front.status.get().problem).toBeNull();
    });

    it('sends one check at a time, shares a check of the same intent, and drops a waiting check that every caller aborted', async () => {
      const rig = await open();
      const file = { file: 'connect.yaml' };
      const passed = httpExample('check-connect').response;
      const first = rig.front.check({ disable: ['A'], manual: ['M'] }, file);
      // The same intent and file, also with the fields in another order: the check on its way
      const same = rig.front.check({ manual: ['M'], disable: ['A'] }, file);
      expect(same).toBe(first);
      const going = rig.http.expectOne('api/check');
      // Another intent waits for the answer to the one on its way
      const aborts = new AbortController();
      const dropped = rig.front
        .check({ disable: ['B'] }, { ...file, signal: aborts.signal })
        .catch((e: unknown) => e);
      const kept = new AbortController();
      const next = rig.front.check({ disable: ['C'] }, { ...file, signal: kept.signal });
      const shared = rig.front.check({ disable: ['C'] }, file);
      expect(shared).toBe(next);
      kept.abort(); // another caller still wants it
      rig.http.expectNone('api/check');
      aborts.abort(new Error('changed'));
      going.flush(passed);
      await first;
      expect(await dropped).toMatchObject({ message: 'changed' });
      // The aborted check is not sent: the one after it is
      const sent = await vi.waitFor(() => rig.http.expectOne('api/check'));
      expect(sent.request.body).toEqual({ file: 'connect.yaml', disable: ['C'] });
      sent.flush(passed);
      await next;
      // An answered check is not shared: the same intent again is a new check
      void rig.front.check({ disable: ['A'] }, file);
      rig.http.expectOne('api/check').flush(passed);
      // A signal that has aborted already sends nothing
      const late = new AbortController();
      late.abort(new Error('late'));
      await expect(rig.front.check({}, { ...file, signal: late.signal })).rejects.toThrow('late');
      rig.http.expectNone('api/check');
    });

    it('sends the next check after a refused one, checks again afresh when asked, and sends no waiting check after close', async () => {
      const rig = await open();
      const file = { file: 'connect.yaml' };
      const passed = httpExample('check-connect').response;
      const busy = rig.front.check({ disable: ['A'] }, file).catch((e: unknown) => e);
      const going = rig.http.expectOne('api/check');
      // Asked again by the user: not the answer on its way (it may have read the file before it was fixed)
      const fresh = rig.front.check({ disable: ['A'] }, { ...file, fresh: true });
      // ... but a check that waits is shared
      expect(rig.front.check({ disable: ['A'] }, { ...file, fresh: true })).toBe(fresh);
      rig.http.expectNone('api/check');
      going.flush(
        { error: { code: 'check-busy', message: 'checks are waiting.', detail: null } },
        { status: 503, statusText: 'Service Unavailable' },
      );
      expect(await busy).toMatchObject({ code: 'check-busy' });
      // A refused check does not hold up the next one
      const again = await vi.waitFor(() => rig.http.expectOne('api/check'));
      expect(again.request.body).toEqual({ file: 'connect.yaml', disable: ['A'] });
      again.flush(passed);
      await fresh;
      // Closed while one is on its way: the one that waits is not sent
      const inFlight = rig.front.check({ disable: ['B'] }, file).catch((e: unknown) => e);
      const inFlightReq = rig.http.expectOne('api/check');
      const waiting = rig.front.check({ disable: ['C'] }, file).catch((e: unknown) => e);
      rig.front.close();
      expect(inFlightReq.request.signal?.aborted).toBe(true);
      expect(await inFlight).toMatchObject({ code: 'closed', outcome: 'unknown' });
      expect(await waiting).toMatchObject({ code: 'closed', outcome: 'refused' });
      await expect(rig.front.check({}, file)).rejects.toMatchObject({ code: 'closed' });
      rig.http.expectNone('api/check');
    });

    it('head check settles immediately as closed/unknown on unresponsive transport, and queued check aborts immediately while head is in flight', async () => {
      const rig = await open();
      const file = { file: 'connect.yaml' };
      const passed = httpExample('check-connect').response;

      // 1. Queued check with caller signal rejects immediately while checks[0] is still unanswered (0 sends)
      const head = rig.front.check({ disable: ['A'] }, file);
      const headReq = rig.http.expectOne('api/check');
      const queuedAc = new AbortController();
      const queued = rig.front
        .check({ disable: ['B'] }, { ...file, signal: queuedAc.signal })
        .catch((e: unknown) => e);
      queuedAc.abort(new Error('cancelled while waiting'));
      // Must settle BEFORE headReq is flushed!
      expect(await queued).toMatchObject({
        code: 'aborted',
        outcome: 'refused',
        message: 'cancelled while waiting',
      });
      headReq.flush(passed);
      await head;
      rig.http.expectNone('api/check');

      // 2. Head check (checks[0]) and describeAgain() settle immediately on front.close() even when transport never responds
      const stuckCheck = rig.front.check({ disable: ['D'] }, file);
      const stuckReq = rig.http.expectOne('api/check');
      expect(stuckReq.request.signal?.aborted).toBe(false);
      rig.front.close();
      expect(stuckReq.request.signal?.aborted).toBe(true);
      await expect(stuckCheck).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });

      const rig2 = await open();
      const stuckDescribe = rig2.front.describeAgain(file);
      const stuckDescribeReq = rig2.http.expectOne('api/describe');
      expect(stuckDescribeReq.request.signal?.aborted).toBe(false);
      rig2.front.close();
      expect(stuckDescribeReq.request.signal?.aborted).toBe(true);
      await expect(stuckDescribe).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });
    });

    it('deep-snapshots queued check() connect, params, and lists before deduplicating and dispatching', async () => {
      const rig = await open();
      const passed = httpExample('check-connect').response;

      // Keep one check in flight so subsequent check() calls queue behind it.
      const inFlight = rig.front.check({}, { file: 'a.yaml' });
      const inFlightReq = rig.http.expectOne('api/check');

      const eth = { virtual: 'tap:old' };
      const dual = { physical: 'eth0', virtual: 'tap:vsil0' };
      const emptyEth: { physical?: string; virtual?: string } = {};
      const protoEth = { physical: 'eth2', virtual: 'tap:proto0' };
      const protoKey = '__proto__';
      const disable = ['Aux'];
      const params: Record<string, string | number | boolean> = { gain: 1 };
      const connect = Object.fromEntries([
        ['CAN1', 'vcan0'],
        ['ETH', eth],
        ['ETH_DUAL', dual],
        ['ETH_EMPTY', emptyEth],
        [protoKey, protoEth],
      ]) as Record<string, string | { physical?: string; virtual?: string }>;

      const callerB = rig.front.check({ connect, disable, params }, { file: 'b.yaml' });

      // Caller B mutates nested Ethernet objects, outer connect map, params, and disable while queued.
      eth.virtual = 'tap:new';
      dual.physical = 'eth1';
      dual.virtual = 'tap:vsil1';
      emptyEth.physical = 'eth9';
      protoEth.physical = 'eth3';
      connect['CAN1'] = 'vcan1';
      connect['ETH_LATE'] = { virtual: 'tap:late' };
      disable.push('Extra');
      params['gain'] = 99;

      // Caller C asks for the exact original snapshot and coalesces with queued caller B.
      const callerCConnect = Object.fromEntries([
        ['CAN1', 'vcan0'],
        ['ETH', { virtual: 'tap:old' }],
        ['ETH_DUAL', { physical: 'eth0', virtual: 'tap:vsil0' }],
        ['ETH_EMPTY', {}],
        [protoKey, { physical: 'eth2', virtual: 'tap:proto0' }],
      ]) as Record<string, string | { physical?: string; virtual?: string }>;
      const callerC = rig.front.check(
        { connect: callerCConnect, disable: ['Aux'], params: { gain: 1 } },
        { file: 'b.yaml' },
      );

      // Caller D asks for the mutated value and must NOT coalesce with caller B/C.
      const callerD = rig.front.check(
        { connect: { ETH: { virtual: 'tap:new' } } },
        { file: 'b.yaml' },
      );

      inFlightReq.flush(passed);
      await inFlight;

      const queuedReq = await vi.waitFor(() => rig.http.expectOne('api/check'));
      const queuedBody = queuedReq.request.body as {
        file: string;
        disable: string[];
        params: Record<string, unknown>;
        connect: Record<string, unknown>;
      };
      expect(queuedBody.file).toBe('b.yaml');
      expect(queuedBody.disable).toEqual(['Aux']);
      expect(queuedBody.params).toEqual({ gain: 1 });
      expect(Object.entries(queuedBody.connect)).toEqual([
        ['CAN1', 'vcan0'],
        ['ETH', { virtual: 'tap:old' }],
        ['ETH_DUAL', { physical: 'eth0', virtual: 'tap:vsil0' }],
        ['ETH_EMPTY', {}],
        [protoKey, { physical: 'eth2', virtual: 'tap:proto0' }],
      ]);
      expect('physical' in (queuedBody.connect['ETH'] as object)).toBe(false);
      expect(Object.getPrototypeOf(queuedBody.connect)).toBe(Object.prototype);

      queuedReq.flush(passed);
      const [resB, resC] = await Promise.all([callerB, callerC]);
      expect(resB.result).toBe('passed');
      expect(resC.result).toBe('passed');
      expect(resB).toBe(resC);

      const reqD = await vi.waitFor(() => rig.http.expectOne('api/check'));
      expect(reqD.request.body).toEqual({
        file: 'b.yaml',
        disable: [],
        connect: { ETH: { virtual: 'tap:new' } },
      });
      reqD.flush(passed);
      expect((await callerD).result).toBe('passed');
      rig.http.expectNone('api/check');
    });

    it('preserves inherited Intent getters (read once) on check() and start()', async () => {
      const rig = await open();
      const passed = httpExample('check-connect').response;
      let connectReads = 0;
      let disableReads = 0;
      let paramsReads = 0;
      const eth = { virtual: 'tap:old' };
      const disable = ['Aux'];
      const params = { gain: 2 };
      class Settings {
        get connect() {
          connectReads += 1;
          return { ETH: eth };
        }
        get disable() {
          disableReads += 1;
          return disable;
        }
        get params() {
          paramsReads += 1;
          return params;
        }
      }
      const settings = new Settings();

      // Queue behind an in-flight check, then mutate returned references before dispatch.
      const head = rig.front.check({}, { file: 'head.yaml' });
      const headReq = rig.http.expectOne('api/check');
      const queued = rig.front.check(settings, { file: 'b.yaml' });
      expect(connectReads).toBe(1);
      expect(disableReads).toBe(1);
      expect(paramsReads).toBe(1);
      eth.virtual = 'tap:mutated';
      disable.push('Extra');
      params.gain = 99;

      headReq.flush(passed);
      await head;
      const req = await vi.waitFor(() => rig.http.expectOne('api/check'));
      expect(req.request.body).toEqual({
        file: 'b.yaml',
        disable: ['Aux'],
        params: { gain: 2 },
        connect: { ETH: { virtual: 'tap:old' } },
      });
      req.flush(passed);
      expect((await queued).result).toBe('passed');
      expect(connectReads).toBe(1);
      expect(disableReads).toBe(1);
      expect(paramsReads).toBe(1);
    });

    it('refuses to check an intent with a field it does not know, without sending', async () => {
      const rig = await open();
      const misspelt = { conect: { ETH_EXT: 'fake0' } } as unknown as Parameters<
        typeof rig.front.check
      >[0];
      await expect(rig.front.check(misspelt, { file: 'connect.yaml' })).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
      rig.http.expectNone('api/check');
      expect(rig.front.status.get().problem).toBeNull();
    });

    describe('the text of a configuration file', () => {
      const example = async (name: string) => httpExample(name).response;

      it('reads the saved text, the start-up file by default, and leaves a refusal out of the problem', async () => {
        const rig = await open();
        const config = await example('config');
        const read = rig.front.readConfig({ file: 'connect.yaml' });
        const sent = rig.http.expectOne('api/config?file=connect.yaml');
        sent.flush(config);
        expect(await read).toMatchObject({ text: expect.any(String), stamp: expect.any(String) });
        // The app example has no start-up file
        await expect(rig.front.readConfig()).rejects.toMatchObject({ code: 'no-file' });
        rig.http.expectNone('api/config?file=connect.yaml');
        const refused = rig.front
          .readConfig({ file: 'x.yaml' })
          .catch((e: unknown) => e as ActionError);
        rig.http
          .expectOne('api/config?file=x.yaml')
          .flush(
            { error: { code: 'config-too-large', message: 'too large.', detail: null } },
            { status: 413, statusText: 'Payload Too Large' },
          );
        expect(await refused).toMatchObject({ code: 'config-too-large', outcome: 'refused' });
        expect(rig.front.status.get().problem).toBeNull();
      });

      it('saves a text with its stamp, the start-up file by default, and leaves a refusal out of the problem', async () => {
        const rig = await open();
        const saving = rig.front.saveConfig({
          file: 'simulation.yaml',
          text: 'vehicle_sil_simulation: 2\r\n',
          stamp: 'a'.repeat(64),
        });
        const sent = rig.http.expectOne('api/config');
        expect(sent.request.method).toBe('POST');
        expect(sent.request.body).toEqual({
          file: 'simulation.yaml',
          text: 'vehicle_sil_simulation: 2\r\n',
          stamp: 'a'.repeat(64),
        });
        const saved = await example('save-config');
        sent.flush(saved);
        expect(await saving).toEqual(saved);
        // A new file: stamp null is sent as it is
        const making = rig.front.saveConfig({ file: 'new.yaml', text: '', stamp: null });
        const create = rig.http.expectOne('api/config');
        expect(create.request.body).toEqual({ file: 'new.yaml', text: '', stamp: null });
        create.flush({ file: 'new.yaml', stamp: 'b'.repeat(64) });
        expect(await making).toEqual({ file: 'new.yaml', stamp: 'b'.repeat(64) });
        // The app example has no start-up file
        await expect(rig.front.saveConfig({ text: '', stamp: null })).rejects.toMatchObject({
          code: 'no-file',
        });
        rig.http.expectNone('api/config');
        // The server's refusal, with the launcher's findings
        const refusal = httpExample('error-commands-changed');
        const refused = rig.front
          .saveConfig({ file: 'simulation.yaml', text: 'x', stamp: 'a'.repeat(64) })
          .then(
            () => null,
            (e: unknown) => e as ActionError,
          );
        rig.http
          .expectOne('api/config')
          .flush(refusal.response, { status: refusal.status, statusText: 'Forbidden' });
        const error = await refused;
        expect(error).toMatchObject({ code: 'commands-changed', outcome: 'refused' });
        expect(error?.findings.map((f) => f.code)).toEqual(['commands-changed']);
        expect(rig.front.status.get().problem).toBeNull();
      });

      it("carries the server's allowed.save, with its caution, in controls.save", async () => {
        const rig = await open();
        const caution = {
          code: 'command-changes-allowed',
          message: 'the GUI server was started with --allow-command-changes',
        };
        const hello = (save: object) =>
          helloMsg({
            version: '0.7.0',
            allowed: { ...serverAllowed(1, startOk, notRunning), save },
          });
        await rig.deliver(hello({ ...startOk, caution }), {
          type: 'synced',
          run_id: null,
          last_seq: null,
        });
        expect(rig.front.controls.get().save).toEqual({ ok: true, reason: null, caution });
        const disabled = {
          ok: false,
          reason: 'save-disabled',
          message: 'the GUI server was started with --no-save',
          caution: null,
        };
        await rig.deliver({
          type: 'allowed',
          run_id: null,
          allowed: { ...serverAllowed(2, startOk, notRunning), save: disabled },
        });
        expect(rig.front.controls.get().save).toEqual({
          ok: false,
          reason: { code: 'save-disabled', message: disabled.message },
          caution: null,
        });
      });

      it('checks a text with the text in the body, and refuses a field that a text does not take', async () => {
        const rig = await open();
        const check = rig.front.check(
          { variant: 'v', strict: true, vehicle_sil_run_request: 1 },
          { file: 'connect.yaml', text: 'vehicle_sil_simulation: 2\n' },
        );
        const request = rig.http.expectOne('api/check');
        expect(request.request.body).toEqual({
          file: 'connect.yaml',
          text: 'vehicle_sil_simulation: 2\n',
          vehicle_sil_run_request: 1,
          variant: 'v',
          strict: true,
        });
        request.flush(await example('check-text'));
        expect((await check).findings).toBeDefined();
        // The types refuse this; plain JavaScript can still send it
        const wrong = { disable: ['A'] } as unknown as { variant?: string };
        await expect(
          rig.front.check(wrong, { file: 'connect.yaml', text: '' }),
        ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });
        rig.http.expectNone('api/check');
      });

      it('does not share a check of a text with the check of the page, in either order', async () => {
        const rig = await open();
        const file = { file: 'connect.yaml' };
        const passed = await example('check-connect');
        const page = rig.front.check({}, file);
        const going = rig.http.expectOne('api/check');
        const text = rig.front.check({}, { ...file, text: 'a: 1\n' });
        const again = rig.front.check({}, { ...file, text: 'a: 1\n' });
        expect(text).not.toBe(page);
        expect(again).not.toBe(text);
        // The page's check asked while the texts wait is its own, not theirs
        const pageAfter = rig.front.check({}, { ...file, fresh: true });
        expect(pageAfter).not.toBe(text);
        expect(rig.front.check({}, { ...file, fresh: true })).toBe(pageAfter);
        rig.http.expectNone('api/check');
        going.flush(passed);
        await page;
        const second = await vi.waitFor(() => rig.http.expectOne('api/check'));
        expect(second.request.body).toMatchObject({ text: 'a: 1\n' });
        second.flush(await example('check-text'));
        await text;
        const third = await vi.waitFor(() => rig.http.expectOne('api/check'));
        expect(third.request.body).toMatchObject({ text: 'a: 1\n' });
        third.flush(await example('check-text'));
        await again;
        const last = await vi.waitFor(() => rig.http.expectOne('api/check'));
        expect(last.request.body).toEqual({ file: 'connect.yaml', disable: [] });
        last.flush(passed);
        await pageAfter;
      });

      it("keeps the failure of a check of a text out of the problem, with the server's code", async () => {
        const rig = await open();
        const failed = rig.front
          .check({}, { file: 'connect.yaml', text: 'x' })
          .catch((e: unknown) => e as ActionError);
        rig.http
          .expectOne('api/check')
          .flush(
            { error: { code: 'text-too-large', message: 'shorten it.', detail: null } },
            { status: 413, statusText: 'Payload Too Large' },
          );
        expect(await failed).toMatchObject({ code: 'text-too-large', message: 'shorten it.' });
        expect(rig.front.status.get().problem).toBeNull();
      });

      it('describes again the saved file in the line, shares only a describe of the same file and variant, and keeps its failure out of the problem', async () => {
        const rig = await open();
        const file = { file: 'connect.yaml' };
        const page = rig.front.check({}, file);
        const going = rig.http.expectOne('api/check');
        // The line is not empty: these two wait behind the page check
        const described = rig.front.describeAgain({ ...file, variant: 'v' });
        const again = rig.front.describeAgain({ ...file, variant: 'v' });
        const other = rig.front.describeAgain({ ...file, variant: 'w' });
        const plain = rig.front.describeAgain(file);
        expect(again).toBe(described);
        expect(other).not.toBe(described);
        expect(plain).not.toBe(described);
        rig.http.expectNone('api/describe');
        // A page check is not a describe, and neither is a check of a text
        const freshCheck = rig.front.check({}, { ...file, fresh: true });
        freshCheck.catch(() => undefined);
        expect(freshCheck).not.toBe(described);
        going.flush(await example('check-connect'));
        await page;
        const sent = await vi.waitFor(() => rig.http.expectOne('api/describe'));
        expect(sent.request.body).toEqual({ file: 'connect.yaml', variant: 'v' });
        sent.flush(await example('describe'));
        expect((await described).findings).toBeDefined();
        const next = await vi.waitFor(() => rig.http.expectOne('api/describe'));
        expect(next.request.body).toEqual({ file: 'connect.yaml', variant: 'w' });
        // The server refuses: the failure is the caller's, with the server's code
        const failed = other.catch((e: unknown) => e as ActionError);
        next.flush(
          { error: { code: 'check-busy', message: 'checks are waiting.', detail: null } },
          { status: 503, statusText: 'Service Unavailable' },
        );
        expect(await failed).toMatchObject({ code: 'check-busy', outcome: 'refused' });
        expect(rig.front.status.get().problem).toBeNull();
        await expect(rig.front.describeAgain()).rejects.toMatchObject({ code: 'no-file' });
        // Closed while one waits: it is not sent
        const waiting = plain.catch((e: unknown) => e as ActionError);
        rig.front.close();
        expect(await waiting).toMatchObject({ code: 'closed' });
      });
    });

    const row = (more: Record<string, unknown> = {}) => ({
      network: 'ETH_EXT',
      target: 'fake0',
      participant: 'bridge.ETH_EXT',
      link: 'up',
      bus: null,
      nothing_received: false,
      condition: 'ok',
      reasons: [],
      ...more,
    });
    const counts = (network: string, to: number, from: number) => ({
      event: 'outside',
      t_ms: 1,
      network,
      to_outside: to,
      from_outside: from,
    });

    it('shows the rows of the state with the counts of the outside events, while the run goes', async () => {
      const rig = await running(stateEvent(1, { outside: [row()] }));
      expect(rig.front.outside.get()).toEqual([
        {
          network: 'ETH_EXT',
          target: 'fake0',
          participant: 'bridge.ETH_EXT',
          link: 'up',
          bus: null,
          condition: 'ok',
          reasons: [],
          nothing_received: false,
          to_outside: null,
          from_outside: null,
        },
      ]);
      await rig.deliver(event(counts('ETH_EXT', 5, 2)), event(counts('ETH_EXT', 9, 4)));
      expect(rig.front.outside.get()[0]).toMatchObject({ to_outside: 9, from_outside: 4 });
      await rig.deliver(
        event(
          stateEvent(2, {
            outside: [row({ link: 'down', condition: 'interrupted', reasons: ['link-down'] })],
          }),
        ),
      );
      expect(rig.front.outside.get()[0]).toMatchObject({
        condition: 'interrupted',
        reasons: ['link-down'],
        to_outside: 9,
      });
      // The launcher has ended: no row
      await rig.deliver({
        type: 'session',
        session: summary({
          state: 'ended',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
        }),
      });
      expect(rig.front.outside.get()).toEqual([]);
    });

    it('starts again with no counts in the next run', async () => {
      const rig = await running(stateEvent(1, { outside: [row()] }));
      await rig.deliver(event(counts('ETH_EXT', 5, 2)));
      await rig.deliver({ type: 'session', session: summary({}, 2) });
      expect(rig.front.outside.get()).toEqual([]);
      await rig.deliver(event(stateEvent(3, { outside: [row()] }), 2));
      expect(rig.front.outside.get()[0]).toMatchObject({ to_outside: null, from_outside: null });
    });

    it('reads the rows from the summary of a page that joins a run on its way', async () => {
      const rig = await open();
      await rig.deliver(
        helloMsg({
          session: summary({ launcher_state: { ...stateEvent(4, { outside: [row()] }), seq: 14 } }),
          allowed: serverAllowed(3, alreadyRunning),
        }),
        { type: 'synced', run_id: '1', last_seq: 40 },
      );
      expect(rig.front.outside.get().map((o) => o.network)).toEqual(['ETH_EXT']);
    });

    it('reverts unlisted, ambiguous, unusable, or unverified-XL choices in selectConnectChoice while keeping valid XL and non-XL choices', () => {
      const xl10: ConnectTarget = {
        backend: 'xl',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'SN 10',
        usable: true,
        reason: null,
        xl: { target: 'virtual', number: 1, expect_xl: [100, 0, 10, 0] },
      };
      const xlBusy: ConnectTarget = { ...xl10, usable: false, reason: 'in use' };
      const xlUnverified: ConnectTarget = {
        backend: 'xl',
        value: 'virtual:2',
        label: 'virtual:2',
        detail: 'corrupt',
        usable: true,
        reason: null,
      };
      const nonXlUsable: ConnectTarget = {
        backend: 'packet',
        value: 'virtual:1',
        label: 'virtual:1',
        detail: 'up',
        usable: true,
        reason: null,
      };
      const nonXlUnusable: ConnectTarget = {
        backend: 'tap',
        value: 'tap:lo',
        label: 'tap:lo',
        detail: '',
        usable: false,
        reason: 'not Ethernet',
      };

      expect(selectConnectChoice('none', undefined)).toEqual({ target: 'none', expect_xl: null });
      expect(selectConnectChoice('', undefined)).toEqual({ target: 'none', expect_xl: null });
      expect(selectConnectChoice('virtual:2', undefined)).toEqual({
        revert: "'virtual:2' is not in the list of this computer: back to SIL Kit only",
      });
      expect(selectConnectChoice('virtual:2', xl10)).toEqual({
        revert: "'virtual:2' is not in the list of this computer: back to SIL Kit only",
      });
      expect(selectConnectChoice('virtual:1', undefined, { ambiguous: true })).toEqual({
        revert: "'virtual:1' is ambiguous in the list of this computer: back to SIL Kit only",
      });
      expect(selectConnectChoice('virtual:1', xlBusy)).toEqual({
        revert: "'virtual:1' cannot be used (in use): back to SIL Kit only",
      });
      expect(selectConnectChoice('tap:lo', nonXlUnusable)).toEqual({
        revert: "'tap:lo' cannot be used (not Ethernet): back to SIL Kit only",
      });
      expect(selectConnectChoice('virtual:2', xlUnverified)).toEqual({
        revert: "'virtual:2' has no verified Vector XL channel identity: back to SIL Kit only",
      });
      expect(selectConnectChoice('virtual:1', xl10)).toEqual({
        target: 'virtual:1',
        expect_xl: [100, 0, 10, 0],
      });
      expect(selectConnectChoice('virtual:1', nonXlUsable)).toEqual({
        target: 'virtual:1',
        expect_xl: null,
      });
    });

    it('preserves initial connecting -> online while invalidating reconnects and server instance changes in stepConnectLink', () => {
      // Initial connecting -> connecting -> online does not invalidate startup listing.
      let cursor = {
        link: 'connecting' as const,
        instance: null as string | null,
        initialConnecting: true,
      };
      let step = stepConnectLink(cursor, { link: 'connecting', instance: null });
      expect(step.invalidate).toBe(false);
      expect(step.cursor.initialConnecting).toBe(true);

      step = stepConnectLink(step.cursor, { link: 'online', instance: 'inst-A' });
      expect(step.invalidate).toBe(false);
      expect(step.cursor).toEqual({ link: 'online', instance: 'inst-A', initialConnecting: false });

      // Normal online status update on same instance does not invalidate.
      step = stepConnectLink(step.cursor, { link: 'online', instance: 'inst-A' });
      expect(step.invalidate).toBe(false);

      // Subsequent online -> connecting -> online (reconnect) invalidates on both transitions.
      step = stepConnectLink(step.cursor, { link: 'connecting', instance: 'inst-A' });
      expect(step.invalidate).toBe(true);
      expect(step.cursor.initialConnecting).toBe(false);
      step = stepConnectLink(step.cursor, { link: 'online', instance: 'inst-A' });
      expect(step.invalidate).toBe(true);

      // Online inst-A -> null -> inst-B detects instance switch across null target.
      step = stepConnectLink(step.cursor, { link: 'online', instance: null });
      expect(step.invalidate).toBe(false);
      expect(step.cursor.instance).toBe('inst-A');
      step = stepConnectLink(step.cursor, { link: 'online', instance: 'inst-B' });
      expect(step.invalidate).toBe(true);
      expect(step.cursor.instance).toBe('inst-B');

      // Initial connecting -> offline -> connecting -> online invalidates throughout recovery.
      cursor = { link: 'connecting', instance: null, initialConnecting: true };
      step = stepConnectLink(cursor, { link: 'offline', instance: null });
      expect(step.invalidate).toBe(true);
      expect(step.cursor.initialConnecting).toBe(false);
      step = stepConnectLink(step.cursor, { link: 'connecting', instance: null });
      expect(step.invalidate).toBe(true);
      step = stepConnectLink(step.cursor, { link: 'online', instance: null });
      expect(step.invalidate).toBe(true);

      // Initial connecting with an instance switch invalidates immediately.
      cursor = { link: 'connecting', instance: 'inst-A', initialConnecting: true };
      step = stepConnectLink(cursor, { link: 'connecting', instance: 'inst-B' });
      expect(step.invalidate).toBe(true);
      expect(step.cursor).toEqual({
        link: 'connecting',
        instance: 'inst-B',
        initialConnecting: false,
      });
    });
  });
});
