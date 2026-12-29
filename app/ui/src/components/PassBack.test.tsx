// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PassBackButton, PassedBackBefore } from "./PassBack";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("GH-504 Pass back", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  const box = () => document.querySelector<HTMLElement>("[data-pass-back-dialog]");
  const button = (within: ParentNode, name: string) => [...within.querySelectorAll("button")].find((el) => el.textContent?.trim() === name)!;
  const click = (el: HTMLElement) => act(async () => { el.click(); });
  const type = (text: string) => act(async () => {
    const field = box()!.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  async function open(onPassBack: (reason: string | undefined) => Promise<unknown>) {
    act(() => root.render(<PassBackButton title="Switch it on?" onPassBack={onPassBack} />));
    await click(button(host, "Pass back"));
    expect(box()!.textContent).toContain("Switch it on?");
  }

  it("sends nothing until the box is confirmed, and then sends with it empty", async () => {
    const send = vi.fn(async (_reason: string | undefined) => {});
    await open(send);
    expect(send).not.toHaveBeenCalled();
    await click(button(box()!, "Pass back"));
    expect(send.mock.calls).toEqual([[undefined]]);
    expect(box()).toBeNull();
  });

  it("keeps the box and the reason when it couldn't be saved", async () => {
    const send = vi.fn(async (_reason: string | undefined) => { throw new Error("no"); });
    await open(send);
    await type("Say it in plain English");
    await click(button(box()!, "Pass back"));
    expect(send).toHaveBeenCalledWith("Say it in plain English");
    expect(box()!.querySelector("[role=alert]")).not.toBeNull();
    expect(box()!.querySelector("textarea")!.value).toBe("Say it in plain English");
  });

  it("shows that a question was passed back before, and says nothing on one that wasn't", () => {
    act(() => root.render(<><PassedBackBefore value={{ at: "2026-12-28T00:00:00Z", reason: "Too vague" }} /><PassedBackBefore value={undefined} /></>));
    expect(host.querySelectorAll("[data-passed-back-before]")).toHaveLength(1);
    expect(host.textContent).toContain("Passed back before: “Too vague”");
  });
});
