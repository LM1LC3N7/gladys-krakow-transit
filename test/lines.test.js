// -----------------------------------------------------------------------------
// The network status (trams, buses), from the three GTFS-Realtime service
// alerts feeds of Kraków (groups A, M, T).
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAlert,
  fetchLineStatus,
  boundMessage,
  clearLineStatusMemory,
  isActive,
  UNTRUSTED_HEADER_READS,
  MAX_MESSAGE,
  LINE_STATUS,
  parseAlerts,
  pickText,
} from '../src/api/lines.js';
import { clearRealtimeCache, RealtimeApiError } from '../src/api/realtime.js';
import { clearPauses } from '../src/api/http.js';
import { decodeAlerts } from '../src/api/gtfsRealtime.js';
import { normalizeConfig } from '../src/config.js';
import { flattenAlertText, NETWORK } from '../src/network.js';
import { alertsFeed, alertsPath, alertsRoutes, lineAlert } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const NOW_MS = 1_760_100_000_000;
const NOW = NOW_MS / 1000;

const statuses = (status) => Object.fromEntries(status.lines.map((line) => [line.id, line.status]));
/** Alerts tagged with the group of their feed, as fetchLineStatus hands them over. */
const read = (alerts, language = 'en') => {
  const tagged = [];
  for (const alert of alerts) {
    const group = alert.line === 'tram' ? 'T' : 'A';
    const [decoded] = decodeAlerts(alertsFeed([alert], NOW)).alerts;
    tagged.push({ ...decoded, group });
  }
  return parseAlerts({ timestamp: NOW, alerts: tagged }, { language, now: NOW_MS });
};

beforeEach(() => {
  clearRealtimeCache();
  clearLineStatusMemory();
  clearPauses();
});
afterEach(() => restoreFetch());

test('no alert: the trams and the buses run normally', () => {
  const status = read([]);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL && !line.message));
  assert.deepEqual(
    status.lines.map((line) => line.id),
    ['tram', 'bus'],
  );
});

test('a tram alert disrupts the trams only, with its message', () => {
  const status = read([lineAlert('tram')], 'fr');
  assert.equal(statuses(status).tram, LINE_STATUS.DISRUPTED);
  assert.equal(statuses(status).bus, LINE_STATUS.NORMAL);
  // No French text: the Polish one rather than nothing.
  assert.match(status.lines.find((line) => line.id === 'tram').message, /^Tramwaje nie kursują/);
});

test('accessibility, no-effect and future alerts leave the network running', () => {
  const status = read([
    lineAlert('tram', 'Winda nieczynna', { effect: 11 }),
    lineAlert('bus', 'Informacja', { effect: 10, severity: 4 }),
    lineAlert('tram', 'Weekend closure', {
      activePeriods: [{ start: NOW + 86_400 * 5, end: NOW + 86_400 * 6 }],
    }),
  ]);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL));
  assert.ok(status.lines.every((line) => line.message === ''));
});

test('an alert naming stops only is a notice, never a disruption', () => {
  const status = read([
    lineAlert('bus', 'Przystanek nieczynny', {
      effect: 1,
      severity: 4,
      informedEntities: [{ stopId: '13718' }, { stopId: '13714' }],
    }),
  ]);
  assert.equal(statuses(status).bus, LINE_STATUS.NOTICE);
  // A route named with the stop: the effect decides again.
  const route = read([
    lineAlert('bus', 'Objazd', { informedEntities: [{ routeId: '130', stopId: '13718' }] }),
  ]);
  assert.equal(statuses(route).bus, LINE_STATUS.DISRUPTED);
  // No entity at all: an alert of the group's feed speaks of the group.
  const none = read([lineAlert('tram', 'Utrudnienia', { informedEntities: [] })]);
  assert.equal(statuses(none).tram, LINE_STATUS.DISRUPTED);
});

