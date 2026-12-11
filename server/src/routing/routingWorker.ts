import { parentPort } from 'node:worker_threads';
import { completeRoutingSnapshot, planRoute, RoutingDataUnavailableError, type RoutingInstrumentation } from './planner.js';
import type { RoutingJob, RoutingJobResult } from './workerClient.js';

parentPort!.on('message', async (job: RoutingJob) => {
  let result: RoutingJobResult;
  try {
    const started = performance.now();
    const snapshot = job.layers.preparedGraph === undefined
      ? await completeRoutingSnapshot(job.layers) : job.layers;
    const phases: Parameters<RoutingInstrumentation['phase']>[] = [];
    if (job.measure) phases.push(['snapshot.prepared_graph', performance.now() - started]);
    const response = await planRoute(job.request, {
      bbox: job.bbox, snapshot, timeoutMs: job.timeoutMs,
      instrumentation: job.measure ? { phase: (...args) => phases.push(args) } : undefined,
    });
    result = { response, phases };
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    result = { error: { name: error.name, message: error.message,
      ...(error instanceof RoutingDataUnavailableError ? { sourceIds: error.sourceIds } : {}) } };
  }
  parentPort!.postMessage(result);
});
