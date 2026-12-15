import { describe, expect, test } from "bun:test";
import { tokenTags } from "./tokens";

describe("tokenTags", () => {
  test("is empty without an origin", () => {
    expect(tokenTags({})).toEqual([]);
    expect(tokenTags({ launchy: null, list_tags: null })).toEqual([]);
    expect(tokenTags({ launchy: false, list_tags: [] })).toEqual([]);
  });

  test("takes launchy only from the origin flag", () => {
    expect(tokenTags({ launchy: true })).toEqual(["launchy"]);
    expect(tokenTags({ launchy: false, list_tags: ["launchy"] })).toEqual([]);
  });

  test("adds known list tags, de-duplicated, and ignores unknown ones", () => {
    expect(tokenTags({ list_tags: ["qubyt"] })).toEqual(["qubyt"]);
    expect(
      tokenTags({ list_tags: ["verified", "qubyt", "qubyt", "QUBYT"] }),
    ).toEqual(["qubyt"]);
    expect(
      tokenTags({ launchy: true, list_tags: ["qubyt", "launchy"] }),
    ).toEqual(["launchy", "qubyt"]);
  });
});