test('M1: an alert naming one trip (a cancelled run) is a notice, never the whole line', () => {
  const trip = read([
    lineAlert('tram', 'Kurs odwołany', {
      effect: 1,
      informedEntities: [{ trip: { tripId: 'block_73_trip_1_service_3' } }],
    }),
  ]);
  assert.equal(statuses(trip).tram, LINE_STATUS.NOTICE);
  assert.equal(trip.lines[0].message, 'Kurs odwołany');
  // A trip and a stop: still one run. A trip with its route named: the route
  // decides.
  const both = read([
    lineAlert('bus', 'Kurs odwołany', {
      effect: 1,
      informedEntities: [{ trip: { tripId: 'x' } }, { stopId: '13718' }],
    }),
  ]);
  assert.equal(statuses(both).bus, LINE_STATUS.NOTICE);
  const route = read([
    lineAlert('bus', 'Linia 130 nie kursuje', {
      effect: 1,
      informedEntities: [{ trip: { tripId: 'x' } }, { routeId: '130' }],
    }),
  ]);
  assert.equal(statuses(route).bus, LINE_STATUS.DISRUPTED);
});

test('a detour is a notice, the worst status wins, messages of that status only', () => {
  const status = read([
    lineAlert('bus', 'Objazd linii 130.', { effect: 4 }),
    lineAlert('tram', 'Zmiana trasy.', { effect: 6 }),
    lineAlert('tram', 'Tramwaje nie kursują.'),
  ]);
  assert.equal(statuses(status).bus, LINE_STATUS.NOTICE);
  const trams = status.lines.find((line) => line.id === 'tram');
  assert.equal(trams.status, LINE_STATUS.DISRUPTED);
  assert.equal(trams.message, 'Tramwaje nie kursują.');
});

test('helpers: texts, periods, effects', () => {
  const texts = [
    { text: 'Hello', language: 'en-GB' },
    { text: 'Dzień dobry', language: 'pl' },
  ];
  assert.equal(pickText(texts, 'fr'), 'Hello');
  assert.equal(pickText(texts, 'en'), 'Hello');
  assert.equal(pickText([{ text: 'Tylko' }], 'fr'), 'Tylko');
  assert.equal(pickText(undefined, 'fr'), '');
  assert.equal(isActive({ activePeriods: [] }, NOW), true);
  assert.equal(isActive({ activePeriods: [{ start: NOW - 10 }] }, NOW), true);
  assert.equal(isActive({ activePeriods: [{ end: NOW - 10 }] }, NOW), false);
  assert.equal(classifyAlert({ effect: 3 }), LINE_STATUS.DISRUPTED);
  assert.equal(classifyAlert({ effect: 7, severity: 4 }), LINE_STATUS.DISRUPTED);
  assert.equal(classifyAlert({ effect: 7 }), LINE_STATUS.NOTICE);
});

test('the status is read from the three open alerts feeds, without a key', async () => {
  const calls = stubFetch(alertsRoutes([lineAlert('tram')], NOW));
  const status = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
  assert.equal(statuses(status).tram, LINE_STATUS.DISRUPTED);
  assert.equal(statuses(status).bus, LINE_STATUS.NORMAL);
  assert.deepEqual(
    calls.map((call) => call.url).sort(),
    NETWORK.realtime.groups.map((group) => group.alertsUrl).sort(),
  );
  // Some servers refuse a strict protobuf Accept header (HTTP 406): */* is kept.
  assert.match(calls[0].headers.Accept, /\*\/\*/);
  // The Mobilis feed speaks for the buses too.
  restoreFetch();
  stubFetch({
    ...alertsRoutes([], NOW),
    [alertsPath('M')]: alertsFeed([lineAlert('bus', 'Objazd linii 184.', { effect: 4 })], NOW),
  });
  const mobilis = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
  assert.equal(statuses(mobilis).bus, LINE_STATUS.NOTICE);
  assert.equal(statuses(mobilis).tram, LINE_STATUS.NORMAL);
});

