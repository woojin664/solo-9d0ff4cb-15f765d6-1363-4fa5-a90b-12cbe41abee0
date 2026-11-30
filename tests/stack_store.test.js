// Node unit tests for static/stack_store.js.
//
// Run: node --test tests/stack_store.test.js
//
// These cover the ordering rules the browser relies on without needing a DOM:
// on-demand fetch, body reuse, late-stack backfill, stale/out-of-order
// response dropping, ring-buffer rollover, and service_id incarnation resets.

import { test } from "node:test";
import assert from "node:assert/strict";

import { StackStore } from "../static/stack_store.js";

const SERVICE = "svc-1";

function status(episodes, serviceId = SERVICE) {
  return {
    service_id: serviceId,
    episodes: episodes.map((ep) => ({
      id: ep.id,
      stacks: (ep.stacks || []).map((text, i) => ({
        text: text ?? null,
        text_available: text != null,
        index: i,
      })),
    })),
  };
}

function detail(serviceId, episodeId, stackCount, stacks, offset = 0) {
  return {
    ok: true,
    service_id: serviceId,
    episode_id: episodeId,
    stack_count: stackCount,
    stacks: stacks.map((s, i) => ({ index: offset + i, ...s })),
  };
}

test("expand triggers an on-demand fetch with since=0, then reuses the body", () => {
  const store = new StackStore();
  store.syncStatus(status([{ id: 1, stacks: ["STACK-TEXT"] }]));

  const first = store.expand(1);
  assert.deepEqual(first, { id: 1, since: 0, token: first.token });
  assert.equal(typeof first.token, "number");

  // A second poll while the fetch is in flight must not duplicate it.
  assert.equal(store.poll(), null);

  const applied = store.receiveDetail(
    1, first.token,
    detail(SERVICE, 1, 1, [{ text: "STACK-TEXT", pid: 100, generation: 1 }]),
  );
  assert.equal(applied, 1);

  // Body now cached: subsequent polls request nothing.
  assert.equal(store.poll(), null);
  const entries = store.viewEntries({ id: 1, stacks: [{ text: null }] });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "STACK-TEXT");
});

test("late stack is backfilled onto the still-expanded episode via ?since=N", () => {
  const store = new StackStore();
  store.syncStatus(status([{ id: 7, stacks: ["first"] }]));
  const first = store.expand(7);
  store.receiveDetail(7, first.token, detail(SERVICE, 7, 1, [{ text: "first" }]));
  assert.equal(store.poll(), null);

  // A new stack is reported late; the compact poll shows 2 metadata entries.
  store.syncStatus(status([{ id: 7, stacks: ["first", "second-late"] }]));
  const second = store.poll();
  assert.ok(second);
  assert.equal(second.id, 7);
  assert.equal(second.since, 1, "only the missing body is requested");

  store.receiveDetail(7, second.token, detail(SERVICE, 7, 2, [{ text: "second-late" }], 1));
  const entries = store.viewEntries({ id: 7, stacks: [{}, {}] });
  assert.deepEqual(entries.map((e) => e.text), ["first", "second-late"]);
  assert.equal(store.poll(), null);
});

test("switching episodes drops the late response from the old one", () => {
  const store = new StackStore();
  store.syncStatus(status([{ id: 1, stacks: ["a"] }, { id: 2, stacks: ["b"] }]));

  const req1 = store.expand(1);
  // Operator switches before the detail response arrives.
  const req2 = store.expand(2);
  assert.notEqual(req1.token, req2.token);

  // Old response comes back late: it must be discarded.
  assert.equal(store.receiveDetail(1, req1.token, detail(SERVICE, 1, 1, [{ text: "a" }])), null);
  assert.equal(store.isExpanded(1), false);

  // The new episode's response applies normally.
  assert.equal(store.receiveDetail(2, req2.token, detail(SERVICE, 2, 1, [{ text: "b" }])), 2);
  const entries = store.viewEntries({ id: 2, stacks: [{}] });
  assert.equal(entries[0].text, "b");
});

