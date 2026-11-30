// How this module shows a date and time: always day month year,
// "dd/MM/yyyy HH:mm" in the viewer's own time zone, never the browser's
// locale format. A local helper until core ships its shared date formatter;
// replace it with core's then. ISO and epoch values stay for storage and APIs.
//
// The Slurm module's status route hands back timestamps whose unit this
// module can't see (it only proxies them) - they were once rendered through
// `new Date(value)` directly, which treats a number as MILLISECONDS, so epoch
// SECONDS (1793129625) came out as a time in January 1970. So accept whichever
// shape arrives: a number below 1e11 is seconds (epoch seconds are ~1.8e9
// now, epoch milliseconds ~1.8e12), a larger number is already milliseconds,
// a string is parsed as a date (a Date works too). Anything unusable (null, 0,
// "Unknown" for a job that hasn't ended) returns null, so nothing is shown.
export function formatDateTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const asNumber = Number(value);
  const ms = Number.isFinite(asNumber) ? (asNumber < 1e11 ? asNumber * 1000 : asNumber) : Date.parse(value);
  const date = new Date(ms);
  if (!(ms > 0) || Number.isNaN(date.getTime())) return null;
  const two = n => String(n).padStart(2, '0');
  return `${two(date.getDate())}/${two(date.getMonth() + 1)}/${date.getFullYear()} ${two(date.getHours())}:${two(date.getMinutes())}`;
}
