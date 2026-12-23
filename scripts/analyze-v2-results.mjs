import { readFile, mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const percentile = (sorted, p) => {
  if (sorted.length === 0) return null
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}

const summarizeMetric = (values) => {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b)
  const n = clean.length
  if (n === 0) {
    return { n: 0, mean: null, median: null, stdDev: null, iqr: null, min: null, max: null }
  }
  const mean = clean.reduce((sum, v) => sum + v, 0) / n
  const variance = clean.reduce((sum, v) => sum + (v - mean) ** 2, 0) / n
  const stdDev = Math.sqrt(variance)
  const q1 = percentile(clean, 0.25)
  const median = percentile(clean, 0.5)
  const q3 = percentile(clean, 0.75)
  const round = (x) => (x === null ? null : Math.round(x * 100) / 100)
  return {
    n,
    mean: round(mean),
    median: round(median),
    stdDev: round(stdDev),
    iqr: round(q3 - q1),
    min: round(clean[0]),
    max: round(clean[n - 1]),
  }
}

const renderConvergenceSvg = (conditionSummaries) => {
  const width = 760
  const height = 340
  const pad = { top: 44, right: 32, bottom: 72, left: 68 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom

  const maxVal = Math.max(
    10,
    ...conditionSummaries.map((c) => c.metrics.convergenceTimeMs.max ?? 0),
  )
  const barWidth = Math.min(90, Math.floor(plotW / Math.max(1, conditionSummaries.length) - 28))
  const step = plotW / Math.max(1, conditionSummaries.length)

  const bars = conditionSummaries
    .map((c, idx) => {
      const median = c.metrics.convergenceTimeMs.median ?? 0
      const minV = c.metrics.convergenceTimeMs.min ?? 0
      const maxV = c.metrics.convergenceTimeMs.max ?? 0
      const cx = pad.left + step * idx + step / 2
      const barH = (median / maxVal) * plotH
      const y = pad.top + plotH - barH
      const yMin = pad.top + plotH - (minV / maxVal) * plotH
      const yMax = pad.top + plotH - (maxV / maxVal) * plotH
      return `
    <rect x="${(cx - barWidth / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth}" height="${barH.toFixed(1)}" fill="#2563eb" rx="4" />
    <line x1="${cx.toFixed(1)}" y1="${yMax.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yMin.toFixed(1)}" stroke="#0f172a" stroke-width="2" />
    <line x1="${(cx - 8).toFixed(1)}" y1="${yMax.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yMax.toFixed(1)}" stroke="#0f172a" stroke-width="2" />
    <line x1="${(cx - 8).toFixed(1)}" y1="${yMin.toFixed(1)}" x2="${(cx + 8).toFixed(1)}" y2="${yMin.toFixed(1)}" stroke="#0f172a" stroke-width="2" />
    <text x="${cx.toFixed(1)}" y="${(y - 8).toFixed(1)}" text-anchor="middle" font-size="11" fill="#0f172a">${median} ms</text>
    <text x="${cx.toFixed(1)}" y="${height - 34}" text-anchor="middle" font-size="11" fill="#334155">${c.condition}</text>
    <text x="${cx.toFixed(1)}" y="${height - 18}" text-anchor="middle" font-size="10" fill="#64748b">n=${c.trialsTotal} (${c.convergenceSuccessRate}% conv)</text>`
    })
    .join("")

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="font-family: system-ui, -apple-system, sans-serif; background: #ffffff;">
  <text x="${width / 2}" y="24" text-anchor="middle" font-size="15" font-weight="600" fill="#0f172a">V2 CRDT Convergence Time by Condition (Median with Min–Max Range)</text>
  <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + plotH}" stroke="#94a3b8" stroke-width="1" />
  <line x1="${pad.left}" y1="${pad.top + plotH}" x2="${width - pad.right}" y2="${pad.top + plotH}" stroke="#94a3b8" stroke-width="1" />
  <text x="16" y="${pad.top + plotH / 2}" text-anchor="middle" font-size="11" fill="#334155" transform="rotate(-90 16 ${pad.top + plotH / 2})">Convergence Time (ms)</text>
  ${bars}
</svg>
`
}

export async function analyzeResults(rawJsonlPath, resultsRoot = "results") {
  const rawText = await readFile(rawJsonlPath, "utf8")
  const trials = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))

  const groups = new Map()
  for (const trial of trials) {
    const list = groups.get(trial.condition) ?? []
    list.push(trial)
    groups.set(trial.condition, list)
  }

  const summaries = []
  for (const [condition, list] of groups.entries()) {
    const passed = list.filter((t) => t.status === "PASS" && t.correctness?.converged === true)
    const failed = list.length - passed.length
    summaries.push({
      condition,
      trialsTotal: list.length,
      trialsPassed: passed.length,
      trialsFailed: failed,
      convergenceSuccessRate: Math.round((passed.length / list.length) * 10000) / 100,
      totalLostUpdates: list.reduce((s, t) => s + (t.correctness?.lostUpdates ?? 0), 0),
      totalEscrowViolations: list.reduce((s, t) => s + (t.correctness?.escrowConstraintViolations ?? 0), 0),
      metrics: {
        convergenceTimeMs: summarizeMetric(list.map((t) => t.performance?.convergenceTimeMs)),
        avgOperationPropagationMs: summarizeMetric(list.map((t) => t.performance?.avgOperationPropagationMs)),
        recoveryTimeMs: summarizeMetric(list.map((t) => t.performance?.recoveryTimeMs)),
        bytesSent: summarizeMetric(list.map((t) => t.network?.bytesSent)),
        bytesReceived: summarizeMetric(list.map((t) => t.network?.bytesReceived)),
        protocolMetadataBytes: summarizeMetric(list.map((t) => t.network?.protocolMetadataBytes)),
        operationLogBytes: summarizeMetric(list.map((t) => t.storage?.operationLogBytes)),
        persistentStorageBytes: summarizeMetric(list.map((t) => t.storage?.persistentStorageBytes)),
        crdtMetadataBytes: summarizeMetric(list.map((t) => t.storage?.crdtMetadataBytes)),
        escrowLedgerBytes: summarizeMetric(list.map((t) => t.storage?.escrowLedgerBytes)),
      },
    })
  }

  // Write processed individual trial CSV
  const trialCsvHeaders = [
    "runId",
    "condition",
    "seed",
    "status",
    "converged",
    "convergenceTimeMs",
    "avgOperationPropagationMs",
    "recoveryTimeMs",
    "syncRounds",
    "requestCount",
    "bytesSent",
    "bytesReceived",
    "protocolMetadataBytes",
    "operationsGenerated",
    "operationsApplied",
    "duplicateOperations",
    "lostUpdates",
    "escrowConstraintViolations",
    "operationLogBytes",
    "persistentStorageBytes",
    "escrowLedgerBytes",
    "tombstoneCount",
  ]
  const trialCsvRows = trials.map((t) =>
    [
      t.runId,
      t.condition,
      t.seed,
      t.status,
      t.correctness?.converged ?? "",
      t.performance?.convergenceTimeMs ?? "",
      t.performance?.avgOperationPropagationMs ?? "",
      t.performance?.recoveryTimeMs ?? "",
      t.performance?.syncRounds ?? "",
      t.performance?.requestCount ?? "",
      t.network?.bytesSent ?? "",
      t.network?.bytesReceived ?? "",
      t.network?.protocolMetadataBytes ?? "",
      t.correctness?.operationsGenerated ?? "",
      t.correctness?.operationsApplied ?? "",
      t.correctness?.duplicateOperations ?? "",
      t.correctness?.lostUpdates ?? "",
      t.correctness?.escrowConstraintViolations ?? "",
      t.storage?.operationLogBytes ?? "",
      t.storage?.persistentStorageBytes ?? "",
      t.storage?.escrowLedgerBytes ?? "",
      t.storage?.tombstoneCount ?? "",
    ].join(","),
  )

  const summaryCsvHeaders = [
    "condition",
    "trialsTotal",
    "trialsPassed",
    "trialsFailed",
    "convergenceSuccessRate",
    "convMeanMs",
    "convMedianMs",
    "convStdDevMs",
    "convIqrMs",
    "convMinMs",
    "convMaxMs",
    "bytesSentMean",
    "bytesReceivedMean",
    "opLogBytesMax",
    "persistentBytesMax",
    "escrowLedgerBytesMax",
  ]
  const summaryCsvRows = summaries.map((s) =>
    [
      s.condition,
      s.trialsTotal,
      s.trialsPassed,
      s.trialsFailed,
      s.convergenceSuccessRate,
      s.metrics.convergenceTimeMs.mean ?? "",
      s.metrics.convergenceTimeMs.median ?? "",
      s.metrics.convergenceTimeMs.stdDev ?? "",
      s.metrics.convergenceTimeMs.iqr ?? "",
      s.metrics.convergenceTimeMs.min ?? "",
      s.metrics.convergenceTimeMs.max ?? "",
      s.metrics.bytesSent.mean ?? "",
      s.metrics.bytesReceived.mean ?? "",
      s.metrics.operationLogBytes.max ?? "",
      s.metrics.persistentStorageBytes.max ?? "",
      s.metrics.escrowLedgerBytes.max ?? "",
    ].join(","),
  )

  const outProcessed = join(resultsRoot, "processed", "trials.csv")
  const outStatsJson = join(resultsRoot, "statistics", "summary.json")
  const outStatsCsv = join(resultsRoot, "statistics", "summary.csv")
  const outSvg = join(resultsRoot, "figures", "convergence_by_condition.svg")
  const outReport = join(resultsRoot, "reports", "v2-experiment-report.md")

  for (const p of [outProcessed, outStatsJson, outStatsCsv, outSvg, outReport]) {
    await mkdir(dirname(p), { recursive: true })
  }

  await writeFile(outProcessed, `${[trialCsvHeaders.join(","), ...trialCsvRows].join("\n")}\n`, "utf8")
  await writeFile(
    outStatsJson,
    `${JSON.stringify({ generatedAt: new Date().toISOString(), sourceRaw: rawJsonlPath, totalTrials: trials.length, conditions: summaries }, null, 2)}\n`,
    "utf8",
  )
  await writeFile(outStatsCsv, `${[summaryCsvHeaders.join(","), ...summaryCsvRows].join("\n")}\n`, "utf8")
  await writeFile(outSvg, renderConvergenceSvg(summaries), "utf8")

  const mdRows = summaries
    .map(
      (s) =>
        `| \`${s.condition}\` | ${s.trialsTotal} (${s.trialsFailed} failed) | ${s.convergenceSuccessRate}% | ${s.metrics.convergenceTimeMs.mean} | ${s.metrics.convergenceTimeMs.median} | ${s.metrics.convergenceTimeMs.stdDev} | ${s.metrics.convergenceTimeMs.iqr} | ${s.metrics.convergenceTimeMs.min}–${s.metrics.convergenceTimeMs.max} | ${s.metrics.bytesSent.mean} | ${s.metrics.bytesReceived.mean} |`,
    )
    .join("\n")

  const reportMd = `# V2 CRDT Experiment Statistical Report

**Source raw dataset:** \`${rawJsonlPath}\`  
**Total trials analyzed:** ${trials.length}  
**Generated at:** ${new Date().toISOString()}

| Condition | Trials | Conv % | Mean (ms) | Median (ms) | StdDev (ms) | IQR (ms) | Min–Max (ms) | Mean Sent (B) | Mean Recv (B) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
${mdRows}
`
  await writeFile(outReport, reportMd, "utf8")

  return { summaries, outProcessed, outStatsJson, outStatsCsv, outSvg, outReport }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const inputPath = process.argv[2] ?? "results/raw/v2-matrix-latest.jsonl"
  const resultsRoot = process.argv[3] ?? "results"
  const out = await analyzeResults(inputPath, resultsRoot)
  process.stdout.write(`${JSON.stringify({ analyzed: out.summaries.length, files: [out.outProcessed, out.outStatsJson, out.outStatsCsv, out.outSvg, out.outReport] })}\n`)
}
