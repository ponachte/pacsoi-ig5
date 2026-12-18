import { AsyncResourceIterator } from "@comunica-graphql/actor-query-source-identify-graphql";

// @comunica-graphql/actor-query-source-identify-graphql 4.2.11 pushes a
// snapshot's bindings into its own buffer and closes the iterator right away,
// which ends it before anyone reads that buffer: every query returns zero
// results. (Incremunica's copy of the actor keeps the iterator open for its
// subscriptions, so it never hits this.) Until a fixed version is published,
// a close is deferred until the buffer has been read. Reading and buffering
// are unchanged, so this does not affect the measured work.
type Internals = { buffer: unknown[]; bufferOffset: number; closePending?: boolean };

let applied = false;

export function patchGraphqlIterator() {
  if (applied) return;
  applied = true;
  const prototype = AsyncResourceIterator.prototype as any;
  const { close, read } = prototype;
  prototype.close = function (this: Internals) {
    if (this.bufferOffset < this.buffer.length) {
      this.closePending = true;
      return;
    }
    close.call(this);
  };
  prototype.read = function (this: Internals) {
    const bindings = read.call(this);
    if (this.closePending && this.bufferOffset >= this.buffer.length) {
      this.closePending = false;
      close.call(this);
    }
    return bindings;
  };
}
