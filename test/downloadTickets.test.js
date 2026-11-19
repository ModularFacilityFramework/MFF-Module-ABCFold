const test = require('node:test');
const assert = require('node:assert');
const { mintDownloadTicket, checkDownloadTicket, DOWNLOAD_TICKET_TTL_MS } = require('../backend/services/downloadTickets');

test('a ticket is bound to its job and works until it expires', () => {
  const now = 1000000;
  const t = mintDownloadTicket(5, now);
  assert.ok(checkDownloadTicket(t, 5, now));
  assert.ok(checkDownloadTicket(t, '5', now + 1000));
  assert.ok(!checkDownloadTicket(t, 6, now));
  assert.ok(checkDownloadTicket(t, 5, now + DOWNLOAD_TICKET_TTL_MS));
  assert.ok(!checkDownloadTicket(t, 5, now + DOWNLOAD_TICKET_TTL_MS + 1));
  assert.ok(!checkDownloadTicket('nope', 5, now));
});
