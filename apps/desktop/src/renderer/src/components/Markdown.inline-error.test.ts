// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { BlockTokens, MdDocContext, MarkdownTabContext } from "./Markdown.js";
import { lexMarkdown } from "../markdown/lex.js";

it("keeps a failed inline link and its error in paragraph flow", async () => {
  const style = document.createElement("style");
  style.textContent = readFileSync("apps/desktop/src/renderer/src/app.css", "utf8");
  document.head.append(style);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const previous = window.anycode;
  Object.defineProperty(window, "anycode", { configurable: true, value: { artifacts: { reveal: vi.fn().mockResolvedValue({ ok: false, reason: "not_found" }) } } });
  try {
    await act(async () => root.render(createElement(MarkdownTabContext.Provider, { value: "tab-1" }, createElement(BlockTokens, { tokens: lexMarkdown("Before [file](missing.txt) after.") }))));
    await act(async () => container.querySelector("a")!.click());
    const error = container.querySelector(".md-artifact-error")!;
    expect(error.tagName).toBe("SPAN");
    expect(error.closest("p")?.textContent).toContain("after.");
    expect(getComputedStyle(error).display).not.toBe("block");
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, "anycode", { configurable: true, value: previous });
    container.remove(); style.remove();
  }
});

it.each(["notes.md:25", "report.html#L2-L4"])("routes %s to preview with its suffix intact", async (path) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const previous = window.anycode;
  const preview = vi.fn().mockResolvedValue({ ok: false, error: "failed" });
  Object.defineProperty(window, "anycode", { configurable: true, value: { artifacts: { preview } } });
  try {
    await act(async () => root.render(createElement(MarkdownTabContext.Provider, { value: "tab-1" }, createElement(BlockTokens, { tokens: lexMarkdown(`See [file](${path}).`) }))));
    await act(async () => container.querySelector("a")!.click());
    expect(preview).toHaveBeenCalledWith("tab-1", path);
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, "anycode", { configurable: true, value: previous });
    container.remove();
  }
});

it("reveals the exact suffixed file when main rejects its resolved extension", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); const previous = window.anycode;
  const preview = vi.fn().mockResolvedValue({ ok: false, error: "unsupported", errorKind: "unsupported_extension" });
  const reveal = vi.fn().mockResolvedValue({ ok: true });
  Object.defineProperty(window, "anycode", { configurable: true, value: { artifacts: { preview, reveal } } });
  try {
    await act(async () => root.render(createElement(MarkdownTabContext.Provider, { value: "tab-1" }, createElement(BlockTokens, { tokens: lexMarkdown("[file](./notes.md:25)") }))));
    await act(async () => container.querySelector("a")!.click());
    expect(preview).toHaveBeenCalledWith("tab-1", "./notes.md:25");
    expect(reveal).toHaveBeenCalledWith("tab-1", "./notes.md:25");
  } finally { await act(async () => root.unmount()); Object.defineProperty(window, "anycode", { configurable: true, value: previous }); container.remove(); }
});

it("reveals relative to the document directory even when the workspace has a duplicate basename", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); const previous = window.anycode;
  const files = new Set(["/workspace/notes.md", "/workspace/docs/notes.md"]);
  const reveal = vi.fn().mockImplementation(async (_tab, path: string) => {
    expect(files.has(path.replace(/:25$/, ""))).toBe(true);
    return { ok: true };
  });
  Object.defineProperty(window, "anycode", { configurable: true, value: { artifacts: { reveal } } });
  try {
    await act(async () => root.render(createElement(MarkdownTabContext.Provider, { value: "tab-1" }, createElement(MdDocContext.Provider, { value: { docDir: "/workspace/docs", onOpenMdLink: vi.fn() } }, createElement(BlockTokens, { tokens: lexMarkdown("[file](notes.md:25)") })))));
    await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Reveal in folder"))!.click());
    expect(reveal).toHaveBeenCalledWith("tab-1", "/workspace/docs/notes.md:25");
  } finally { await act(async () => root.unmount()); Object.defineProperty(window, "anycode", { configurable: true, value: previous }); container.remove(); }
});

it.each(["tel:1234567890", "mailto:123", "http:123", "file:123"])("does not add local actions to %s", async (href) => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); const previous = window.anycode;
  const reveal = vi.fn();
  Object.defineProperty(window, "anycode", { configurable: true, value: { artifacts: { reveal } } });
  try {
    await act(async () => root.render(createElement(MarkdownTabContext.Provider, { value: "tab-1" }, createElement(BlockTokens, { tokens: lexMarkdown(`[link](${href})`) }))));
    expect(container.textContent).not.toContain("Reveal in folder");
    await act(async () => container.querySelector("a")!.click());
    expect(reveal).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); Object.defineProperty(window, "anycode", { configurable: true, value: previous }); container.remove(); }
});


it.each(["Dockerfile:25", "Makefile:15:4"])("reveals the extensionless local file %s", async (href) => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); const previous = window.anycode;
  const reveal = vi.fn().mockResolvedValue({ ok: true });
  Object.defineProperty(window, "anycode", { configurable: true, value: { artifacts: { reveal } } });
  try {
    await act(async () => root.render(createElement(MarkdownTabContext.Provider, { value: "tab-1" }, createElement(BlockTokens, { tokens: lexMarkdown(`[build](${href})`) }))));
    expect(container.textContent).toContain("Reveal in folder");
    await act(async () => container.querySelector("a")!.click());
    expect(reveal).toHaveBeenCalledWith("tab-1", href);
  } finally { await act(async () => root.unmount()); Object.defineProperty(window, "anycode", { configurable: true, value: previous }); container.remove(); }
});
