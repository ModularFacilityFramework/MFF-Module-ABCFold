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
// it). Switching to core's shared page-state helper is a change to this one
// file; no page changes.
//
// Today it is the browser's localStorage, keyed by module and user id. A saved
// value that is unreadable or no longer fits is dropped silently and the
// default is used - a page must still validate what it restored (an item may
// have been deleted since).
import { useRef, useState } from 'react';
import { createPageStateStore } from './pageStateStore';

const store = createPageStateStore(() => window.localStorage);
const { read, write } = store;

function useCurrentUserId(coreApi) {
  const auth = coreApi.useAuth ? coreApi.useAuth() : null;
  const user = auth && auth.userData ? auth.userData.user : null;
  return user && user.id !== undefined ? user.id : null;
}

export function usePageState(coreApi, key, defaultValue) {
  const userId = useCurrentUserId(coreApi);
  const ref = useRef(null);
  // (Re)load whenever the user or the key is different from the last render,
  // including the first one.
  if (ref.current === null || ref.current.userId !== userId || ref.current.key !== key) {
    const saved = read(userId, key);
    ref.current = { userId, key, value: saved.found ? saved.value : defaultValue, restored: saved.found };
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