test('I3: each alerts feed is judged apart: a feed failing makes its own line unknown only', async () => {
  for (const broken of [
    { status: 503, body: 'down' },
    { status: 200, body: '<html>Przerwa techniczna</html>' },
    { status: 200, body: '' },
  ]) {
    clearLineStatusMemory();
    clearPauses();
    restoreFetch();
    stubFetch({ ...alertsRoutes([lineAlert('bus')], NOW), [alertsPath('T')]: broken });
    const status = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
    // The trams depend on T only: unknown, with the cause; never "Normal".
    assert.equal(statuses(status).tram, LINE_STATUS.UNKNOWN, JSON.stringify(broken));
    assert.ok(status.lines[0].message.length > 0);
    // The buses (A and M) are read as usual.
    assert.equal(statuses(status).bus, LINE_STATUS.DISRUPTED);
  }
  // The Mobilis feed taken off the server (404): the trams "Normal", the
  // buses unknown, saying the feed is gone.
  clearPauses();
  restoreFetch();
  stubFetch({ ...alertsRoutes([], NOW), [alertsPath('M')]: { status: 404, body: 'Not found' } });
  const gone = await fetchLineStatus(normalizeConfig({ language: 'fr' }), { now: NOW_MS });
  assert.equal(statuses(gone).tram, LINE_STATUS.NORMAL);
  assert.equal(statuses(gone).bus, LINE_STATUS.UNKNOWN);
  assert.match(gone.lines[1].message, /Alerts M .*n’est plus publié \(HTTP 404\)/);
  // A body without a header timestamp cannot be told from "no alert".
  clearPauses();
  restoreFetch();
  stubFetch({ ...alertsRoutes([], NOW), [alertsPath('A')]: new Uint8Array(0) });
  const empty = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
  assert.equal(statuses(empty).bus, LINE_STATUS.UNKNOWN);
  assert.match(empty.lines[1].message, /not a real-time feed/);
  assert.equal(statuses(empty).tram, LINE_STATUS.NORMAL);
  // Every line failing fails the read: the outage takes over.
  clearPauses();
  restoreFetch();
  stubFetch({
    ...alertsRoutes([], NOW),
    [alertsPath('T')]: { status: 503, body: 'down' },
    [alertsPath('A')]: { status: 503, body: 'down' },
  });
  await assert.rejects(fetchLineStatus(normalizeConfig(), { now: NOW_MS }), RealtimeApiError);
});

test('the alert texts are read as one line, cut before any regex', async () => {
  stubFetch(
    alertsRoutes(
      [
        lineAlert('tram', '', {
          effect: 8,
          descriptionText: [{ text: 'Linia 52:\r\n  objazd\r\nprzez Dietla.', language: 'pl' }],
        }),
      ],
      NOW,
    ),
  );
  const status = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
  assert.equal(status.lines[0].message, 'Linia 52: objazd przez Dietla.');
  // UNKNOWN_EFFECT: a notice, never a disruption.
  assert.equal(statuses(status).tram, LINE_STATUS.NOTICE);
  const started = performance.now();
  assert.equal(flattenAlertText(' '.repeat(200_000)), '');
  assert.ok(performance.now() - started < 500, 'quadratic regex');
  assert.equal(flattenAlertText(`${'x'.repeat(50_000)}TAIL`).length, 20_000);
});

test('M3: an alert text written in HTML is read as plain text', async () => {
  assert.equal(
    flattenAlertText(
      '<p>Linia&nbsp;52: <b>objazd</b></p><p>przez Dietla &amp; Starowiślną&#8230;</p>',
    ),
    'Linia 52: objazd przez Dietla & Starowiślną…',
  );
  assert.equal(
    flattenAlertText('a<br/>b &bdquo;c&rdquo; &#x2019; &unknown; 3 < 4'),
    'a b „c” ’ &unknown; 3 < 4',
  );
  stubFetch(alertsRoutes([lineAlert('tram', '<div><b>Tramwaje</b> nie kursują</div>')], NOW));
  const status = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
  assert.equal(status.lines[0].message, 'Tramwaje nie kursują');
});

