/**
 * Read/unread state model for notifications.
 *
 * Persists a JSON array of read notification ids under a single storage
 * key ('ai-notes:notifications:read'). Pure, dependency-free ES module —
 * importable and testable under plain Node with no DOM/jsdom.
 *
 * AC-2 default (documented here because the acceptance criteria left this
 * ambiguous): opening/clicking an individual notification marks only that
 * one notification read. Viewing the notifications list does NOT mark
 * anything read. There is no bulk "mark all read" control wired into the
 * UI — markAllRead() exists on this module's API for completeness/testing
 * but is intentionally unused by any UI code.
 */

const STORAGE_KEY = "ai-notes:notifications:read";

function createMemoryStorage() {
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

function resolveStorage(storage) {
  const candidate =
    storage !== undefined
      ? storage
      : typeof globalThis !== "undefined"
        ? globalThis.localStorage
        : undefined;

  if (!candidate) {
    return createMemoryStorage();
  }

  // Guard against storage access throwing (e.g. Safari private mode, where
  // localStorage exists but getItem/setItem throw a QuotaExceededError).
  try {
    candidate.getItem(STORAGE_KEY);
    return candidate;
  } catch {
    return createMemoryStorage();
  }
}

function readIdsFromStorage(storage) {
  let raw;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return [];
  }

  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((id) => typeof id === "string" || typeof id === "number");
    }
    return [];
  } catch {
    return [];
  }
}

function writeIdsToStorage(storage, ids) {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Degrade silently: if persistence fails mid-session, the in-memory
    // set already returned by createReadState() still reflects the change
    // for the remainder of the session.
  }
}

/**
 * @param {Storage | { getItem: Function, setItem: Function } | undefined} storage
 *   Storage-like object to persist state in. Defaults to globalThis.localStorage
 *   when available; falls back to an in-memory store when absent or when
 *   access throws.
 */
export function createReadState(storage) {
  const backingStorage = resolveStorage(storage);
  const readSet = new Set(readIdsFromStorage(backingStorage));

  function persist() {
    writeIdsToStorage(backingStorage, Array.from(readSet));
  }

  return {
    isRead(id) {
      return readSet.has(id);
    },
    markRead(id) {
      if (readSet.has(id)) {
        return;
      }
      readSet.add(id);
      persist();
    },
    markAllRead(ids) {
      let changed = false;
      for (const id of ids) {
        if (!readSet.has(id)) {
          readSet.add(id);
          changed = true;
        }
      }
      if (changed) {
        persist();
      }
    },
    unreadCount(ids) {
      let count = 0;
      for (const id of ids) {
        if (!readSet.has(id)) {
          count += 1;
        }
      }
      return count;
    },
    readIds() {
      return Array.from(readSet);
    },
  };
}
