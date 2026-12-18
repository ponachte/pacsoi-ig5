// Non-incremental baseline: instead of maintaining the view, a plain Comunica
// engine queries the current snapshot of every pod at one day (by default the
// last day of the year) and computes the table from scratch. Every repetition
// starts a fresh mock that already serves that day, runs the snapshot once in
// its own process, and checks the table against the generator.
import fs from "node:fs/promises";
import path from "node:path";
import { projectRoot } from "../config.js";
import { expectResponse, fetchWithTimeout } from "../http.js";
import { tripleCount } from "../mock/data.js";
import { DAY_TIMEOUT_MS, DEFAULT_DAYS, POD_PREFIX, REQUEST_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS, SLICE_NAME } from "../scenario.js";
import { descriptiveStatistics } from "../statistics.js";
import {
  buildService,
  heapArguments,
  inspectFailure,
  localAddress,
  processSnapshot,
  startProcess,
  stopProcess,
  waitForHealth,
  watchProcessExit,
} from "./full-experiment.js";
import { host } from "./read-benchmark.js";
import { addDay, createExpectation, distributionMismatch, weightSnapshot } from "./runner.js";

export const DEFAULT_SNAPSHOT_BENCHMARK = { podCount: 10_000, day: DEFAULT_DAYS, repetitions: 3 };

// The table is computed from scratch, so the statistics are too.
const DISTRIBUTION = "recompute";

const SUMMARY_FIELDS = {
  timeToInsightMs: (record) => record.timeToInsightMs,
  queryMs: (record) => record.queryMs,
  toCsvMs: (record) => record.toCsvMs,
  peakRssMiB: (record) => record.resources.maxRssBytes / 1024 / 1024,
  peakHeapMiB: (record) => record.resources.peakHeapUsedBytes / 1024 / 1024,
  cpuSeconds: (record) => (record.resources.cpuUserMicros + record.resources.cpuSystemMicros) / 1e6,
};

// The snapshot process prints one JSON line with its measurements and CSV.
export function snapshotResult(logText) {
  const line = logText.split(/\r?\n/).reverse().find((candidate) => candidate.startsWith('{"type":"snapshot"'));
  return line ? JSON.parse(line) : undefined;
}

async function mockMetrics(serverUrl) {
  const operation = "Read mock metrics";
  return expectResponse(
    await fetchWithTimeout(fetch, `${serverUrl}/metrics`, {}, REQUEST_TIMEOUT_MS, operation), 200, operation,
  );
}

async function runRepetition(config, options, repetition, directory, expected) {
  const { podCount, day } = options;
  const mockAddress = localAddress(config.mock.serverUrl);
  const stem = `repetition-${String(repetition).padStart(3, "0")}`;
  const mockLog = path.join(directory, `${stem}-mock.log`);
  const snapshotLog = path.join(directory, `${stem}-snapshot.log`);
  const lifecycle = new AbortController();
  let mock;
  let snapshot;
  let failure;
  try {
    mock = startProcess(process.execPath, [
      "mock/pod-server.js", `--host=${mockAddress.host}`, `--port=${mockAddress.port}`,
      `--public-url=${config.mock.serverUrl}`, `--pod-count=${podCount}`, `--initial-day=${day}`,
    ], { cwd: projectRoot }, mockLog);
    const mockFailure = watchProcessExit(mock, "mock server", mockLog, lifecycle).then((error) => { throw error; });
    mockFailure.catch(() => {});
    const health = await waitForHealth(`${config.mock.serverUrl}/health`, mock, "mock server");
    if (health.podCount !== podCount || health.day !== day) {
      throw new Error(`Mock reports podCount=${health.podCount}, day=${health.day}; expected ${podCount}, ${day}`);
    }

    snapshot = startProcess(process.execPath, [
      ...heapArguments(config.experiment.serviceMaxOldSpaceMiB),
      "service/dist/snapshot.js",
    ], {
      cwd: projectRoot,
      env: {
        ...process.env,
        POD_SERVER_URL: config.mock.serverUrl,
        POD_PREFIX,
        POD_COUNT: String(podCount),
        SLICE_NAME,
        DISTRIBUTION,
      },
    }, snapshotLog);
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), DAY_TIMEOUT_MS); });
    const outcome = await Promise.race([
      snapshot.exited,
      timeout,
      mockFailure,
    ]).finally(() => clearTimeout(timer));
    if (outcome === "timeout") {
      const error = new Error(`The snapshot did not finish within ${DAY_TIMEOUT_MS} ms`);
      error.code = "AGGREGATE_TIMEOUT";
      throw error;
    }
    await snapshot.logFinished;
    if (outcome.code !== 0) throw new Error(`Snapshot process exited with ${outcome.signal ? `signal ${outcome.signal}` : `code ${outcome.code}`}; see ${snapshotLog}`);
    // The snapshot ended by itself, as intended.
    snapshot.unexpectedExit = false;

    const result = snapshotResult(await fs.readFile(snapshotLog, "utf8"));
    if (!result) throw new Error(`Snapshot process printed no result; see ${snapshotLog}`);
    const { csv, type: _type, ...measurements } = result;
    const mismatch = distributionMismatch(weightSnapshot(csv), expected);
    const metrics = await mockMetrics(config.mock.serverUrl);
    return {
      type: "repetition",
      repetition,
      ...measurements,
      correct: mismatch === undefined,
      ...(mismatch ? { mismatch } : {}),
      mock: { snapshots: metrics.snapshots, requests: metrics.requests, memory: metrics.memory },
      csv,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await stopProcess(snapshot, SHUTDOWN_TIMEOUT_MS);
    await stopProcess(mock, SHUTDOWN_TIMEOUT_MS);
    if (failure) {
      failure.benchmarkFailure = { stage: "snapshot" };
      failure.processes = {
        service: processSnapshot(snapshot, "service", snapshotLog),
        mock: processSnapshot(mock, "mock", mockLog),
      };
    }
  }
}

