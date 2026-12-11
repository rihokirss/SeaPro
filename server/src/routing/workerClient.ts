import { Worker } from 'node:worker_threads';
import type { BBox, RoutePlanRequest, RoutePlanResponse } from '@seapro/shared';
import type { RoutingInstrumentation, RoutingSnapshot } from './planner.js';

export interface RoutingJob {
  request: RoutePlanRequest;
  bbox: BBox;
  layers: RoutingSnapshot;
  timeoutMs: number;
  measure: boolean;
}

export type RoutingJobResult =
  | { response: RoutePlanResponse; phases: Parameters<RoutingInstrumentation['phase']>[] }
  | { error: { name: string; message: string; sourceIds?: string[] } };

// The API bounds active requests. Idle workers retain only module caches and
// their immutable file-backed graph; aborted jobs are terminated immediately.
const idle = new Map<Worker, NodeJS.Timeout>();

function acquireWorker(): Worker {
  const available = idle.entries().next().value;
  if (available) {
    const [worker, timer] = available;
    clearTimeout(timer);
    idle.delete(worker);
    worker.ref();
    return worker;
  }
  const source = import.meta.url.endsWith('.ts');
  const url = new URL(source ? './routingWorker.ts' : './routingWorker.js', import.meta.url);
  const worker = new Worker(url, { execArgv: source ? ['--import', 'tsx'] : [] });
  worker.on('exit', () => {
    clearTimeout(idle.get(worker));
    idle.delete(worker);
  });
  return worker;
}

export async function runRoutingWorker(
  request: RoutePlanRequest,
  bbox: BBox,
  layers: RoutingSnapshot,
  timeoutMs: number,
  signal: AbortSignal,
  instrumentation?: RoutingInstrumentation,
): Promise<RoutePlanResponse> {
  signal.throwIfAborted();
  const worker = acquireWorker();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', abort);
      worker.off('error', fail);
      worker.off('exit', exited);
      worker.off('message', done);
    };
    const fail = (error: unknown) => {
      cleanup();
      void worker.terminate();
      reject(error);
    };
    const abort = () => fail(signal.reason);
    const exited = (code: number) => fail(new Error(`Routing worker exited (${code})`));
    const done = (result: RoutingJobResult) => {
      cleanup();
      idle.set(worker, setTimeout(() => {
        idle.delete(worker);
        void worker.terminate();
      }, 60_000).unref());
      worker.unref();
      if ('error' in result) {
        reject(Object.assign(new Error(result.error.message), result.error));
        return;
      }
      for (const [phase, ms, meta] of result.phases) {
        instrumentation?.phase(phase === 'total' ? 'worker.total' : phase, ms, meta);
      }
      resolve(result.response);
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.once('exit', exited);
    worker.once('error', fail);
    worker.once('message', done);
    try {
      worker.postMessage({ request, bbox, layers, timeoutMs, measure: !!instrumentation } satisfies RoutingJob);
    } catch (error) {
      fail(error);
    }
  });
}
