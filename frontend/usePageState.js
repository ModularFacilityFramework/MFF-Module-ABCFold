// Page state that survives leaving a tab, reloading the browser and logging
// out, per user (the "Page state persistence" rule in CLAUDE.md).
//
// This file is the ONLY place that knows where that state is stored. Every page
// uses it as
//
//   const [value, setValue, { restored }] = usePageState(coreApi, 'results.view', defaultValue);
//
// which is useState with a name: the same value comes back next time, `setValue`
// takes a value or an updater function, and `restored` says whether the value
// came from an earlier visit (so a page can skip loading its own defaults over
// it). `validate` (optional, a function value => boolean) rejects a saved value
// that no longer fits, which then falls back to the default.
//
// Storage is core's shared helper, coreApi.usePageState (per user, saved in the
// browser and on the server, survives reload and logout), under keys
// "abcfold.<key>". Against an older core without it, this falls back to the
// browser's localStorage, keyed by module and user id (pageStateStore.js).
//
// Today it is the browser's localStorage, keyed by module and user id. A saved
// value that is unreadable or no longer fits is dropped silently and the
// default is used - a page must still validate what it restored (an item may
// have been deleted since).
import { useRef, useState } from 'react';
import { createPageStateStore } from './pageStateStore';

const MODULE_ID = 'abcfold';
const store = createPageStateStore(() => window.localStorage);
const { read, write } = store;

function useCurrentUserId(coreApi) {
  const auth = coreApi.useAuth ? coreApi.useAuth() : null;
  const user = auth && auth.userData ? auth.userData.user : null;
  return user && user.id !== undefined ? user.id : null;
}

function sameValue(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch (err) {
    return false;
  }
}

// Core's helper. Whether the value was restored is worked out once, on the
// first render: it is not the default.
function useCorePageState(coreApi, key, defaultValue, validate) {
  const [value, setValue] = coreApi.usePageState(`${MODULE_ID}.${key}`, defaultValue, validate || undefined);
  const restoredRef = useRef(null);
  if (restoredRef.current === null) restoredRef.current = !sameValue(value, defaultValue);
  return [value, setValue, { restored: restoredRef.current }];
}

// The fallback for a core that does not have usePageState yet.
function useLocalPageState(coreApi, key, defaultValue, validate) {
  const userId = useCurrentUserId(coreApi);
  const ref = useRef(null);
  // (Re)load whenever the user or the key is different from the last render,
  // including the first one.
  if (ref.current === null || ref.current.userId !== userId || ref.current.key !== key) {
    const saved = read(userId, key);
    const usable = saved.found && (!validate || validate(saved.value));
    ref.current = { userId, key, value: usable ? saved.value : defaultValue, restored: usable };
  }
  const [, force] = useState(0);

  // Writes through at once (not in an effect), so a value set just before the
  // page unmounts or the browser reloads is not lost.
  function setValue(next) {
    const state = ref.current;
    const value = typeof next === 'function' ? next(state.value) : next;
    state.value = value;
    write(state.userId, state.key, value);
    force(n => n + 1);
  }

  return [ref.current.value, setValue, { restored: ref.current.restored }];
}

export function usePageState(coreApi, key, defaultValue, validate) {
  // Which one is used never changes while the app runs, so the hooks inside
  // are called in the same order on every render.
  /* eslint-disable react-hooks/rules-of-hooks */
  if (typeof coreApi.usePageState === 'function') return useCorePageState(coreApi, key, defaultValue, validate);
  return useLocalPageState(coreApi, key, defaultValue, validate);
  /* eslint-enable react-hooks/rules-of-hooks */
}
