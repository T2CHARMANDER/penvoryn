const { test } = require("node:test");
const assert = require("node:assert/strict");

test("release scan rejects private literals without printing their values", async () => {
  const { checkText } = await import("../scripts/public-files.mjs");
  const synthetic = "fictional" + "A".repeat(24);
  for (const entry of [
    'const appKey = "' + synthetic + '"',
    'const AppSecret = "' + synthetic + '"',
    JSON.stringify({ refresh_token: synthetic }),
    "https://example.invalid/?access_token=" + synthetic,
    "/apps/" + synthetic,
    "C:" + "\\Users\\" + synthetic,
    ["192", "168", "24", "7"].join("."),
  ]) {
    assert.throws(
      () => checkText("src/demo.ts", entry),
      (e) =>
        e.message.includes("src/demo.ts") &&
        !e.message.includes(synthetic) &&
        !e.message.includes(entry),
    );
  }
  checkText("src/demo.ts", "client_secret: config.secret, access_token: token");
  checkText("README.md", "/apps/DemoNotes");
});
