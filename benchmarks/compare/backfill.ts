import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { extractHarnessHistoryEntry, readHistoryFile, upsertHistoryEntry, writeHistoryFile } from "./history.ts";
import type { CompareReport } from "./types.ts";

const { values } = parseArgs({
  options: {
    commits: { type: "string" },
    out: { type: "string" },
    samples: { type: "string" },
  },
});

if (!values.commits || !values.out) {
  throw new Error("Usage: node benchmarks/compare/backfill.ts --commits sha1,sha2,... --out history.json");
}

const root = process.cwd();
const outPath = resolve(values.out);
const samples = values.samples ?? "5";
const commits = values.commits
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);

let entries = readHistoryFile(outPath);
const scratch = mkdtempSync(join(tmpdir(), "harness-bench-backfill-"));

try {
  for (const ref of commits) {
    const sha = execFileSync("git", ["rev-parse", ref], { cwd: root, encoding: "utf8" }).trim();
    const committedAt = execFileSync("git", ["show", "-s", "--format=%cI", sha], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const wt = join(scratch, sha.slice(0, 12));
    process.stderr.write(`==> backfilling ${sha.slice(0, 8)} (${committedAt})\n`);
    try {
      execFileSync("git", ["worktree", "add", "--detach", wt, sha], {
        cwd: root,
        stdio: "ignore",
      });
      if (!existsSync(join(wt, "node_modules")) && existsSync(join(root, "node_modules"))) {
        symlinkSync(join(root, "node_modules"), join(wt, "node_modules"), "dir");
      }
      if (!existsSync(join(wt, "benchmarks", "compare", "run.ts"))) {
        mkdirSync(join(wt, "benchmarks"), { recursive: true });
        cpSync(join(root, "benchmarks"), join(wt, "benchmarks"), { recursive: true });
      }
      const jsonOut = join(scratch, `${sha.slice(0, 12)}.json`);
      execFileSync(
        process.execPath,
        [
          join(wt, "benchmarks", "compare", "run.ts"),
          "--impl",
          "harness",
          "--samples",
          samples,
          "--json",
          jsonOut,
        ],
        { cwd: wt, stdio: ["ignore", "ignore", "inherit"] },
      );
      const report = JSON.parse(readFileSync(jsonOut, "utf8")) as CompareReport;
      const entry = extractHarnessHistoryEntry(report, committedAt);
      if (!entry) {
        process.stderr.write(`SKIP ${sha.slice(0, 8)}: harness measurement missing\n`);
      } else {
        entries = upsertHistoryEntry(entries, entry);
        writeHistoryFile(outPath, entries);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`SKIP ${sha.slice(0, 8)}: ${msg}\n`);
    } finally {
      try {
        execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: root, stdio: "ignore" });
      } catch {
        rmSync(wt, { recursive: true, force: true });
      }
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
