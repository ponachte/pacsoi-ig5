import { QueryEngine } from "@comunica-graphql/query-sparql-graphql";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { patchGraphqlIterator } from "./comunica-graphql-patch.js";
import { readConfig } from "./config.js";
import { DistributionStrategy, WeightDistribution } from "./distribution.js";
import { configureSnapshotHttp, SNAPSHOT_CONNECTIONS } from "./http.js";
import * as Schemas from "./schemas.js";
import { Source, source } from "./sources.js";

// The non-incremental baseline: a plain Comunica engine queries every pod's
// current snapshot once, with no subscriptions, and the table is computed from
// scratch. This is what a service without incremental maintenance has to do
// to answer after an update.

type Binding = { get(name: string): { value: string } | undefined };
type QueryRun = { ms: number; bindings: number };

export const SNAPSHOT_ENGINE = "@comunica-graphql/query-sparql-graphql";

patchGraphqlIterator();

// Runs one query federated over all sources and hands every binding to `add`.
async function collect(engine: QueryEngine, query: string, sources: Source[], add: (binding: Binding) => void): Promise<QueryRun> {
  const started = performance.now();
  const stream = await engine.queryBindings(query, { sources: sources as any });
  let bindings = 0;
  for await (const binding of stream) {
    add(binding as Binding);
    bindings += 1;
  }
  return { ms: performance.now() - started, bindings };
}

// Queries the procedure and weight slices of every pod (each one query
// federated over all pods, both at once, like the service's two streams) and
// fills a fresh distribution. Each query gets its own engine, as in the
// service: Comunica caches identified sources by URL alone, and both slices
// of a pod share one URL with different schemas.
export async function snapshotDistribution(
  podBaseUrls: string[],
  sliceName: string,
  strategy: DistributionStrategy = "recompute",
  engines = [new QueryEngine(), new QueryEngine()],
) {
  const distribution = new WeightDistribution(strategy);
  const [procedures, weights] = await Promise.all([
    collect(
      engines[0],
      Schemas.PROCEDURE_QUERY,
      podBaseUrls.map((baseUrl) => source(baseUrl, sliceName, Schemas.PROCEDURE_SCHEMA)),
      (binding) => distribution.addProcedure(binding.get("patient")!.value, new Date(binding.get("timestamp")!.value)),
    ),
    collect(
      engines[1],
      Schemas.WEIGHT_QUERY,
      podBaseUrls.map((baseUrl) => source(baseUrl, sliceName, Schemas.WEIGHT_SCHEMA)),
      (binding) => distribution.addObservation(
        binding.get("patient")!.value,
        Number(binding.get("value")!.value),
        new Date(binding.get("timestamp")!.value),
      ),
    ),
  ]);
  return { distribution, procedures, weights };
}

// Run as a process by the lab: answers once, prints one JSON line, exits.
async function main() {
  const config = readConfig();
  configureSnapshotHttp();
  const engines = [new QueryEngine(), new QueryEngine()];
  let peakHeapUsedBytes = 0;
  const sampleHeap = () => { peakHeapUsedBytes = Math.max(peakHeapUsedBytes, process.memoryUsage().heapUsed); };
  const sampler = setInterval(sampleHeap, 50);
  const cpu = process.cpuUsage();
  const started = performance.now();
  const { distribution, procedures, weights } = await snapshotDistribution(
    config.podBaseUrls, config.sliceName, config.distribution, engines,
  );
  const queriedAt = performance.now();
  const csv = distribution.toCSV();
  const finished = performance.now();
  sampleHeap();
  clearInterval(sampler);
  const used = process.cpuUsage(cpu);
  console.log(JSON.stringify({
    type: "snapshot",
    engine: SNAPSHOT_ENGINE,
    engineVersion: createRequire(import.meta.url)(`${SNAPSHOT_ENGINE}/package.json`).version,
    connections: SNAPSHOT_CONNECTIONS,
    distribution: config.distribution,
    podCount: config.podBaseUrls.length,
    timeToInsightMs: finished - started,
    queryMs: queriedAt - started,
    toCsvMs: finished - queriedAt,
    procedures,
    weights,
    stats: distribution.stats(),
    resources: {
      maxRssBytes: process.resourceUsage().maxRSS * 1024,
      peakHeapUsedBytes,
      cpuUserMicros: used.user,
      cpuSystemMicros: used.system,
    },
    csv,
  }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(() => process.exit(0), (error) => {
    console.error(error);
    process.exit(1);
  });
}