test("collapsing invalidates the in-flight request; late response is dropped", () => {
  const store = new StackStore();
  store.syncStatus(status([{ id: 3, stacks: ["x"] }]));
  const req = store.expand(3);
  store.collapse(3);
  assert.equal(
    store.receiveDetail(3, req.token, detail(SERVICE, 3, 1, [{ text: "x" }])),
    null,
  );
  // Re-expanding starts a fresh request rather than reusing the dead token.
  const again = store.expand(3);
  assert.notEqual(again.token, req.token);
});

test("episode rolling out of the list evicts its state and drops the response", () => {
  const store = new StackStore();
  store.syncStatus(status([{ id: 1, stacks: ["a"] }]));
  const req = store.expand(1);

  // Ring buffer replaced episode 1 with episode 2.
  store.syncStatus(status([{ id: 2, stacks: [] }]));
  assert.equal(store.isExpanded(1), false);
  assert.equal(
    store.receiveDetail(1, req.token, detail(SERVICE, 1, 1, [{ text: "a" }])),
    null,
  );

  // A 404-style response for an unknown episode is likewise ignored.
  assert.equal(store.receiveDetail(99, 4242, { notFound: true, service_id: SERVICE }), null);
});

test("service restart resets the store: reused episode id shows the new stacks", () => {
  const store = new StackStore();
  store.syncStatus(status([{ id: 1, stacks: ["OLD-INCARNATION"] }]));
  const req = store.expand(1);
  store.receiveDetail(1, req.token, detail(SERVICE, 1, 1, [{ text: "OLD-INCARNATION" }]));

  // New service incarnation reuses episode id 1.
  store.syncStatus(status([{ id: 1, stacks: ["NEW-INCARNATION"] }], "svc-2"));
  assert.equal(store.isExpanded(1), false, "expansion does not survive a restart");
  const fresh = store.expand(1);
  assert.equal(fresh.since, 0, "nothing is reused from the old incarnation");

  // A response carrying the old incarnation's service_id is dropped even
  // though its request token matches.
  assert.equal(
    store.receiveDetail(1, fresh.token, detail(SERVICE, 1, 1, [{ text: "OLD-INCARNATION" }])),
    null,
  );
  const retry = store.poll();
  assert.ok(retry, "the failed slot is retried on the next poll");
  store.receiveDetail(1, retry.token, detail("svc-2", 1, 1, [{ text: "NEW-INCARNATION" }]));
  const entries = store.viewEntries({ id: 1, stacks: [{}] });
  assert.equal(entries[0].text, "NEW-INCARNATION");
});

test("out-of-order responses: only the matching token is applied", () => {
  const store = new StackStore();
  store.syncStatus(status([{ id: 5, stacks: ["a", "b"] }]));
  const tokenA = store.expand(5);
  store.fail(5, tokenA.token); // simulated network failure frees the slot
  const tokenB = store.poll();
  assert.ok(tokenB);
  assert.notEqual(tokenA.token, tokenB.token);

  // Stale response for the first (failed) request arrives late.
  assert.equal(
    store.receiveDetail(5, tokenA.token, detail(SERVICE, 5, 2, [{ text: "a" }])),
    null,
  );
  // Current request still pending and still applies.
  assert.equal(
    store.receiveDetail(5, tokenB.token, detail(SERVICE, 5, 2, [{ text: "a" }, { text: "b" }])),
    5,
  );
  assert.deepEqual(
    store.viewEntries({ id: 5, stacks: [{}, {}] }).map((e) => e.text),
    ["a", "b"],
  );
});

test("pending placeholders are shown while a body has not loaded", () => {
  const store = new StackStore();
  store.syncStatus(status([{ id: 9, stacks: ["only-metadata"] }]));
  store.expand(9);
  const entries = store.viewEntries({ id: 9, stacks: [{ text: null }] });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].pending, true);
});
