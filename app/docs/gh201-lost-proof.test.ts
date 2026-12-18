// GH-201 point 5 proof, never to be merged. This file sits outside every vitest project, so vitest would skip it
// silently. CI must fail and name it. Close the PR and delete the branch once the run is recorded on #201.
import { expect, test } from "vitest";

test("a test that would pass if it ran", () => {
  expect(1 + 1).toBe(2);
});
