import { describe, expect, it } from "vitest";
import { stripArtifactLocation } from "./artifact-path.js";

describe("stripArtifactLocation", () => {
  it.each([["a.md:25", "a.md"], ["a.md:25:3", "a.md"], ["a.md#L25", "a.md"], ["a.md#L25-L30", "a.md"], ["a:foo.md", "a:foo.md"], ["a.md#intro", "a.md#intro"], ["a.md:25x", "a.md:25x"]])("parses %s", (input, expected) => {
    expect(stripArtifactLocation(input)).toBe(expected);
  });
});
