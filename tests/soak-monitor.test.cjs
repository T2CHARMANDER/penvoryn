const test = require("node:test");
const assert = require("node:assert/strict");

test("desktop sampler: only complete uninterrupted responsive traces count", async () => {
  const { summarize } = await import("../scripts/check-soak.mjs");
  const start = Date.now() - 7200000;
  const rows = Array.from({ length: 241 }, (_, i) => ({
    elapsed: 30 * i,
    timestamp: new Date(start + 30000 * i).toISOString(),
    processes: 4,
    responding: true,
    privateMiB: 500,
    handles: 4000,
  }));
  const raw = (data) => data.map((r) => JSON.stringify(r)).join("\n");
  const status = (data, now) => summarize(raw(data), now).status;
  assert.equal(status(rows), "sampled");
  assert.equal(status(rows.slice(0, 3), start + 60000), "running");
  assert.equal(status(rows.slice(0, 3)), "interrupted");
  assert.equal(status(rows.slice(1)), "review");
  for (const change of [
    { responding: false },
    { processes: 5 },
    { elapsed: 450 },
  ]) {
    const copy = rows.slice();
    copy[4] = { ...copy[4], ...change };
    assert.equal(status(copy), "review");
  }
  assert.throws(() => summarize(raw(rows) + "\n{"));
  assert.throws(() => status([{ ...rows[0], responding: "yes" }]));
});
