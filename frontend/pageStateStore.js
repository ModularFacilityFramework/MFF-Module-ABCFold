// The storage half of usePageState.js, with no React in it so it can be tested
// on its own (test/pageStateStore.test.js). `getStorage` returns the browser's
// localStorage (or anything with getItem/setItem/removeItem); it may throw or
// return null - storage can be blocked - and then nothing is saved and every
// read finds nothing.
const PREFIX = 'mff:abcfold';

export function storageKey(userId, key) {
  return `${PREFIX}:${userId}:${key}`;
}

export function createPageStateStore(getStorage) {
  function storage() {
    try {
      return getStorage() || null;
    } catch (err) {
      return null;
    }
  }
  return {
    // { found: false } or { found: true, value }. A value that is not valid
    // JSON counts as not found.
    read(userId, key) {
      if (userId === null || userId === undefined) return { found: false };
      try {
        const store = storage();
        if (!store) return { found: false };
        const raw = store.getItem(storageKey(userId, key));
        if (raw === null || raw === undefined) return { found: false };
        return { found: true, value: JSON.parse(raw) };
      } catch (err) {
        return { found: false };
      }
    },
    // undefined removes the entry.
    write(userId, key, value) {
      if (userId === null || userId === undefined) return;
      try {
        const store = storage();
        if (!store) return;
        if (value === undefined) store.removeItem(storageKey(userId, key));
        else store.setItem(storageKey(userId, key), JSON.stringify(value));
      } catch (err) {
        // storage full or blocked: the page still works, it just forgets
      }
    }
  };
}
