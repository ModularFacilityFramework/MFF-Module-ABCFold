// Slurm and AlphaPulldown hand this module times of unknown unit. Showing a
// date is core's job (coreApi.dates.formatDateTime, always dd/MM/yyyy HH:mm);
// this file only turns such a value into one core can read, or a sort key.
//
// They were once rendered through `new Date(value)` directly, which treats a
// number as MILLISECONDS, so epoch SECONDS (1793129625) came out as a time in
// January 1970. Core's formatter reads a number as milliseconds and no number
// written as text, so both are settled here first: a number below 1e11 is
// seconds (epoch seconds are ~1.8e9 now, epoch milliseconds ~1.8e12), a larger
// one is milliseconds. Anything unusable (null, 0, "Unknown" for a job that
// hasn't ended) returns null, so nothing is shown.
export function momentOf(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const asNumber = Number(value);
  if (typeof value === 'string' && !Number.isFinite(asNumber)) return value;
  if (!(asNumber > 0)) return null;
  return asNumber < 1e11 ? asNumber * 1000 : asNumber;
}

// What a date column hands to core's sorter (useSortedRows, type 'date'): the
// raw moment, never the dd/MM/yyyy text. A number is turned into epoch
// milliseconds first (momentOf above explains why: a Slurm or
// AlphaPulldown time may be seconds), text stays as written (ISO), and
// anything unusable is null, which core puts last.
export function sortableDate(value) {
  const when = momentOf(value);
  if (typeof when === 'string' && Number.isNaN(Date.parse(when))) return null;
  return when;
}
