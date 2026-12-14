import { describe, expect, it } from "vitest";
import {
  createProjectFieldSaveQueue,
  type ProjectFieldSaveLifecycleState,
} from "./projectFieldSaveQueue";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("createProjectFieldSaveQueue", () => {
  it("runs overlapping picks sequentially and defers settled invalidation until the latest pick saves", async () => {
    const deferreds: Array<ReturnType<typeof createDeferred<string[]>>> = [];
    const savedPayloads: string[][] = [];
    const settledResults: string[][] = [];
    const states: ProjectFieldSaveLifecycleState[] = [];

    const queue = createProjectFieldSaveQueue<"goals" | "name", string[], string[]>({
      save: async (_field, payload) => {
        savedPayloads.push(payload);
        const deferred = createDeferred<string[]>();
        deferreds.push(deferred);
        return deferred.promise;
      },
      onStateChange: (_field, state) => states.push(state),
      onSettledSuccess: (_field, _payload, result) => settledResults.push(result),
    });

    const p1 = queue.enqueue("goals", ["goal-1"]);
    expect(savedPayloads).toEqual([["goal-1"]]);
    expect(queue.hasPending("goals")).toBe(true);

    // Second and third picks while the first save is still in flight
    const p2 = queue.enqueue("goals", ["goal-1", "goal-2"]);
    const p3 = queue.enqueue("goals", ["goal-1", "goal-2", "goal-3"]);
    expect(savedPayloads).toEqual([["goal-1"]]);

    // Resolving the first save must not trigger settled invalidation yet
    deferreds[0]!.resolve(["goal-1"]);
    await p1;
    await flushMicrotasks();

    expect(settledResults).toEqual([]);
    expect(states[states.length - 1]).toBe("saving");
    expect(savedPayloads).toEqual([["goal-1"], ["goal-1", "goal-2", "goal-3"]]);
    expect(queue.hasPending("goals")).toBe(true);

    // Resolving the follow-up save settles cache/invalidation once with the intended picks
    deferreds[1]!.resolve(["goal-1", "goal-2", "goal-3"]);
    await Promise.all([p2, p3]);
    await flushMicrotasks();

    expect(settledResults).toEqual([["goal-1", "goal-2", "goal-3"]]);
    expect(states[states.length - 1]).toBe("saved");
    expect(queue.hasPending("goals")).toBe(false);
  });

  it("keeps saving the queued selection even if the superseded in-flight save fails", async () => {
    const deferreds: Array<ReturnType<typeof createDeferred<string[]>>> = [];
    const settledResults: string[][] = [];
    const states: ProjectFieldSaveLifecycleState[] = [];

    const queue = createProjectFieldSaveQueue<"goals", string[], string[]>({
      save: async () => {
        const deferred = createDeferred<string[]>();
        deferreds.push(deferred);
        return deferred.promise;
      },
      onStateChange: (_field, state) => states.push(state),
      onSettledSuccess: (_field, _payload, result) => settledResults.push(result),
    });

    const p1 = queue.enqueue("goals", ["goal-1"]);
    const p2 = queue.enqueue("goals", ["goal-1", "goal-2"]);

    deferreds[0]!.reject(new Error("transient failure"));
    await expect(p1).rejects.toThrow("transient failure");
    await flushMicrotasks();

    expect(states[states.length - 1]).toBe("saving");
    expect(deferreds).toHaveLength(2);

    deferreds[1]!.resolve(["goal-1", "goal-2"]);
    await p2;
    await flushMicrotasks();

    expect(settledResults).toEqual([["goal-1", "goal-2"]]);
    expect(states[states.length - 1]).toBe("saved");
  });

  it("reports error when the final save fails and allows independent fields in parallel", async () => {
    const deferredByField = new Map<string, ReturnType<typeof createDeferred<string>>>();
    const settled: string[] = [];
    const states: Array<[string, ProjectFieldSaveLifecycleState]> = [];

    const queue = createProjectFieldSaveQueue<"goals" | "name", string, string>({
      save: async (field, payload) => {
        const deferred = createDeferred<string>();
        deferredByField.set(field, deferred);
        return deferred.promise.then((v) => `${field}:${payload}:${v}`);
      },
      onStateChange: (field, state) => states.push([field, state]),
      onSettledSuccess: (_field, _payload, result) => settled.push(result),
    });

    const pGoals = queue.enqueue("goals", "g1");
    const pName = queue.enqueue("name", "Platform");

    expect(deferredByField.has("goals")).toBe(true);
    expect(deferredByField.has("name")).toBe(true);

    deferredByField.get("name")!.resolve("ok");
    await pName;
    deferredByField.get("goals")!.reject(new Error("denied"));
    await expect(pGoals).rejects.toThrow("denied");
    await flushMicrotasks();

    expect(settled).toEqual(["name:Platform:ok"]);
    expect(states).toContainEqual(["name", "saved"]);
    expect(states).toContainEqual(["goals", "error"]);
    expect(queue.hasPending("goals")).toBe(false);
    expect(queue.hasPending("name")).toBe(false);
  });
});
