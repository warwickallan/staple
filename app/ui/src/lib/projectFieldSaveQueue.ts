export type ProjectFieldSaveLifecycleState = "saving" | "saved" | "error";

export interface ProjectFieldSaveQueueOptions<
  TField extends string,
  TPayload,
  TResult,
  TProjectId extends string = string,
> {
  save: (projectId: TProjectId, field: TField, payload: TPayload) => Promise<TResult>;
  onStateChange?: (projectId: TProjectId, field: TField, state: ProjectFieldSaveLifecycleState) => void;
  onBatchSuccess?: (projectId: TProjectId, field: TField, payload: TPayload, result: TResult) => void;
  onSettledSuccess?: (projectId: TProjectId, field: TField, payload: TPayload, result: TResult) => void;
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
 * Serializes field mutations per `(projectId, field)` so overlapping edits on
 * the same project field run one after another, coalescing unstarted edits onto
 * the latest intended payload and deferring cache invalidation / settled
 * callbacks until that project field's queue drains, without colliding across
 * different projects.
 */
export function createProjectFieldSaveQueue<
  TField extends string,
  TPayload,
  TResult,
  TProjectId extends string = string,
>(
  options: ProjectFieldSaveQueueOptions<TField, TPayload, TResult, TProjectId>,
) {
  const runners = new Map<TProjectId, Map<TField, FieldRunner<TPayload>>>();

  function getRunner(projectId: TProjectId, field: TField): FieldRunner<TPayload> {
    let projectRunners = runners.get(projectId);
    if (!projectRunners) {
      projectRunners = new Map<TField, FieldRunner<TPayload>>();
      runners.set(projectId, projectRunners);
    }
    let runner = projectRunners.get(field);
    if (!runner) {
      runner = { inFlight: false, pending: null };
      projectRunners.set(field, runner);
    }
    return runner;
  }

  async function drain(projectId: TProjectId, field: TField, runner: FieldRunner<TPayload>) {
    runner.inFlight = true;
    try {
      while (runner.pending) {
        const batch = runner.pending;
        runner.pending = null;
        options.onStateChange?.(projectId, field, "saving");

        try {
          const result = await options.save(projectId, field, batch.payload);
          options.onBatchSuccess?.(projectId, field, batch.payload, result);
          if (!runner.pending) {
            options.onSettledSuccess?.(projectId, field, batch.payload, result);
            options.onStateChange?.(projectId, field, "saved");
          }
          for (const waiter of batch.waiters) waiter.resolve();
        } catch (error) {
          if (!runner.pending) {
            options.onStateChange?.(projectId, field, "error");
          }
          for (const waiter of batch.waiters) waiter.reject(error);
        }
      }
    } finally {
      runner.inFlight = false;
      if (!runner.pending) {
        const projectRunners = runners.get(projectId);
        if (projectRunners?.get(field) === runner) {
          projectRunners.delete(field);
          if (projectRunners.size === 0) {
            runners.delete(projectId);
          }
        }
      }
    }
  }

  function enqueue(projectId: TProjectId, field: TField, payload: TPayload): Promise<void> {
    const runner = getRunner(projectId, field);
    return new Promise<void>((resolve, reject) => {
      if (runner.pending) {
        runner.pending.payload = payload;
        runner.pending.waiters.push({ resolve, reject });
      } else {
        runner.pending = { payload, waiters: [{ resolve, reject }] };
      }

      options.onStateChange?.(projectId, field, "saving");

      if (!runner.inFlight) {
        void drain(projectId, field, runner);
      }
    });
  }

  function hasPending(projectId: TProjectId, field: TField): boolean {
    const runner = runners.get(projectId)?.get(field);
    return Boolean(runner?.inFlight || runner?.pending);
  }

  return { enqueue, hasPending };
}
