// User help on screen: core's "?" icon and hover tips (core >= 0.1.303), with
// ABCFold's own pages in docs/help/abcfold/. An older core has neither: Help
// then draws nothing and Tip draws only what it wraps.
import React from 'react';
import manifest from '../module.manifest.json';

// "?" that opens the help panel at a page and section.
export function Help({ coreApi, page, anchor, label }) {
  const HelpIcon = coreApi.ui && coreApi.ui.HelpIcon;
  return HelpIcon ? <HelpIcon module={manifest.id} page={page} anchor={anchor} label={label} /> : null;
}

// Hover/focus tip from tips.md (the group `tab`, else common). Without children
// it draws a small "i".
export function Tip({ coreApi, tab, tipKey, anchor, children }) {
  const HelpTip = coreApi.ui && coreApi.ui.HelpTip;
  if (!HelpTip) return children || null;
  return <HelpTip module={manifest.id} tab={tab} tipKey={tipKey} anchor={anchor}>{children}</HelpTip>;
}