test('an untrusted header says why on every line, then fails after 3 reads in a row', async () => {
  const config = normalizeConfig({ language: 'fr' });
  const readAt = (header, headers = {}) => {
    restoreFetch();
    stubFetch(alertsRoutes([lineAlert('tram')], header, headers));
    return fetchLineStatus(config, { now: NOW_MS });
  };
  assert.equal(UNTRUSTED_HEADER_READS, 3);
  const stale = await readAt(NOW - 40 * 60);
  for (const line of stale.lines) {
    assert.equal(line.status, LINE_STATUS.UNKNOWN);
    assert.match(line.message, /n’est plus mis à jour depuis 40 min/);
  }
  const ahead = await readAt(NOW + 20 * 60);
  assert.match(ahead.lines[0].message, /daté de 20 min dans le futur/);
  await assert.rejects(readAt(NOW - 40 * 60), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(err.userMessage.en, /not been updated for 40 min/);
    assert.match(err.userMessage.fr, /état des lignes inconnu/);
    return true;
  });
  // A good header resets the count.
  assert.equal(statuses(await readAt(NOW - 60)).tram, LINE_STATUS.DISRUPTED);
  assert.equal((await readAt(NOW - 40 * 60)).lines[0].status, LINE_STATUS.UNKNOWN);
  // One feed stale among three (I3): the lines it speaks for are unknown,
  // the others read; three stale reads in a row of that feed fail its line
  // only.
  clearLineStatusMemory();
  for (let read = 1; read <= UNTRUSTED_HEADER_READS + 1; read += 1) {
    const one = await readAt(NOW - 60, { M: NOW - 20 * 60 });
    assert.equal(statuses(one).bus, LINE_STATUS.UNKNOWN);
    assert.match(one.lines[1].message, /depuis 20 min/);
    assert.equal(statuses(one).tram, LINE_STATUS.DISRUPTED);
  }
  // Each feed counts its own untrusted headers: T and M stale while A is
  // live, both lines fail at the third read.
  clearLineStatusMemory();
  await readAt(NOW - 60, { T: NOW - 20 * 60, M: NOW - 20 * 60 });
  await readAt(NOW - 60, { T: NOW - 20 * 60, M: NOW - 20 * 60 });
  await assert.rejects(readAt(NOW - 60, { T: NOW - 20 * 60, M: NOW - 20 * 60 }), /header stale/);
  // 14 minutes is still live (rebuilt every minute, stale after 15).
  clearLineStatusMemory();
  assert.equal(statuses(await readAt(NOW - 14 * 60)).tram, LINE_STATUS.DISRUPTED);
  // English when the user reads English.
  clearLineStatusMemory();
  restoreFetch();
  stubFetch(alertsRoutes([], NOW - 40 * 60));
  const english = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
  assert.match(english.lines[0].message, /^The Kraków GTFS alerts feed has not been updated/);
});

test('a header a few minutes ahead (clocks drift) is read; past 5 minutes it is not', async () => {
  for (const [ahead, trusted] of [
    [4 * 60, true],
    [6 * 60, false],
  ]) {
    clearLineStatusMemory();
    restoreFetch();
    stubFetch(alertsRoutes([lineAlert('tram')], NOW, { T: NOW + ahead }));
    const status = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
    assert.equal(
      statuses(status).tram,
      trusted ? LINE_STATUS.DISRUPTED : LINE_STATUS.UNKNOWN,
      `${ahead} s ahead`,
    );
    // The buses do not read the tram feed.
    assert.equal(statuses(status).bus, LINE_STATUS.NORMAL);
  }
});

test('the message of a line is bounded, cut at a word', () => {
  const long = Array.from({ length: 4000 }, (_, index) => `word${index}`).join(' ');
  const status = read([lineAlert('tram', long)]);
  const message = status.lines.find((line) => line.id === 'tram').message;
  assert.ok(message.length <= MAX_MESSAGE, `length ${message.length}`);
  assert.ok(message.length > MAX_MESSAGE - 20);
  assert.ok(message.endsWith('…'));
  assert.match(message.slice(0, -1), /word\d+$/);
  assert.equal(boundMessage('short'), 'short');
  assert.equal(boundMessage('x'.repeat(MAX_MESSAGE)), 'x'.repeat(MAX_MESSAGE));
  assert.equal(boundMessage('x'.repeat(MAX_MESSAGE + 1)).length, MAX_MESSAGE);
});

test('a line whose feed stays old keeps the message it started with', async () => {
  const lineAt = async (minutes, headers) => {
    const nowSeconds = NOW + minutes * 60;
    restoreFetch();
    stubFetch(alertsRoutes([], nowSeconds, headers));
    const { lines } = await fetchLineStatus(normalizeConfig(), { now: nowSeconds * 1000 });
    return lines.find((line) => line.id === 'tram');
  };
  // The trams' feed alone stops being rebuilt: the minutes would move at each read.
  for (const minutes of [20, 25, 30, 35, 40]) {
    const tram = await lineAt(minutes, { T: NOW });
    assert.equal(tram.status, LINE_STATUS.UNKNOWN);
    assert.match(tram.message, /not been updated for 20 min/);
  }
  assert.deepEqual((await lineAt(45, {})).message, '');
  assert.match((await lineAt(65, { T: NOW + 45 * 60 })).message, /for 20 min/);
  assert.match((await lineAt(66, { T: NOW })).message, /for 20 min/);
  // Dated in the future: another cause.
  assert.match((await lineAt(70, { T: NOW + 100 * 60 })).message, /30 min in the future/);
});
