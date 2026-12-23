import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  defaultGcExperimentConfig,
  runGcExperiment,
  runGcExperimentMatrix,
  writeGcExperimentArtifacts,
} from "./gcExperiment"

describe("OR-Set GC experiment runner", () => {
  it("collects tombstones in the GC configuration and keeps them without GC", () => {
    const shared = {
      replicaCount: 3,
      operationsPerReplica: 6,
      rounds: 2,
      deleteRatio: 1,
      runPrefix: "test",
    }

    const withoutGc = runGcExperiment("online-no-gc", 11, shared)
    const withGc = runGcExperiment("online-gc", 11, shared)

    expect(withoutGc.failed).toBe(false)
    expect(withGc.failed).toBe(false)
    expect(withoutGc.converged).toBe(true)
    expect(withGc.converged).toBe(true)
    expect(withoutGc.deletedElementReappeared).toBe(false)
    expect(withGc.deletedElementReappeared).toBe(false)
    expect(withoutGc.tombstoneCount).toBeGreaterThan(0)
    expect(withGc.tombstoneCount).toBe(0)
    expect(withGc.tombstonesCollected).toBeGreaterThan(0)
    expect(withGc.tombstoneSizeBytes).toBeLessThan(withoutGc.tombstoneSizeBytes)
  })

  it("does not resurrect deletes after a delayed replica reconnects", () => {
    const record = runGcExperiment("delayed-replica-gc", 23, {
      replicaCount: 3,
      operationsPerReplica: 4,
      rounds: 3,
      deleteRatio: 1,
    })

    expect(record.failed).toBe(false)
    expect(record.converged).toBe(true)
    expect(record.deletedElementReappeared).toBe(false)
    expect(record.correctnessViolations).toBe(0)
  })

  it("is deterministic for the same seed and refuses artifact overwrite", () => {
    const config = defaultGcExperimentConfig({
      scenarioIds: ["online-gc"],
      seeds: [7],
      replicaCount: 2,
      operationsPerReplica: 3,
      rounds: 1,
      deleteRatio: 1,
    })

    expect(runGcExperimentMatrix(config)).toEqual(runGcExperimentMatrix(config))

    const directory = mkdtempSync(join(tmpdir(), "syncdesk-gc-"))

    try {
      writeGcExperimentArtifacts(directory, config, runGcExperimentMatrix(config))
      const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as {
        complete: boolean
        gitCommit: string
        rawSha256: string
        failedRuns: number
        invariantViolationRuns: number
        environment: { nodeVersion: string; platform: string; arch: string }
      }
      expect(manifest.complete).toBe(true)
      expect(manifest.gitCommit.length).toBeGreaterThan(0)
      expect(manifest.rawSha256).toMatch(/^[a-f0-9]{64}$/)
      expect(manifest.failedRuns).toBe(0)
      expect(manifest.invariantViolationRuns).toBe(0)
      expect(manifest.environment.nodeVersion).toBe(process.version)
      expect(() =>
        writeGcExperimentArtifacts(directory, config, runGcExperimentMatrix(config)),
      ).toThrow(/Refusing to overwrite/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("accounts for collectedRemoveFrontier in metadataSizeBytes and marks manifest incomplete on failure", () => {
    const withGc = runGcExperiment("online-gc", 11, {
      replicaCount: 3,
      operationsPerReplica: 6,
      rounds: 2,
      deleteRatio: 1,
    })
    expect(withGc.collectedRemoveFrontierSize).toBeGreaterThan(0)
    expect(withGc.collectedRemoveFrontierBytes).toBeGreaterThan(0)
    expect(withGc.metadataSizeBytes).toBeGreaterThanOrEqual(withGc.collectedRemoveFrontierBytes)

    const failedRecord = runGcExperiment("online-gc", 11, {
      replicaCount: 3,
      operationsPerReplica: 0,
      rounds: 1,
      deleteRatio: 1,
    })
    expect(failedRecord.failed).toBe(true)

    const directory = mkdtempSync(join(tmpdir(), "syncdesk-gc-fail-"))
    try {
      const config = defaultGcExperimentConfig({ scenarioIds: ["online-gc"], seeds: [11] })
      writeGcExperimentArtifacts(directory, config, [failedRecord])
      const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as {
        complete: boolean
        failedRuns: number
      }
      expect(manifest.complete).toBe(false)
      expect(manifest.failedRuns).toBe(1)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
