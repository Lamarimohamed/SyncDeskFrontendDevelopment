import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { runBenchmarkSuite } from "./run-benchmarks"

describe("multi-replica benchmark testbed (1 Cloud Manager + 3 Staff Replicas)", () => {
  it("executes Schedules A, B, and C, enforces H1/H2/H3 invariants, and writes raw CSV/JSON logs", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "syncdesk-bench-test-"))
    try {
      const report = await runBenchmarkSuite({
        topology: "local-http",
        schedules: ["schedule-a", "schedule-b", "schedule-c"],
        workloads: ["W2-deletion-heavy"],
        engines: [
          "delta-orset-gc",
          "delta-orset-no-gc",
          "cvrdt-orset-full",
          "client-server-lww",
        ],
        trialsPerCell: 1,
        baseSeed: 20261225,
        outputDir: logDir,
        writeFiles: true,
      })

      expect(report.trialRecords.length).toBe(12)

      // Every CRDT trial must converge with zero resurrection
      const crdtTrials = report.trialRecords.filter(
        (r) => r.engine !== "client-server-lww",
      )
      for (const trial of crdtTrials) {
        expect(trial.converged).toBe(true)
        expect(trial.matchesCrdtGroundTruth).toBe(true)
        expect(trial.resurrectionDetected).toBe(false)
        expect(trial.convergenceLatencyMs).toBeGreaterThan(0)
      }

      // H1: Delta-state sync transmits smaller KB/delta than full-state CvRDT under Schedule A
      const schedADelta = report.trialRecords.find(
        (r) => r.schedule === "schedule-a" && r.engine === "delta-orset-gc",
      )!
      const schedAFull = report.trialRecords.find(
        (r) => r.schedule === "schedule-a" && r.engine === "cvrdt-orset-full",
      )!
      expect(schedADelta.kbPerDelta).toBeLessThan(schedAFull.kbPerDelta)

      // H2: Causal-stability GC purges tombstones to empty R_i ("{}" = 2 bytes) vs uncollected OR-Set
      expect(schedADelta.totalTombstoneCount).toBe(0)
      expect(schedADelta.meanTombstoneBytes).toBe(2)
      const schedANoGc = report.trialRecords.find(
        (r) => r.schedule === "schedule-a" && r.engine === "delta-orset-no-gc",
      )!
      expect(schedANoGc.totalTombstoneCount).toBeGreaterThan(0)
      expect(schedANoGc.meanTombstoneBytes).toBeGreaterThan(
        schedADelta.meanTombstoneBytes,
      )

      // H3: Schedule C stalls GC while staff-replica-3 is in M_i, then epoch_evict unblocks GC and fences stale push
      const schedCGc = report.trialRecords.find(
        (r) => r.schedule === "schedule-c" && r.engine === "delta-orset-gc",
      )!
      expect(schedCGc.stalledTombstonesBeforeEviction).toBeGreaterThan(0)
      expect(schedCGc.epochFinal).toBe(1)
      expect(schedCGc.totalTombstoneCount).toBe(0)
      expect(schedCGc.fencedStalePackets).toBeGreaterThanOrEqual(2)

      // Verify raw CSV and JSON outputs exist and match SHA-256 checksum
      const csvRaw = await readFile(report.csvPath, "utf8")
      const csvLines = csvRaw.trim().split("\n")
      expect(csvLines.length).toBe(13) // 1 header + 12 trial rows
      expect(csvLines[0]).toContain("convergence_latency_ms")
      expect(csvLines[0]).toContain("kb_per_delta")

      const latestJsonRaw = await readFile(
        join(logDir, "latest-run.json"),
        "utf8",
      )
      const parsedJson = JSON.parse(latestJsonRaw) as { csvSha256: string }
      expect(parsedJson.csvSha256).toBe(report.csvSha256)
    } finally {
      await rm(logDir, { recursive: true, force: true })
    }
  })
})
