// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ get: vi.fn(), delete: vi.fn() }));
vi.mock("../api/client", async (original) => ({ ...(await original<typeof import("../api/client")>()), api: calls }));
const { PairedDeviceSwitch } = await import("./PairedDeviceSwitch");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let box: HTMLDivElement;
let off: string | null;

beforeEach(() => {
  off = null;
  calls.get.mockReset().mockImplementation(async () => ({ deviceId: "d1", name: "JARVIS's screen", lastSeenAt: null, revokedAt: off }));
  calls.delete.mockReset().mockImplementation(async () => { off = "2026-12-27T08:00:00.000Z"; });
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
async function show() {
  await act(async () => {
    root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PairedDeviceSwitch deviceId="d1" /></QueryClientProvider>);
  });
  await settle();
}
const button = (label: string) => [...box.querySelectorAll("button")].find((b) => b.textContent === label);
async function press(label: string) {
  await act(async () => button(label)!.click());
  await settle();
}

it("GH-409 switches off only after a second press, then says what the server says", async () => {
  await show();
  expect(box.textContent).toContain("JARVIS's screen is on. It hasn't been used yet.");
  await press("Switch off");
  expect(calls.delete).not.toHaveBeenCalled();
  await press("Keep it on");
  expect(calls.delete).not.toHaveBeenCalled();
  await press("Switch off");
  await press("Yes, switch it off");
  expect(calls.delete.mock.calls.map(([path]) => path)).toEqual(["/phone/device/d1"]);
  expect(box.textContent).toContain("was switched off on");
  expect(box.querySelectorAll("button")).toHaveLength(0);
});

it("GH-409 never says it's off when the server refused", async () => {
  calls.delete.mockRejectedValue(new Error("no"));
  await show();
  await press("Switch off");
  await press("Yes, switch it off");
  expect(box.textContent).toContain("is on.");
  expect(box.textContent).not.toContain("was switched off");
  expect(box.querySelector(".text-destructive")).not.toBeNull();
});
