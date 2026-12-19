import { actionError } from './front-actions';
import { getLowClient, isFrontClosed } from './front-low';
import { ActionError, type Front } from './front-types';
import { HttpError } from './http';
import type {
  CanCodecDecodeBatchRequest,
  CanCodecDecodeBatchResponse,
  CanExportCreateRequest,
  CanExportCreateResponse,
  CanRequestOptions,
} from './protocol';

/**
 * Exports a completed run's saved `.canlog` recording to a staged Vector ASC file (`POST api/runs/{run_id}/can/exports`),
 * returning the sanitized report and download paths. Failures reject with `ActionError` and do not write to `status.problem`.
 */
export function exportCan(
  front: Front,
  runId: string,
  request?: CanExportCreateRequest,
  options?: CanRequestOptions,
): Promise<CanExportCreateResponse> {
  let low;
  try {
    low = getLowClient(front);
  } catch (error) {
    return Promise.reject(error);
  }
  if (isFrontClosed(front)) {
    return Promise.reject(
      new ActionError('closed', 'the client was closed before the CAN export was sent', 'refused'),
    );
  }
  // Nothing has been sent yet: the server cannot have acted on it
  if (options?.signal?.aborted) {
    return Promise.reject(
      new ActionError('aborted', 'the CAN export request was aborted', 'refused'),
    );
  }
  return low.createCanExport(runId, request, options).catch((error: unknown) => {
    if (
      error instanceof HttpError &&
      error.status === 0 &&
      !error.timedOut &&
      options?.signal?.aborted
    ) {
      throw new ActionError('aborted', 'the CAN export request was aborted', 'unknown');
    }
    throw actionError(error);
  });
}

/**
 * Statelessly decodes a batch of Raw CAN frame rows and/or reconstructed J1939 message rows in input order
 * (`POST api/can-codecs/decode-batch`, up to `MAX_CAN_CODEC_DECODE_BATCH_ITEMS` = 2,000 items).
 * Failures reject with `ActionError` and do not write to `status.problem`.
 */
export function decodeCanBatch(
  front: Front,
  request: CanCodecDecodeBatchRequest,
  options?: CanRequestOptions,
): Promise<CanCodecDecodeBatchResponse> {
  let low;
  try {
    low = getLowClient(front);
  } catch (error) {
    return Promise.reject(error);
  }
  if (isFrontClosed(front)) {
    return Promise.reject(
      new ActionError(
        'closed',
        'the client was closed before the CAN batch decode was sent',
        'refused',
      ),
    );
  }
  // Nothing has been sent yet: the server cannot have acted on it
  if (options?.signal?.aborted) {
    return Promise.reject(
      new ActionError('aborted', 'the CAN batch decode request was aborted', 'refused'),
    );
  }
  return low.decodeCanBatch(request, options).catch((error: unknown) => {
    if (
      error instanceof HttpError &&
      error.status === 0 &&
      !error.timedOut &&
      options?.signal?.aborted
    ) {
      throw new ActionError('aborted', 'the CAN batch decode request was aborted', 'unknown');
    }
    throw actionError(error);
  });
}
