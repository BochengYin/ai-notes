import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { createReadState } from "../src/scripts/notifications-read-state.js";

function createFakeStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

function createThrowingStorage() {
  return {
    getItem() {
      throw new Error("SecurityError: access denied (Safari private mode)");
    },
    setItem() {
      throw new Error("QuotaExceededError: access denied (Safari private mode)");
    },
    removeItem() {
      throw new Error("SecurityError: access denied (Safari private mode)");
    },
  };
}

describe("notifications-read-state", () => {
  let storage;

  beforeEach(() => {
    storage = createFakeStorage();
  });

  it("treats an unknown id as unread", () => {
    const state = createReadState(storage);
    assert.equal(state.isRead("n-1"), false);
  });

  it("marks an id read, and marking it again is idempotent", () => {
    const state = createReadState(storage);

    state.markRead("n-1");
    assert.equal(state.isRead("n-1"), true);
    assert.deepEqual(state.readIds(), ["n-1"]);

    state.markRead("n-1");
    assert.equal(state.isRead("n-1"), true);
    assert.deepEqual(state.readIds(), ["n-1"], "marking the same id twice must not duplicate it");
  });

  it("round-trips read state through the injected storage", () => {
    const first = createReadState(storage);
    first.markRead("n-1");
    first.markRead("n-2");

    const second = createReadState(storage);
    assert.equal(second.isRead("n-1"), true);
    assert.equal(second.isRead("n-2"), true);
    assert.equal(second.isRead("n-3"), false);
    assert.deepEqual(second.readIds().sort(), ["n-1", "n-2"]);
  });

  it("computes unreadCount correctly for a mixed set of read and unread ids", () => {
    const state = createReadState(storage);
    state.markRead("n-2");

    assert.equal(state.unreadCount(["n-1", "n-2", "n-3", "n-4"]), 3);

    state.markAllRead(["n-1", "n-2", "n-3", "n-4"]);
    assert.equal(state.unreadCount(["n-1", "n-2", "n-3", "n-4"]), 0);
  });

  it("markAllRead marks every id in the given list read", () => {
    const state = createReadState(storage);
    state.markAllRead(["n-1", "n-2"]);
    assert.equal(state.isRead("n-1"), true);
    assert.equal(state.isRead("n-2"), true);
  });

  it("degrades to an in-memory store rather than raising when storage throws", () => {
    const throwingStorage = createThrowingStorage();

    let state;
    assert.doesNotThrow(() => {
      state = createReadState(throwingStorage);
    });

    assert.doesNotThrow(() => {
      state.markRead("n-1");
    });
    assert.equal(state.isRead("n-1"), true);
    assert.equal(state.unreadCount(["n-1", "n-2"]), 1);
  });
});
