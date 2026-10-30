import assert from "node:assert/strict";
import test from "node:test";
import { localizeRunEventText } from "../src/localization.ts";

test("run event content stays intact while real errors get a localized fallback", () => {
  assert.equal(
    localizeRunEventText("result", "MYMUSE_BACKGROUND_20261030_A1"),
    "MYMUSE_BACKGROUND_20261030_A1",
  );
  assert.equal(
    localizeRunEventText("step", "Prepare an event for a separate user review"),
    "Prepare an event for a separate user review",
  );
  assert.equal(
    localizeRunEventText("error", "Unexpected provider failure"),
    "操作失败，请稍后重试。",
  );
});
