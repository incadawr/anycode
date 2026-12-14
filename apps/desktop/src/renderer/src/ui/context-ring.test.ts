// @vitest-environment jsdom
import { expect, it } from "vitest";
import { CONTEXT_RING_CIRCUMFERENCE, ContextRing, contextRingDashOffset } from "./components/ContextRing.js";
import { createElement as h, mount } from "./ui.test-utils.js";

const ringOf = (container: Element): SVGElement => container.querySelector(".ak-ctxring")!;

it("announces a labelled ring as an image with its accessible description", () => {
  const { container } = mount(h(ContextRing, { value: 0.42, label: "42% of context used" }));
  const ring = ringOf(container);
  expect(ring.getAttribute("role")).toBe("img");
  expect(ring.getAttribute("aria-label")).toBe("42% of context used");
  expect(ring.getAttribute("aria-hidden")).toBeNull();
});

it("draws the fill arc from the clamped value", () => {
  const { container } = mount(h(ContextRing, { value: 0.42, label: "42% of context used" }));
  const fill = container.querySelector(".ak-ctxring__fill")!;
  expect(Number(fill.getAttribute("stroke-dasharray"))).toBeCloseTo(CONTEXT_RING_CIRCUMFERENCE);
  expect(Number(fill.getAttribute("stroke-dashoffset"))).toBeCloseTo(CONTEXT_RING_CIRCUMFERENCE * 0.58);
  const over = mount(h(ContextRing, { value: 1.5, label: "over budget" })).container.querySelector(".ak-ctxring__fill")!;
  expect(Number(over.getAttribute("stroke-dashoffset"))).toBe(0);
});

it("applies the size prop instead of the CSS default", () => {
  const sized = ringOf(mount(h(ContextRing, { value: 0.5, size: 14, label: "50%" })).container);
  expect(sized.getAttribute("width")).toBe("14");
  expect(sized.getAttribute("height")).toBe("14");
  const fallback = ringOf(mount(h(ContextRing, { value: 0.5, label: "50%" })).container);
  expect(fallback.getAttribute("width")).toBe("20");
});

it("hides a decorative ring from assistive technology", () => {
  const { container } = mount(h(ContextRing, { value: 0.93, size: 14, tone: "inherit", decorative: true }));
  const ring = ringOf(container);
  expect(ring.getAttribute("aria-hidden")).toBe("true");
  expect(ring.getAttribute("focusable")).toBe("false");
  expect(ring.getAttribute("role")).toBeNull();
  expect(ring.getAttribute("aria-label")).toBeNull();
});

it("maps tones to their modifier classes, including currentColor inheritance", () => {
  const classes = (tone: "normal" | "warn" | "bad" | "inherit") =>
    [...ringOf(mount(h(ContextRing, { value: 0.5, tone, label: "50%" })).container).classList];
  expect(classes("normal")).toEqual(["ak-ctxring"]);
  expect(classes("warn")).toContain("ak-ctxring--warn");
  expect(classes("bad")).toContain("ak-ctxring--bad");
  expect(classes("inherit")).toContain("ak-ctxring--inherit");
});

it("maps a 0..1 fill to a clamped dash offset", () => {
  expect(contextRingDashOffset(0)).toBe(CONTEXT_RING_CIRCUMFERENCE);
  expect(contextRingDashOffset(0.5)).toBeCloseTo(CONTEXT_RING_CIRCUMFERENCE / 2);
  expect(contextRingDashOffset(1)).toBe(0);
  expect(contextRingDashOffset(1.5)).toBe(0);
  expect(contextRingDashOffset(-0.05)).toBe(CONTEXT_RING_CIRCUMFERENCE);
});
