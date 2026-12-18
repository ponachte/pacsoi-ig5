import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { buildPodSources } from "../dist/config.js";
import { snapshotDistribution } from "../dist/snapshot.js";
import { createMockPodServer } from "../../mock/pod-server.js";
import { addDay, createExpectation, distributionMismatch, weightSnapshot } from "../../src/benchmark/runner.js";
import { POD_PREFIX, SLICE_NAME } from "../../src/scenario.js";

test("the Comunica snapshot recomputes the distribution of a late day from every pod", async (t) => {
  const podCount = 5;
  const day = 40;
  const server = createMockPodServer({ podCount, initialDay: day, log: () => {} });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const { distribution, procedures, weights } = await snapshotDistribution(
    buildPodSources(base, POD_PREFIX, podCount), SLICE_NAME,
  );
  const expected = createExpectation();
  for (let past = 0; past <= day; past += 1) addDay(expected, podCount, past);

  assert.equal(procedures.bindings, podCount);
  assert.equal(weights.bindings, podCount * (day + 1));
  const snapshot = weightSnapshot(distribution.toCSV());
  assert.equal(snapshot.count, podCount * (day + 1));
  assert.equal(distributionMismatch(snapshot, expected), undefined);
  const metrics = await (await fetch(`${base}/metrics`)).json();
  assert.equal(metrics.snapshots, 2 * podCount);
});
