import { Agent, setGlobalDispatcher } from "undici";

// Subscriptions are server-sent-event streams that stay silent until a pod
// changes, which for a procedure may be never. undici, behind Node's fetch,
// ends a response after 300 s without data by default, and the query engine
// does not reopen a subscription once it ends, so updates would silently stop
// arriving. Bodies therefore never time out. Connecting gets more time than
// the 10 s default because the service opens two subscriptions per pod at
// startup.
export const SUBSCRIPTION_DISPATCHER_OPTIONS = { bodyTimeout: 0, connectTimeout: 60_000 };

export function configureHttp() {
  setGlobalDispatcher(new Agent(SUBSCRIPTION_DISPATCHER_OPTIONS));
}

// The Comunica snapshot sends one request per pod source, all at once. Capping
// the connections per origin queues them in undici instead of opening 20,000
// sockets, so the run is limited by the engine rather than by file
// descriptors. Same width as the mock's write waves.
export const SNAPSHOT_CONNECTIONS = 100;
export const SNAPSHOT_DISPATCHER_OPTIONS = { ...SUBSCRIPTION_DISPATCHER_OPTIONS, connections: SNAPSHOT_CONNECTIONS };

export function configureSnapshotHttp() {
  setGlobalDispatcher(new Agent(SNAPSHOT_DISPATCHER_OPTIONS));
}
