// @vitest-environment jsdom
import { createRef } from "react";
import { describe, expect, it } from "vitest";
import { Input, InputControl, Select, SelectControl, Switch, Textarea, TextareaControl } from "./index.js";
import { accessibleName, byRole, createElement as h, mount } from "./ui.test-utils.js";

const classes = (element: Element): string[] =>
  (element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

describe("controls for externally labelled fields", () => {
  it("links external labels, descriptions and refs to the native elements", () => {
    const inputRef = createRef<HTMLInputElement>();
    const selectRef = createRef<HTMLSelectElement>();
    const textareaRef = createRef<HTMLTextAreaElement>();
    const { container, unmount } = mount(
      h("div", null,
        h("label", { htmlFor: "model-id" }, "Model"),
        h("p", { id: "model-note" }, "Lowercase identifier"),
        h(InputControl, {
          ref: inputRef, id: "model-id", name: "model", defaultValue: "gpt",
          "aria-describedby": "model-note",
        }),
        h("label", { htmlFor: "pricing-id" }, "Pricing"),
        h(SelectControl, { ref: selectRef, id: "pricing-id", name: "pricing", defaultValue: "auto" },
          h("option", { value: "auto" }, "Auto")),
        h("label", { htmlFor: "notes-id" }, "Notes"),
        h(TextareaControl, { ref: textareaRef, id: "notes-id", name: "notes", defaultValue: "hello" })
      )
    );

    const input = byRole(container, "textbox", "Model");
    const select = byRole(container, "combobox", "Pricing");
    const textarea = byRole(container, "textbox", "Notes");
    expect(inputRef.current).toBe(input);
    expect(selectRef.current).toBe(select);
    expect(textareaRef.current).toBe(textarea);
    expect(accessibleName(input)).toBe("Model");
    expect(accessibleName(select)).toBe("Pricing");
    expect(accessibleName(textarea)).toBe("Notes");
    expect(input.getAttribute("aria-describedby")).toBe("model-note");
    expect(document.getElementById("model-note")?.textContent).toBe("Lowercase identifier");

    inputRef.current!.focus();
    expect(document.activeElement).toBe(input);
    expect((input as HTMLInputElement).value).toBe("gpt");
    expect((select as HTMLSelectElement).value).toBe("auto");
    expect((textarea as HTMLTextAreaElement).value).toBe("hello");

    unmount();
    expect(inputRef.current).toBeNull();
    expect(selectRef.current).toBeNull();
    expect(textareaRef.current).toBeNull();
  });

  it("keeps the control classes and merges a caller class without duplicates", () => {
    const { container } = mount(
      h("div", null,
        h(InputControl, { className: "custom", size: "sm", mono: true }),
        h(SelectControl, { className: "custom", size: "sm" }),
        h(TextareaControl, { className: "custom", mono: true, tall: true })
      )
    );
    const [input, select, textarea] = [...container.firstElementChild!.children];
    expect(classes(input!)).toEqual(["ak-control", "ak-control--sm", "ak-control--mono", "custom"]);
    expect(classes(select!)).toEqual(["ak-control", "ak-select", "ak-control--sm", "custom"]);
    expect(classes(textarea!)).toEqual([
      "ak-control", "ak-textarea", "ak-textarea--mono", "ak-textarea--tall", "custom",
    ]);
  });

  it("keeps the wrapped components' classes and sizing without duplication", () => {
    const { container } = mount(
      h("div", null,
        h(Input, { label: "Wrapped input", size: "sm", mono: true, className: "custom" }),
        h(Select, { label: "Wrapped select", options: [{ value: "a", label: "A" }] }),
        h(Textarea, { label: "Wrapped textarea", mono: true, tall: true })
      )
    );
    const input = byRole(container, "textbox", "Wrapped input");
    const select = byRole(container, "combobox", "Wrapped select");
    const textarea = byRole(container, "textbox", "Wrapped textarea");
    expect(classes(input)).toEqual(["ak-control", "ak-control--sm", "ak-control--mono", "custom"]);
    expect(classes(select)).toEqual(["ak-control", "ak-select"]);
    expect(classes(textarea)).toEqual(["ak-control", "ak-textarea", "ak-textarea--mono", "ak-textarea--tall"]);
    expect(container.querySelectorAll(".ak-control")).toHaveLength(3);
  });

  it("SelectControl renders plain option and optgroup children", () => {
    const { container } = mount(
      h(SelectControl, { defaultValue: "a" },
        h("optgroup", { label: "First" },
          h("option", { value: "a" }, "A"),
          h("option", { value: "b", disabled: true }, "B")
        ),
        h("option", { value: "c" }, "C")
      )
    );
    const select = container.querySelector("select")! as HTMLSelectElement;
    expect(select.querySelectorAll("optgroup")).toHaveLength(1);
    expect(select.querySelectorAll("option")).toHaveLength(3);
    expect(select.value).toBe("a");
    expect(select.querySelector('option[value="b"]')?.hasAttribute("disabled")).toBe(true);
  });

  it("participates in a form with names, values and external form association", () => {
    const { container } = mount(
      h("div", null,
        h("form", { id: "settings" },
          h(InputControl, { name: "model", defaultValue: "gpt" }),
          h(SelectControl, { name: "mode", defaultValue: "auto" },
            h("option", { value: "auto" }, "Auto"),
            h("option", { value: "manual" }, "Manual")
          ),
          h(TextareaControl, { name: "notes", defaultValue: "hello" })
        ),
        h(InputControl, { name: "outside", defaultValue: "x", form: "settings" })
      )
    );
    const form = container.querySelector("form")!;
    const data = new FormData(form);
    expect(data.get("model")).toBe("gpt");
    expect(data.get("mode")).toBe("auto");
    expect(data.get("notes")).toBe("hello");
    expect(data.get("outside")).toBe("x");
    const outside = container.querySelector<HTMLInputElement>('input[name="outside"]')!;
    expect(form.elements.namedItem("outside")).toBe(outside);
    expect(outside.form).toBe(form);
  });
});

describe("Switch accessible name", () => {
  it("is the visible label followed by the ids named in labelledBy", () => {
    const { container, unmount } = mount(
      h("div", null,
        h("span", { id: "row-title" }, "api · /srv/api"),
        h(Switch, { checked: true, label: "Agent access", labelledBy: "row-title", onCheckedChange: () => {} })
      )
    );
    const control = byRole(container, "switch");
    expect(accessibleName(control)).toBe("Agent access api · /srv/api");
    expect(container.querySelector(".ak-switch__label")?.textContent).toBe("Agent access");
    unmount();
  });

  it("stays the aria-label when there is neither a label nor labelledBy", () => {
    const { container, unmount } = mount(
      h(Switch, { checked: false, "aria-label": "Enable thing", onCheckedChange: () => {} })
    );
    expect(accessibleName(byRole(container, "switch"))).toBe("Enable thing");
    unmount();
  });
});
