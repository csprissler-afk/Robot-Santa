import { describe, expect, it } from "vitest";
import { retrieve, storybook } from "@/lib/santa/storybook";

describe("Santa storybook", () => {
  it("finds Rudolph's note", () => {
    expect(retrieve("tell me about rudolph", "")[0]?.fact).toMatch(/Rudolph/);
  });
  it("is honest that the call is pretend", () => {
    expect(storybook("Are you the real Santa?", [], [])).toMatch(/pretend call/);
  });
  it("points to a trusted grown-up for safety topics", () => {
    expect(storybook("I'm scared", [], [])).toMatch(/trusted grown-up/);
  });
  it("remembers an earlier wish", () => {
    const history = [{ role: "user" as const, content: "I want a red bike." }];
    expect(storybook("do you remember my wish", history, [])).toBe("You mentioned a red bike. Ho, ho, ho, I heard you!");
  });
});
