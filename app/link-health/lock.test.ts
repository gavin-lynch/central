import assert from "node:assert/strict";
import test from "node:test";

import { MemoryLockStore, withLock } from "./lock";

test("lock: a second holder is refused until the first lets go", async () => {
  const store = new MemoryLockStore();
  assert.equal(await store.acquire("direct", "a", 90_000, 0), true);
  assert.equal(await store.acquire("direct", "b", 90_000, 1_000), false);
  assert.equal(
    await store.acquire("proxy-1", "b", 90_000, 1_000),
    true,
    "another address is separate",
  );
  await store.release("direct", "a");
  assert.equal(await store.acquire("direct", "b", 90_000, 2_000), true);
});

test("lock: an expired lease can be taken over (a crashed holder frees the address)", async () => {
  const store = new MemoryLockStore();
  await store.acquire("direct", "a", 90_000, 0);
  assert.equal(await store.acquire("direct", "b", 90_000, 89_999), false);
  assert.equal(await store.acquire("direct", "b", 90_000, 90_000), true);
});

test("lock: release by the wrong holder does nothing", async () => {
  const store = new MemoryLockStore();
  await store.acquire("direct", "a", 90_000, 0);
  await store.release("direct", "b");
  assert.equal(await store.acquire("direct", "b", 90_000, 1_000), false);
});

test("withLock gives up after waitMs without running, and always releases", async () => {
  const store = new MemoryLockStore();
  let clock = 0;
  const clockDeps = {
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  };
  await store.acquire("direct", "other", 90_000, 0);
  let ran = false;
  const r = await withLock(
    { store, route: "direct", holder: "me", waitMs: 5_000 },
    async () => (ran = true),
    clockDeps,
  );
  assert.deepEqual(r, { ran: false });
  assert.equal(ran, false);

  await store.release("direct", "other");
  await assert.rejects(
    withLock(
      { store, route: "direct", holder: "me" },
      async () => {
        throw new Error("boom");
      },
      clockDeps,
    ),
  );
  assert.equal(store.held.size, 0, "released even when the load threw");
});
