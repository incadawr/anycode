// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Markdown } from "./Markdown.js";
import { TabContext, type TabContextValue } from "../tab-context.js";

const artifacts = {
  open: vi.fn(async () => ({ ok: true })),
  reveal: vi.fn(async () => ({ ok: true })),
  preview: vi.fn(async () => ({ ok: false, error: "Not available" })),
};
const copy = vi.fn(async () => {});
let root: ReturnType<typeof createRoot>;

async function render(href: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("anycode", { artifacts });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root.render(createElement(TabContext.Provider,
    { value: { tabId: "tab" } as TabContextValue },
    createElement(Markdown, { text: `[Open](${href})` }))));
  await act(async () => container.querySelector("a")!.click());
  return container;
}

afterEach(() => {
  act(() => root.unmount());
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("opens a local file URL through artifact IPC and copies the original only via Copy link", async () => {
  const url = "file:///private/tmp/shot%201.png#preview";
  const container = await render(url);
  expect(artifacts.open).toHaveBeenCalledWith("tab", "/private/tmp/shot 1.png");
  expect(copy).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Copy link"]')!.click());
  expect(copy).toHaveBeenCalledWith(url);
});

it.each(["file://localhost/tmp/a.md", "file:///C:/test/index.html", "./a.markdown"])("previews %s", async href => {
  await render(href);
  expect(artifacts.preview).toHaveBeenCalledWith("tab", href.replace(/^file:\/\/localhost|^file:\/\/\//, ""));
  expect(artifacts.open).not.toHaveBeenCalled();
});

it("reveals archives without opening them", async () => {
  await render("file:///tmp/archive.tar.gz");
  expect(artifacts.reveal).toHaveBeenCalledWith("tab", "/tmp/archive.tar.gz");
  expect(artifacts.open).not.toHaveBeenCalled();
});

it.each(["file://server/path.png", "//server/a.md", "file:////server/a.png", "file:///tmp/%2F.png",
  "file:///tmp/bad%GG.png", "https://example.com/a.png"])("does not pass %s to local IPC", async href => {
  await render(href);
  expect(artifacts.open).not.toHaveBeenCalled();
  expect(artifacts.reveal).not.toHaveBeenCalled();
  expect(artifacts.preview).not.toHaveBeenCalled();
  expect(copy).toHaveBeenCalled();
});
