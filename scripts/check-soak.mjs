import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const input = new URL("../.runtime/verify090/soak-2h.jsonl", import.meta.url);
const output = new URL(
  "../.runtime/verify090/soak-2h-summary.json",
  import.meta.url,
);

export function summarize(raw, now = Date.now()) {
  const rows = raw
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const range = (key) => {
    const values = rows.map((r) => r[key]);
    return [Math.min(...values), Math.max(...values)];
  };
  let gaps = 0;
  for (const [index, r] of rows.entries()) {
    if (
      !Number.isFinite(Date.parse(r.timestamp)) ||
      !["elapsed", "processes", "privateMiB", "handles"].every(
        (k) => Number.isInteger(r[k]) && r[k] >= 0,
      ) ||
      typeof r.responding !== "boolean"
    )
      throw Error("Invalid sample " + index);
    if (index) {
      const delta = r.elapsed - rows[index - 1].elapsed;
      const wall =
        Date.parse(r.timestamp) - Date.parse(rows[index - 1].timestamp);
      if (delta < 29 || delta > 35 || Math.abs(wall - 1000 * delta) > 2000)
        gaps++;
    }
  }
  const last = rows.at(-1);
  const unresponsive = rows.filter((r) => !r.responding).length;
  const changed = rows.some((r) => r.processes !== 4);
  const end = last.elapsed >= 7200 || rows.length >= 241;
  const stale = now - Date.parse(last.timestamp) > 100000;
  const complete =
    end && last.elapsed >= 7200 && rows[0].elapsed === 0 && rows.length === 241;
  const status = !end
    ? stale
      ? "interrupted"
      : "running"
    : !complete || unresponsive || changed || gaps
      ? "review"
      : "sampled";
  return {
    status,
    start: rows[0].timestamp,
    end: last.timestamp,
    samples: rows.length,
    elapsed: last.elapsed,
    gaps,
    unresponsive,
    processes: range("processes"),
    privateMiB: range("privateMiB"),
    handles: range("handles"),
    note: "Window samples only; does not establish sync health or rule out leaks.",
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const follow = process.argv.includes("--follow");
  for (let i = 0; i <= 250; i++) {
    let result;
    try {
      result = summarize(readFileSync(input, "utf8"));
    } catch (e) {
      if (!follow) throw e;
      await wait(2000);
      try {
        result = summarize(readFileSync(input, "utf8"));
      } catch {
        result = { status: "invalid" };
      }
    }
    if (!follow || result.status !== "running" || i === 250) {
      if (follow && result.status === "running") result.status = "incomplete";
      const json = JSON.stringify(result, null, 2) + "\n";
      if (follow) writeFileSync(output, json, { flag: "wx" });
      console.log(json);
      break;
    }
    await wait(30000);
  }
}