export async function runSnapshotBenchmark(config, options = {}, { output, log = console.log } = {}) {
  const { podCount, day, repetitions } = { ...DEFAULT_SNAPSHOT_BENCHMARK, ...options };
  const startedAt = new Date().toISOString();
  const directory = output
    ?? path.join(projectRoot, "results", `comunica-snapshot-${startedAt.replace(/[:.]/g, "-")}`);
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, "snapshot.ndjson");
  const write = (record) => fs.appendFile(file, `${JSON.stringify(record)}\n`);
  await buildService(path.join(directory, "build.log"));

  const observations = podCount * (day + 1);
  await write({
    type: "header",
    startedAt,
    podCount,
    day,
    repetitions,
    observations,
    triples: tripleCount(podCount, observations),
    distribution: DISTRIBUTION,
    serviceMaxOldSpaceMiB: config.experiment.serviceMaxOldSpaceMiB,
    host: host(),
  });
  const expected = createExpectation();
  for (let past = 0; past <= day; past += 1) addDay(expected, podCount, past);

  const records = [];
  const failures = [];
  for (let repetition = 1; repetition <= repetitions; repetition += 1) {
    try {
      const record = await runRepetition(config, { podCount, day }, repetition, directory, expected);
      records.push(record);
      await write(record);
      log(
        `[repetition ${repetition}/${repetitions}] timeToInsight=${(record.timeToInsightMs / 1000).toFixed(1)}s ` +
        `peakRss=${(record.resources.maxRssBytes / 1024 ** 3).toFixed(2)}GiB correct=${record.correct}`,
      );
    } catch (error) {
      // A run that runs out of memory or time is a result, not an error to retry.
      const failure = { type: "failure", repetition, ...await inspectFailure(error) };
      failures.push(failure);
      await write(failure);
      log(`[repetition ${repetition}/${repetitions}] failed: ${failure.kind}: ${failure.message}`);
    }
  }
  const correct = records.filter((record) => record.correct);
  await write({
    type: "summary",
    completedAt: new Date().toISOString(),
    completed: records.length,
    correct: correct.length,
    failureKinds: Object.fromEntries(
      [...new Set(failures.map(({ kind }) => kind))].map((kind) => [kind, failures.filter((f) => f.kind === kind).length]),
    ),
    statistics: Object.fromEntries(Object.entries(SUMMARY_FIELDS).map(([field, value]) => [
      field, descriptiveStatistics(correct.map(value)),
    ])),
  });
  return { output: file, completed: records.length, correct: correct.length, failures: failures.length };
}
