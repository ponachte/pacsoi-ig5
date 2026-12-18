import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Agent } from "undici";
import { SUBSCRIPTION_DISPATCHER_OPTIONS } from "../dist/http.js";

// A stream that is silent for longer than the body timeout must stay open.
// The default timeout is 300 s, so the test lowers it on a control agent to
// show the failure mode (undici checks timeouts about once a second, hence
// the long silence), then checks that the service's options disable it.
test("a silent subscription stream is not ended by the body timeout", async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.flushHeaders();
    setTimeout(() => response.end("event: next\ndata: {}\n\n"), 2_500);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const read = (dispatcher) => fetch(url, { dispatcher }).then((response) => response.text());
    await assert.rejects(read(new Agent({ bodyTimeout: 1_000 })), /terminated/);
    assert.match(await read(new Agent({ ...SUBSCRIPTION_DISPATCHER_OPTIONS })), /event: next/);
    assert.equal(SUBSCRIPTION_DISPATCHER_OPTIONS.bodyTimeout, 0);
  } finally {
    server.close();
  }
});
