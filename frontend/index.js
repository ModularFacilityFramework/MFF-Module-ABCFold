// Module entry point. mff-core's auto-loader (App_frontend/src/core/moduleLoader.js)
// finds this file and calls register(coreApi) once at app startup - see
// docs/MFF-Module_ABCFold_coreApi.md for the full coreApi contract. This file is the ONLY place
// this module's frontend talks to core.
//
// This module is menu-only, not a Dashboard tab: registerMenuPage gets it
// its own standalone page, reached via a button in the left-hand sidebar and
// its own route. registerDashboardTab (embedding as an extra Dashboard tab)
// is deliberately not called here.
import ABCFoldTab from './components/ABCFoldTab';
import manifest from '../module.manifest.json';

export function register(coreApi) {
  coreApi.registerMenuPage(manifest.id, {
    key: manifest.id,
    label: manifest.label,
    path: `/${manifest.id}`,
    component: () => <ABCFoldTab coreApi={coreApi} />
  });
}
