import { describe, expect, it } from "vitest";
import { parseAnswerKeys } from "../src/core/keys.js";

describe("parseAnswerKeys", () => {
  it("accepts menu answers", () => {
    expect(parseAnswerKeys("1")).toEqual(["1"]);
    expect(parseAnswerKeys(" Enter ")).toEqual(["enter"]);
    expect(parseAnswerKeys("down, down enter")).toEqual(["down", "down", "enter"]);
    expect(parseAnswerKeys("escape")).toEqual(["esc"]);
    expect(parseAnswerKeys("y")).toEqual(["y"]);
    expect(parseAnswerKeys("shift+tab")).toEqual(["shift+tab"]);
    expect(parseAnswerKeys("ctrl+c")).toEqual(["ctrl+c"]);
  });

  it("never turns prose into keystrokes", () => {
    expect(parseAnswerKeys("continue")).toBeUndefined();
    expect(parseAnswerKeys("yes please")).toBeUndefined();
    expect(parseAnswerKeys("run the tests")).toBeUndefined();
    expect(parseAnswerKeys("")).toBeUndefined();
    expect(parseAnswerKeys("12")).toBeUndefined();
    expect(parseAnswerKeys(Array(9).fill("down").join(" "))).toBeUndefined();
  });
});
