import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { ResilientInferenceClient } from "../src/inference/client.js";
import { HttpInferenceProvider, InferenceError, type InferenceResult } from "../src/inference/provider.js";

const request = { requestId: "test-id", document: "a review" };
const result: InferenceResult = { prediction: "positive", confidence: 0.9, modelVersion: "v1" };
const caller = new AbortController().signal;

test("two transient failures use 200ms then 400ms backoff and reuse the request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const client = new ResilientInferenceClient({ async invoke(input) {
    assert.deepEqual(input, request);
    if (++calls < 3) throw new InferenceError("transient", "throttled");
    return result;
  } });
  const pending = client.invoke(request, caller);
  for (const [ms, count] of [[199, 1], [1, 2], [399, 2], [1, 3]]) {
    await flush();
    t.mock.timers.tick(ms);
    await flush();
    assert.equal(calls, count);
  }
  assert.equal(await pending, result);
});

test("exhausted retries return the provider error after three attempts", async () => {
  let calls = 0;
  const failure = new InferenceError("transient", "unavailable");
  const client = new ResilientInferenceClient({ async invoke() { calls++; throw failure; } }, { baseDelayMs: 1 });
  await assert.rejects(client.invoke(request, caller), error => error === failure);
  assert.equal(calls, 3);
});

test("HTTP classification retries only selected statuses and rejects malformed predictions once", async t => {
  let reply: Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => reply.clone());
  const client = new ResilientInferenceClient(new HttpInferenceProvider("http://localhost"), { baseDelayMs: 1 });
  for (const status of [400, 401, 403, 422, 429, 502, 503, 504]) {
    reply = new Response(null, { status });
    fetch.mock.resetCalls();
    await assert.rejects(client.invoke(request, caller), InferenceError);
    assert.equal(fetch.mock.callCount(), status >= 429 ? 3 : 1);
  }
  for (const body of ["not JSON", '{"modelVersion":"v1"}']) {
    reply = new Response(body);
    fetch.mock.resetCalls();
    await assert.rejects(client.invoke(request, caller), { kind: "invalid-response" });
    assert.equal(fetch.mock.callCount(), 1);
  }
});

test("an attempt timeout aborts the provider and a later attempt succeeds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let first: AbortSignal | undefined;
  const client = new ResilientInferenceClient({ async invoke(_, signal) {
    if (first) return result;
    first = signal;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const pending = client.invoke(request, caller);
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(first?.aborted, true);
  t.mock.timers.tick(200);
  assert.equal(await pending, result);
});

test("a burst peaks at five active calls and all queued callers finish", async () => {
  let active = 0, peak = 0;
  const client = new ResilientInferenceClient({ async invoke() {
    peak = Math.max(peak, ++active);
    await flush();
    active--;
    return result;
  } });
  const responses = await Promise.all(Array.from({ length: 24 }, () => client.invoke(request, caller)));
  assert.deepEqual(responses, Array(24).fill(result));
  assert.equal(peak, 5);
  assert.equal(active, 0);
});

test("the deadline covers queue time and a provider ignoring abort keeps its slot until it settles", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finish!: (result: InferenceResult) => void;
  const stuck = new Promise<InferenceResult>(resolve => { finish = resolve; });
  let calls = 0;
  const client = new ResilientInferenceClient({ async invoke() {
    if (++calls === 1) return stuck;
    return result;
  } }, { maxConcurrency: 1, totalDeadlineMs: 50, attemptTimeoutMs: 1000 });
  const running = assert.rejects(client.invoke(request, caller), { kind: "timeout" });
  const queued = assert.rejects(client.invoke(request, caller), { kind: "timeout" });
  await flush();
  t.mock.timers.tick(50);
  await Promise.all([running, queued]);
  const next = client.invoke(request, caller);
  await flush();
  assert.equal(calls, 1);
  finish(result);
  assert.equal(await next, result);
  assert.equal(calls, 2);
});

test("caller cancellation removes queued requests and reaches an active provider", async () => {
  const activeCaller = new AbortController(), queuedCaller = new AbortController();
  const signals: AbortSignal[] = [];
  const client = new ResilientInferenceClient({ async invoke(_, signal) {
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } }, { maxConcurrency: 1 });
  const active = assert.rejects(client.invoke(request, activeCaller.signal), { message: "left" });
  const queued = assert.rejects(client.invoke(request, queuedCaller.signal), { message: "left queue" });
  await flush();
  queuedCaller.abort(new Error("left queue"));
  await queued;
  activeCaller.abort(new Error("left"));
  await active;
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true);
});

test("cancellation during backoff stops the next attempt", async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = new ResilientInferenceClient({ async invoke() {
    calls++;
    throw new InferenceError("transient", "busy");
  } });
  const pending = assert.rejects(client.invoke(request, controller.signal), { message: "cancelled" });
  await flush();
  controller.abort(new Error("cancelled"));
  await pending;
  assert.equal(calls, 1);
});
