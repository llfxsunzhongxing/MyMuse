import assert from "node:assert/strict";
import test from "node:test";
import { computerStatus } from "../src/computer-status.ts";

test("the computer status says offline before anything else", () => {
  assert.equal(computerStatus(false, 0), "离线");
  assert.equal(computerStatus(false, 2), "离线");
  assert.equal(computerStatus(true, 0), "就绪");
  assert.equal(computerStatus(true, 1), "可接管");
});
