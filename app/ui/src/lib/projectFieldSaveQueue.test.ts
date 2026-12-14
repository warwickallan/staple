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
      save: async (_projectId, _field, payload) => {
        savedPayloads.push(payload);
        const deferred = createDeferred<string[]>();
        deferreds.push(deferred);
        return deferred.promise;
      },
      onStateChange: (_projectId, _field, state) => states.push(state),
      onSettledSuccess: (_projectId, _field, _payload, result) => settledResults.push(result),
    });

    const p1 = queue.enqueue("project-1", "goals", ["goal-1"]);
    expect(savedPayloads).toEqual([["goal-1"]]);
    expect(queue.hasPending("project-1", "goals")).toBe(true);

    // Second and third picks while the first save is still in flight
    const p2 = queue.enqueue("project-1", "goals", ["goal-1", "goal-2"]);
    const p3 = queue.enqueue("project-1", "goals", ["goal-1", "goal-2", "goal-3"]);
    expect(savedPayloads).toEqual([["goal-1"]]);

    // Resolving the first save must not trigger settled invalidation yet
    deferreds[0]!.resolve(["goal-1"]);
    await p1;
    await flushMicrotasks();

    expect(settledResults).toEqual([]);
    expect(states[states.length - 1]).toBe("saving");
    expect(savedPayloads).toEqual([["goal-1"], ["goal-1", "goal-2", "goal-3"]]);
    expect(queue.hasPending("project-1", "goals")).toBe(true);

    // Resolving the follow-up save settles cache/invalidation once with the intended picks
    deferreds[1]!.resolve(["goal-1", "goal-2", "goal-3"]);
    await Promise.all([p2, p3]);
    await flushMicrotasks();

    expect(settledResults).toEqual([["goal-1", "goal-2", "goal-3"]]);
    expect(states[states.length - 1]).toBe("saved");
    expect(queue.hasPending("project-1", "goals")).toBe(false);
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
      onStateChange: (_projectId, _field, state) => states.push(state),
      onSettledSuccess: (_projectId, _field, _payload, result) => settledResults.push(result),
    });

    const p1 = queue.enqueue("project-1", "goals", ["goal-1"]);
    const p2 = queue.enqueue("project-1", "goals", ["goal-1", "goal-2"]);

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
      save: async (_projectId, field, payload) => {
        const deferred = createDeferred<string>();
        deferredByField.set(field, deferred);
        return deferred.promise.then((v) => `${field}:${payload}:${v}`);
      },
      onStateChange: (_projectId, field, state) => states.push([field, state]),
      onSettledSuccess: (_projectId, _field, _payload, result) => settled.push(result),
    });

    const pGoals = queue.enqueue("project-1", "goals", "g1");
    const pName = queue.enqueue("project-1", "name", "Platform");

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
    expect(queue.hasPending("project-1", "goals")).toBe(false);
    expect(queue.hasPending("project-1", "name")).toBe(false);
  });

  it("does not coalesce or overwrite pending saves across two projects for the same field", async () => {
    const calls: Array<{
      projectId: string;
      field: "goals";
      payload: string[];
      deferred: ReturnType<typeof createDeferred<string[]>>;
    }> = [];
    const settled: Array<[string, "goals", string[]]> = [];
    const states: Array<[string, "goals", ProjectFieldSaveLifecycleState]> = [];

    const queue = createProjectFieldSaveQueue<"goals", string[], string[]>({
      save: async (projectId, field, payload) => {
        const deferred = createDeferred<string[]>();
        calls.push({ projectId, field, payload, deferred });
        return deferred.promise;
      },
      onStateChange: (projectId, field, state) => states.push([projectId, field, state]),
      onSettledSuccess: (projectId, field, _payload, result) => settled.push([projectId, field, result]),
    });

    let pA1Settled = false;
    let pA2Settled = false;
    let pBSettled = false;

    const pA1 = queue.enqueue("project-a", "goals", ["goal-a1"]).then(() => {
      pA1Settled = true;
    });
    const pA2 = queue.enqueue("project-a", "goals", ["goal-a1", "goal-a2"]).then(() => {
      pA2Settled = true;
    });

    // Navigate to project B and pick a goal while project A's first save is still in flight
    const pB = queue.enqueue("project-b", "goals", ["goal-b1"]).then(() => {
      pBSettled = true;
    });

    expect(calls.map((c) => [c.projectId, c.payload])).toEqual([
      ["project-a", ["goal-a1"]],
      ["project-b", ["goal-b1"]],
    ]);
    expect(queue.hasPending("project-a", "goals")).toBe(true);
    expect(queue.hasPending("project-b", "goals")).toBe(true);

    // Project B finishes first; project A's waiters and pending batch must stay intact
    calls[1]!.deferred.resolve(["goal-b1"]);
    await pB;
    await flushMicrotasks();

    expect(pBSettled).toBe(true);
    expect(pA1Settled).toBe(false);
    expect(pA2Settled).toBe(false);
    expect(settled).toEqual([["project-b", "goals", ["goal-b1"]]]);
    expect(states).toContainEqual(["project-b", "goals", "saved"]);
    expect(states.filter(([projectId]) => projectId === "project-a").every(([, , s]) => s === "saving")).toBe(true);
    expect(queue.hasPending("project-b", "goals")).toBe(false);
    expect(queue.hasPending("project-a", "goals")).toBe(true);

    // Project A's first save finishes and must drain its preserved pending selection
    calls[0]!.deferred.resolve(["goal-a1"]);
    await pA1;
    await flushMicrotasks();

    expect(pA1Settled).toBe(true);
    expect(pA2Settled).toBe(false);
    expect(calls).toHaveLength(3);
    expect([calls[2]!.projectId, calls[2]!.payload]).toEqual(["project-a", ["goal-a1", "goal-a2"]]);
    expect(settled).toEqual([["project-b", "goals", ["goal-b1"]]]);

    calls[2]!.deferred.resolve(["goal-a1", "goal-a2"]);
    await pA2;
    await flushMicrotasks();

    expect(pA2Settled).toBe(true);
    expect(settled).toEqual([
      ["project-b", "goals", ["goal-b1"]],
      ["project-a", "goals", ["goal-a1", "goal-a2"]],
    ]);
    expect(states[states.length - 1]).toEqual(["project-a", "goals", "saved"]);
    expect(queue.hasPending("project-a", "goals")).toBe(false);
  });

  it("isolates errors and lifecycle state transitions across two projects for the same field", async () => {
    const deferredByProject = new Map<string, ReturnType<typeof createDeferred<string[]>>>();
    const settled: Array<[string, string[]]> = [];
    const states: Array<[string, ProjectFieldSaveLifecycleState]> = [];

    const queue = createProjectFieldSaveQueue<"goals", string[], string[]>({
      save: async (projectId) => {
        const deferred = createDeferred<string[]>();
        deferredByProject.set(projectId, deferred);
        return deferred.promise;
      },
      onStateChange: (projectId, _field, state) => states.push([projectId, state]),
      onSettledSuccess: (projectId, _field, _payload, result) => settled.push([projectId, result]),
    });

    const pA = queue.enqueue("project-a", "goals", ["goal-a1"]);
    const pB = queue.enqueue("project-b", "goals", ["goal-b1"]);

    deferredByProject.get("project-a")!.reject(new Error("project-a denied"));
    await expect(pA).rejects.toThrow("project-a denied");
    await flushMicrotasks();

    expect(states).toContainEqual(["project-a", "error"]);
    expect(states.filter(([projectId]) => projectId === "project-b")).toEqual([
      ["project-b", "saving"],
      ["project-b", "saving"],
    ]);
    expect(queue.hasPending("project-a", "goals")).toBe(false);
    expect(queue.hasPending("project-b", "goals")).toBe(true);

    deferredByProject.get("project-b")!.resolve(["goal-b1"]);
    await pB;
    await flushMicrotasks();

    expect(settled).toEqual([["project-b", ["goal-b1"]]]);
    expect(states).toContainEqual(["project-b", "saved"]);
    expect(queue.hasPending("project-b", "goals")).toBe(false);
  });
});
