import { clientPartsOf, type GuiClient } from './client';
import type { RunInputPin } from './front-types';
import { createRunInputLifetime } from './run-input-lifetime';
import { array, boolean, field, nullable, object, record, type Reader } from './protocol/read';
import { nonEmptyString, positiveInteger } from './protocol/server-common';

export interface DiagnosticDefinition {
  definition_id: string;
  file: string;
  sha256: string;
  saved: boolean;
  peer: string | null;
}
export interface DiagnosticPreparation {
  peer: string;
  selection_id: string;
  ports: Record<string, string[]>;
}
export interface DiagnosticTarget {
  peer: string;
  connection_id: number;
  incarnation: string;
}

const definition: Reader<DiagnosticDefinition> = (value, path) => {
  const f = object(value, path);
  return {
    definition_id: field(f, path, 'definition_id', nonEmptyString),
    file: field(f, path, 'file', nonEmptyString),
    sha256: field(f, path, 'sha256', nonEmptyString),
    saved: field(f, path, 'saved', boolean),
    peer: field(f, path, 'peer', nullable(nonEmptyString)),
  };
};
const preparation: Reader<DiagnosticPreparation> = (value, path) => {
  const f = object(value, path);
  return {
    peer: field(f, path, 'peer', nonEmptyString),
    selection_id: field(f, path, 'selection_id', nonEmptyString),
    ports: field(f, path, 'ports', record(array(nonEmptyString))),
  };
};
const participant: Reader<DiagnosticTarget> = (value, path) => {
  const f = object(value, path);
  return {
    peer: field(f, path, 'peer', nonEmptyString),
    connection_id: field(f, path, 'connection_id', positiveInteger),
    incarnation: field(f, path, 'incarnation', nonEmptyString),
  };
};

/** Never retarget a selection or replay a request after a run change or reconnect. */
export function diagnosticPeers(client: GuiClient, pin: RunInputPin) {
  const parts = clientPartsOf(client);
  const lifetime = createRunInputLifetime(client);
  function send<T>(operation: string, body: object, read: Reader<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const target = pin.target;
      if (!parts || !target || !pin.ready || !lifetime.isCurrent(pin))
        throw new Error('Run changed');
      const path = 'api/runs/' + encodeURIComponent(target.run_id) + '/peers/' + operation;
      parts.http(
        { method: 'POST', path, timeoutMs: 65000, body: { ...body, instance: target.instance } },
        (outcome) => {
          if (!outcome.ok) {
            reject(outcome.error);
            return;
          }
          try {
            const f = object(outcome.body, path);
            if (
              !lifetime.isCurrent(pin) ||
              f['instance'] !== target.instance ||
              f['run_id'] !== target.run_id
            )
              throw new Error('Run changed');
            resolve(read(f, path));
          } catch (error) {
            reject(error);
          }
        },
      );
    });
  }
  return {
    definitions: () =>
      send('definitions', {}, (value, path) =>
        field(object(value, path), path, 'definitions', array(definition)),
      ),
    prepare: ({ definition_id, sha256 }: DiagnosticDefinition) =>
      send('prepare', { definition_id, sha256 }, preparation),
    attach: (selection_id: string, assignments: Record<string, string>) =>
      send('attach', { selection_id, assignments: { ...assignments } }, participant),
    stop: ({ peer, connection_id, incarnation }: DiagnosticTarget) =>
      send('stop', { target: { peer, connection_id, incarnation } }, participant),
  };
}
