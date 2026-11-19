// Short-lived tickets for "Download all". A browser download started from a
// plain link cannot send an Authorization header, and fetching a multi-GB
// archive through axios would hold all of it in the browser's memory - so the
// archive is fetched by an ordinary link carrying a ticket (the same idea as
// the Report tab's tickets). A ticket is only ever MINTED by a request that
// passed the same checks as the single-file downloads (login, the Results
// page, the job being the caller's own). It is bound to one job, is valid for
// two minutes, and may be used more than once inside that time (the Results
// tab probes the link before it starts the download).
//
// In memory on purpose: a backend restart only means the button mints a fresh
// one on its next click.
const crypto = require('crypto');

const DOWNLOAD_TICKET_TTL_MS = 2 * 60 * 1000;
const tickets = new Map();

function mintDownloadTicket(jobId, now = Date.now()) {
  for (const [ticket, entry] of tickets) {
    if (entry.expires < now) tickets.delete(ticket);
  }
  const ticket = crypto.randomBytes(24).toString('hex');
  tickets.set(ticket, { jobId: String(jobId), expires: now + DOWNLOAD_TICKET_TTL_MS });
  return ticket;
}

function checkDownloadTicket(ticket, jobId, now = Date.now()) {
  const entry = tickets.get(ticket);
  return !!entry && entry.jobId === String(jobId) && entry.expires >= now;
}

module.exports = { mintDownloadTicket, checkDownloadTicket, DOWNLOAD_TICKET_TTL_MS };
