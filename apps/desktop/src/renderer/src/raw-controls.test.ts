import { expect, it } from "vitest";
import ts from "typescript";
import {
  baselineDiff, contextName, createResolver, parseSource, readBaselineJson, readRenderer, rendererFiles,
} from "./guard-utils.test-utils.js";

// Track each component and role independently. Removing a button in one
// component must not buy an allowance for e.g. a select in another.
function rawControls(path: string, source: string): string[] {
  const file = parseSource(path, source);
  const resolver = createResolver(file);
  const entries: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file);
      const attribute = (name: string): string | undefined => {
        const attr = node.attributes.properties.find((item): item is ts.JsxAttribute =>
          ts.isJsxAttribute(item) && item.name.getText(file) === name);
        const value = attr?.initializer;
        if (!value) return undefined;
        if (ts.isStringLiteral(value)) return value.text;
        if (ts.isJsxExpression(value) && value.expression) return resolver.string(value.expression) ?? "<dynamic>";
        return "<dynamic>";
      };
      const role = attribute("role");
      if (["button", "input", "select", "textarea", "dialog"].includes(tag) || role === "menu") {
        const type = tag === "input" ? ":" + (attribute("type") ?? "text") : "";
        entries.push([path, contextName(node), tag + type, ...(role ? [role] : [])].join(" | "));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return entries;
}

it("tracks controls by component and role, including JSX expressions, ignoring comments and strings", () => {
  const code = `
    // <input />
    const role = "menu";
    function Example() {
      return <><button role={"switch"} /><input type="checkbox"/><textarea />
        <select /><dialog /><div role={role} /><Button />{"<input />"}</>;
    }`;
  expect(rawControls("test.tsx", code)).toEqual([
    "button | switch", "input:checkbox", "textarea", "select", "dialog", "div | menu",
  ].map(role => "test.tsx | Example | " + role));
});

it("ratchets native controls and menus outside the UI kit", () => {
  const actual = rendererFiles(/\.tsx$/)
    .filter(path => !path.startsWith("ui/"))
    .flatMap(path => rawControls(path, readRenderer(path)));
  const baseline = readBaselineJson<string[]>("raw-controls-baseline.json");
  expect(baselineDiff(actual, baseline)).toEqual({ added: [], stale: [] });
});
