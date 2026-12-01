import { type BenchmarkInput, runBenchmark } from '../engine/benchmark';

export type WorkerRequest = { id: number; runs: BenchmarkInput[] };
export type WorkerResponse =
  | { id: number; type: 'progress'; share: number }
  | { id: number; type: 'done'; results: ReturnType<typeof runBenchmark>[] }
  | { id: number; type: 'error'; message: string };

/**
 * Runs benchmarks off the main thread: the engine has no DOM dependencies, so the same code that
 * drives the visible city can measure a few minutes of another one without freezing the page.
 */
self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const { id, runs } = e.data;
  try {
    const results = runs.map((run, k) =>
      runBenchmark(run, (share) => (self as unknown as Worker).postMessage({ id, type: 'progress', share: (k + share) / runs.length } satisfies WorkerResponse)),
    );
    (self as unknown as Worker).postMessage({ id, type: 'done', results } satisfies WorkerResponse);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, type: 'error', message: err instanceof Error ? err.message : String(err) } satisfies WorkerResponse);
  }
};
