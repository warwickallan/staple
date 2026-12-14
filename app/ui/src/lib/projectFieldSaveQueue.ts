export type ProjectFieldSaveLifecycleState = "saving" | "saved" | "error";

export interface ProjectFieldSaveQueueOptions<TField extends string, TPayload, TResult> {
  save: (field: TField, payload: TPayload) => Promise<TResult>;
  onStateChange?: (field: TField, state: ProjectFieldSaveLifecycleState) => void;
  onBatchSuccess?: (field: TField, payload: TPayload, result: TResult) => void;
  onSettledSuccess?: (field: TField, payload: TPayload, result: TResult) => void;
}

interface PendingBatch<TPayload> {
  payload: TPayload;
  waiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }>;
}

interface FieldRunner<TPayload> {
  inFlight: boolean;
  pending: PendingBatch<TPayload> | null;
}

/**
 * Serializes field mutations per field so overlapping edits run one after
 * another, coalescing unstarted edits onto the latest intended payload and
 * deferring cache invalidation / settled callbacks until the queue drains.
 */
export function createProjectFieldSaveQueue<TField extends string, TPayload, TResult>(
  options: ProjectFieldSaveQueueOptions<TField, TPayload, TResult>,
) {
  const runners = new Map<TField, FieldRunner<TPayload>>();

  function getRunner(field: TField): FieldRunner<TPayload> {
    let runner = runners.get(field);
    if (!runner) {
      runner = { inFlight: false, pending: null };
      runners.set(field, runner);
    }
    return runner;
  }

  async function drain(field: TField, runner: FieldRunner<TPayload>) {
    runner.inFlight = true;
    try {
      while (runner.pending) {
        const batch = runner.pending;
        runner.pending = null;
        options.onStateChange?.(field, "saving");

        try {
          const result = await options.save(field, batch.payload);
          options.onBatchSuccess?.(field, batch.payload, result);
          if (!runner.pending) {
            options.onSettledSuccess?.(field, batch.payload, result);
            options.onStateChange?.(field, "saved");
          }
          for (const waiter of batch.waiters) waiter.resolve();
        } catch (error) {
          if (!runner.pending) {
            options.onStateChange?.(field, "error");
          }
          for (const waiter of batch.waiters) waiter.reject(error);
        }
      }
    } finally {
      runner.inFlight = false;
    }
  }

  function enqueue(field: TField, payload: TPayload): Promise<void> {
    const runner = getRunner(field);
    return new Promise<void>((resolve, reject) => {
      if (runner.pending) {
        runner.pending.payload = payload;
        runner.pending.waiters.push({ resolve, reject });
      } else {
        runner.pending = { payload, waiters: [{ resolve, reject }] };
      }

      options.onStateChange?.(field, "saving");

      if (!runner.inFlight) {
        void drain(field, runner);
      }
    });
  }

  function hasPending(field: TField): boolean {
    const runner = runners.get(field);
    return Boolean(runner?.inFlight || runner?.pending);
  }

  return { enqueue, hasPending };
}
