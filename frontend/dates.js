// How this module shows a date and time: always day month year,
// "dd/MM/yyyy HH:mm", never the browser's locale format. The text comes from
// core's shared formatter, coreApi.dates.formatDateTime (core v0.1.247); the
// few lines at the bottom write the same shape on an older core only. ISO and
// epoch values stay for storage and APIs.
//
// The Slurm module's status route hands back timestamps whose unit this
// module can't see (it only proxies them) - they were once rendered through
// `new Date(value)` directly, which treats a number as MILLISECONDS, so epoch
// SECONDS (1793129625) came out as a time in January 1970. Core's formatter
// reads a number as milliseconds and no number written as text, so both are
// settled here first: a number below 1e11 is seconds (epoch seconds are
// ~1.8e9 now, epoch milliseconds ~1.8e12), a larger one is milliseconds.
// Anything unusable (null, 0, "Unknown" for a job that hasn't ended) returns
// null, so nothing is shown.
function readable(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const asNumber = Number(value);
  if (typeof value === 'string' && !Number.isFinite(asNumber)) return value;
  if (!(asNumber > 0)) return null;
  return asNumber < 1e11 ? asNumber * 1000 : asNumber;
}

export function formatDateTime(coreApi, value) {
  const when = readable(value);
  if (when === null) return null;
  const shared = coreApi && coreApi.dates;
  if (shared && shared.formatDateTime) return shared.formatDateTime(when) || null;
  const date = new Date(when);
  if (Number.isNaN(date.getTime())) return null;
  const two = n => String(n).padStart(2, '0');
  return `${two(date.getDate())}/${two(date.getMonth() + 1)}/${date.getFullYear()} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

// What a date column hands to core's sorter (useSortedRows, type 'date'): the
// raw moment, never the dd/MM/yyyy text. A number is turned into epoch
// milliseconds first (formatDateTime above explains why: a Slurm or
// AlphaPulldown time may be seconds), text stays as written (ISO), and
// anything unusable is null, which core puts last.
export function sortableDate(value) {
  const when = readable(value);
  if (typeof when === 'string' && Number.isNaN(Date.parse(when))) return null;
  return when;
}
