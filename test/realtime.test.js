// -----------------------------------------------------------------------------
// The operator's real-time client: departures, the shared feed cache, the
// stop table mapping, the refusals.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.js';
import {
  clearRealtimeCache,
  departuresFromFeed,
  fetchDepartures,
  getTripUpdates,
  realtimeErrorFor,
  RealtimeApiError,
  redact,
  setPolledStops,
  STALE_FEED_MAX_MS,
  FEED_REBUILD_MS,
  DEAD_FEED_SECONDS,
  UNKNOWN_ROUTES_MESSAGE,
} from '../src/api/realtime.js';
import {
  clearPollSchedule,
  dueForRead,
  readFailed,
  readFloorMs,
} from '../src/devices/pollSchedule.js';
import { GtfsRealtimeDecodeError } from '../src/api/gtfsRealtime.js';
import { clearPauses, pausedFor, PAUSE_MIN_MS, request } from '../src/api/http.js';
import { NETWORK } from '../src/network.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { tripUpdatesPath } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const NOW_MS = 1_760_100_000_000;
const NOW = NOW_MS / 1000;
const FEED = new URL(NETWORK.realtime.tripUpdatesUrl).pathname;

// Code 760-09 (bus stop_id 13718) is Dworzec Główny Zachód 09, served by the
// 130 and the 304; code 760-07 (13714) is Dworzec Główny Zachód 07, served
// here by the 139. No key: the feeds are open.
const config = normalizeConfig({ stops: '760-09, 760-09@304, 760-07' });

function feed(timestamp = NOW) {
  return encodeFeed({
    timestamp,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'late', routeId: '130' },
          stopTimeUpdates: [{ stopId: '13718', departure: { time: NOW + 600, delay: 400 } }],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'soon', routeId: '304' },
          stopTimeUpdates: [
            { stopId: '13718', arrival: { time: NOW + 125 } },
            { stopId: '99999', arrival: { time: NOW + 300 } },
          ],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'nine', routeId: '139' },
          stopTimeUpdates: [{ stopId: '13714', arrival: { time: NOW + 60 } }],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'cancelled', routeId: '130', scheduleRelationship: 3 },
          stopTimeUpdates: [{ stopId: '13718', arrival: { time: NOW + 200 } }],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'skips', routeId: '130' },
          stopTimeUpdates: [
            { stopId: '13718', scheduleRelationship: 1, arrival: { time: NOW + 90 } },
          ],
        },
      },
      {
        tripUpdate: {
          trip: { tripId: 'gone', routeId: '130' },
          stopTimeUpdates: [{ stopId: '13718', arrival: { time: NOW - 120 } }],
        },
      },
    ],
  });
}

beforeEach(() => clearRealtimeCache());
afterEach(() => restoreFetch());

test('departures are mapped from stop codes, named, sorted and filtered', async () => {
  stubFetch({ [FEED]: feed() });
  const [stop, stopRoute411, other] = config.watched.stops;

  const board = await fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS });
  assert.deepEqual(
    board.map((departure) => [departure.tripId, departure.route, departure.minutes]),
    [
      ['A_soon', '304', 2],
      ['A_late', '130', 10],
    ],
  );
  assert.equal(board[1].delaySeconds, 400);
  assert.equal(board[0].realtime, true);

  // The route filter keeps the 2 and drops the 17 calling at the same stop.
  const filtered = await fetchDepartures(config, stopRoute411, { now: NOW_MS, mono: NOW_MS });
  assert.deepEqual(
    filtered.map((departure) => departure.tripId),
    ['A_soon'],
  );

  // The route label of the stop table: "A_139" is the 139.
  const nine = await fetchDepartures(config, other, { now: NOW_MS, mono: NOW_MS });
  assert.deepEqual(
    nine.map((departure) => [departure.route, departure.minutes]),
    [['139', 1]],
  );
});

test('one read of the open feed serves every stop', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  for (const stop of config.watched.stops) {
    await fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS });
  }
  await fetchDepartures(config, config.watched.stops[0], {
    now: NOW_MS + 30_000,
    mono: NOW_MS + 30_000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, NETWORK.realtime.tripUpdatesUrl);
  assert.match(calls[0].headers['User-Agent'], /^gladys-krakow-transit\//);
  // The protobuf type first, */* kept (some servers answer 406 to a strict one).
  assert.match(calls[0].headers.Accept, /^application\/x-protobuf,.*\*\/\*/);

  // A new interval reads again; so does a forced fresh read.
  await fetchDepartures(config, config.watched.stops[0], {
    now: NOW_MS + 60_000,
    mono: NOW_MS + 60_000,
  });
  await getTripUpdates(config, { now: NOW_MS + 61_000, mono: NOW_MS + 61_000, fresh: true });
  assert.equal(calls.length, 3);
});

test('a stop the configuration does not list (a suggestion) is decoded too', async () => {
  stubFetch({ [FEED]: feed() });
  const typedNothing = normalizeConfig();
  const suggested = { id: '760-09', routes: [], name: null };
  setPolledStops([suggested]);
  const board = await fetchDepartures(typedNothing, suggested, { now: NOW_MS, mono: NOW_MS });
  assert.equal(board.length, 2);
});

test('a departure just past its time stays on the board for a few seconds', () => {
  const board = departuresFromFeed(
    {
      stopTimes: [
        {
          stopId: 'A_13718',
          routeId: 'A_130',
          tripScheduleRelationship: 0,
          scheduleRelationship: 0,
          arrival: { time: NOW - 20 },
        },
      ],
    },
    { id: '760-09', routes: [] },
    NOW,
  );
  assert.equal(board[0].minutes, 0);
});

test('a feed served cut short or empty: the last good read stands in a while', async () => {
  const whole = feed();
  let served = whole;
  stubFetch({ [FEED]: () => served });
  const [stop] = config.watched.stops;
  assert.equal((await fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS })).length, 2);

  // The portal serves the file cut short, then empty, while rewriting it.
  served = { status: 200, body: whole.subarray(0, 40) };
  assert.equal(
    (await fetchDepartures(config, stop, { now: NOW_MS + 60_000, mono: NOW_MS + 60_000 })).length,
    2,
  );
  served = new Uint8Array(0);
  assert.equal(
    (await fetchDepartures(config, stop, { now: NOW_MS + 120_000, mono: NOW_MS + 120_000 })).length,
    2,
  );

  // Too old to stand in: the failure shows.
  await assert.rejects(
    fetchDepartures(config, stop, {
      now: NOW_MS + STALE_FEED_MAX_MS + 1000,
      mono: NOW_MS + STALE_FEED_MAX_MS + 1000,
    }),
    GtfsRealtimeDecodeError,
  );
  // Without a good read before, it shows at once.
  clearRealtimeCache();
  await assert.rejects(
    fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS }),
    GtfsRealtimeDecodeError,
  );
});

test('a trip Transitous has not listed gets the only direction of its route', () => {
  const board = departuresFromFeed(
    {
      stopTimes: [
        {
          stopId: 'A_13714',
          routeId: 'A_001',
          tripId: 'unlisted',
          tripScheduleRelationship: 0,
          scheduleRelationship: 0,
          arrival: { time: NOW + 120 },
        },
      ],
    },
    { id: '760-07', routes: [] },
    NOW,
  );
  // Nothing described yet: no direction rather than a wrong one.
  assert.equal(board[0].headsign, '');
});

test('an open feed failing is not about a key', async () => {
  stubFetch({ [FEED]: { status: 403, body: 'Forbidden: key' } });
  await assert.rejects(
    fetchDepartures(config, config.watched.stops[0], { now: NOW_MS, mono: NOW_MS }),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.userMessage, undefined);
      return true;
    },
  );
  assert.equal(realtimeErrorFor(503, 'Service Unavailable', 'x').userMessage, undefined);
});

test('a network error is reported, and a key would be redacted', async () => {
  globalThis.fetch = async (url, options) => {
    throw new Error(`connect ECONNREFUSED ${url} ${JSON.stringify(options.headers)}`);
  };
  await assert.rejects(
    fetchDepartures(config, config.watched.stops[0], { now: NOW_MS, mono: NOW_MS }),
    (err) => err instanceof RealtimeApiError && /unreachable/.test(err.message),
  );
  assert.equal(redact('a k3y b k3y', 'k3y'), 'a *** b ***');
  assert.equal(redact('text', ''), 'text');
});

test('a trip on a detour, listed twice, is one departure with its route', async () => {
  stubFetch({
    [FEED]: encodeFeed({
      timestamp: NOW,
      entities: [
        {
          // The detour first: named by the trip it modifies, without a route.
          tripUpdate: {
            trip: { affectedTripId: 'T9' },
            stopTimeUpdates: [{ stopId: '13718', arrival: { time: NOW + 300 } }],
          },
        },
        {
          tripUpdate: {
            trip: { tripId: 'T9', routeId: '130' },
            stopTimeUpdates: [{ stopId: '13718', arrival: { time: NOW + 300 } }],
          },
        },
      ],
    }),
  });
  const board = await fetchDepartures(config, config.watched.stops[0], {
    now: NOW_MS,
    mono: NOW_MS,
  });
  assert.deepEqual(
    board.map((departure) => [departure.tripId, departure.route]),
    [['A_T9', '130']],
  );
});

test('a wall clock set back an hour neither keeps the feed fresh nor reads it early', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  const stop = config.watched.stops[0];
  await fetchDepartures(config, stop, { now: NOW_MS, mono: 1_000 });
  // An hour back on the wall clock, a minute later on the monotonic one: read.
  await fetchDepartures(config, stop, { now: NOW_MS - 3_600_000, mono: 61_000 });
  assert.equal(calls.length, 2);
  // 5 min forward on the wall clock (ten would make the feed look dead),
  // 10 s later: not read again.
  await fetchDepartures(config, stop, { now: NOW_MS + 300_000, mono: 71_000 });
  assert.equal(calls.length, 2);
});

test('the feed is never read again under 26 s, the minimum interval included', async () => {
  // A 20 s interval asked for is raised to the 30 s floor of the open data.
  const fast = normalizeConfig({ stops: '760-09', departures_poll_frequency: 20 });
  assert.equal(fast.departures_poll_frequency, 30);
  const calls = stubFetch({ [FEED]: feed() });
  await getTripUpdates(fast, { now: NOW_MS, mono: 0 });
  await getTripUpdates(fast, { now: NOW_MS + 25_900, mono: 25_900 });
  assert.equal(calls.length, 1);
  assert.equal(FEED_REBUILD_MS, 30_000);
  // Under the 27 s the poll schedule lets a 30 s device through again.
  await getTripUpdates(fast, { now: NOW_MS + 26_000, mono: 26_000 });
  assert.equal(calls.length, 2);
});

// --- Cadence (review r1, I2 and M6) -------------------------------------------

/**
 * Ticks of a device on a controlled monotonic clock, as pollDevice runs them:
 * the schedule decides, and a due stop reads the departures (a few ms later).
 * Returns the instants of the network reads.
 */
async function readsOnTicks(ticks, intervalMs, read) {
  clearPollSchedule();
  const reads = [];
  for (const at of ticks) {
    if (!dueForRead('transit-stop:760-09', intervalMs, at)) continue;
    const before = reads.length;
    if (await read(at + 5)) reads.push(at);
    assert.ok(reads.length - before <= 1);
  }
  clearPollSchedule();
  return reads;
}

test('a 60 s refresh reads the feed every 60 s, never 120 s (tick jitter, second trigger)', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  const stop = config.watched.stops[0];
  const read = async (mono) => {
    const before = calls.length;
    await fetchDepartures(config, stop, { now: NOW_MS, mono });
    return calls.length > before;
  };
  const gaps = (reads) => reads.slice(1).map((at, i) => at - reads[i]);
  // The internal loop alone: the first read at start, then ticks that drift a
  // few ms under the minute (59.97 s, as measured in the review).
  const loop = Array.from({ length: 10 }, (_, k) => k * 59_970);
  const alone = await readsOnTicks(loop, 60_000, read);
  assert.equal(alone.length, 10, `reads at ${alone}`);
  assert.ok(
    gaps(alone).every((gap) => gap < 61_000),
    `gaps ${gaps(alone)}`,
  );
  // With the core ticking too, 30 s or 57 s after the loop.
  for (const shift of [30_000, 57_000]) {
    clearRealtimeCache();
    const both = [...loop, ...loop.map((at) => at + shift)].sort((a, b) => a - b);
    const reads = await readsOnTicks(both, 60_000, read);
    assert.ok(
      gaps(reads).every((gap) => gap >= 54_000 && gap < 61_000),
      `${shift}: ${gaps(reads)}`,
    );
    assert.ok(reads.length >= 9, `${shift}: ${reads.length} reads`);
  }
});

test('a 5-minute source ticked twice a minute is read every 300 s, not 270 s', async () => {
  assert.equal(readFloorMs(60_000), 55_000);
  assert.equal(readFloorMs(300_000), 295_000);
  assert.equal(readFloorMs(200), 180);
  const loop = Array.from({ length: 11 }, (_, k) => k * 60_000);
  const both = [...loop, ...loop.map((at) => at + 30_000)].sort((a, b) => a - b);
  const reads = await readsOnTicks(both, 300_000, async () => true);
  assert.deepEqual(reads, [0, 300_000, 600_000]);
});

// --- Stale feed and JSON answer (review r1, M1 and M4) ------------------------

test('a TripUpdates feed stopped for over 10 min fails with a message, never a stale board', async () => {
  const stop = config.watched.stops[0];
  stubFetch({ [FEED]: feed(NOW - DEAD_FEED_SECONDS - 60) });
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS, mono: 0 }), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(err.userMessage.en, /not been updated for 11 min/);
    assert.match(err.userMessage.fr, /11 min/);
    return true;
  });
  clearRealtimeCache();
  restoreFetch();
  stubFetch({ [FEED]: feed(NOW - DEAD_FEED_SECONDS + 60) });
  assert.ok((await fetchDepartures(config, stop, { now: NOW_MS, mono: 0 })).length > 0);
});

test('a JSON answer of the gateway is told as such, never decoded', async () => {
  const body = Buffer.from(feed()).toString('base64');
  stubFetch({ [FEED]: { status: 200, body, headers: { 'Content-Type': 'application/json' } } });
  await assert.rejects(getTripUpdates(config, { fresh: true }), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(err.userMessage.en, /JSON instead of GTFS-Realtime/);
    return true;
  });
});

// --- Devices added within an interval (review r1, M5) -------------------------

test('devices added one after the other, or at once, cost one read of the feed', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  const [first, , other] = config.watched.stops;
  // One stop, then another one added 300 ms later: decoded again, not read.
  const one = await getTripUpdates(config, { now: NOW_MS, mono: 0, stops: [first] });
  const two = await getTripUpdates(config, { now: NOW_MS, mono: 300, stops: [first, other] });
  assert.equal(calls.length, 1);
  assert.ok(!one.stopTimes.some((entry) => entry.stopId === 'A_13714'));
  assert.ok(two.stopTimes.some((entry) => entry.stopId === 'A_13714'));
  // Three sets asked together: one read.
  clearRealtimeCache();
  await Promise.all([
    getTripUpdates(config, { now: NOW_MS, mono: 0, stops: [first] }),
    getTripUpdates(config, { now: NOW_MS, mono: 0, stops: [other] }),
    getTripUpdates(config, { now: NOW_MS, mono: 0, stops: [first, other] }),
  ]);
  assert.equal(calls.length, 2);
});

// --- Review r2: M-b, M-c, M-d --------------------------------------------------

test('a failed read is tried again after a minute, never at the full interval', () => {
  for (const intervalMs of [60_000, 300_000]) {
    clearPollSchedule();
    assert.equal(dueForRead('k', intervalMs, 0), true);
    readFailed('k', intervalMs, 0);
    assert.equal(dueForRead('k', intervalMs, 54_999), false, `${intervalMs}: too soon`);
    assert.equal(dueForRead('k', intervalMs, 55_000), true, `${intervalMs}: a minute later`);
  }
  clearPollSchedule();
});

test('the cached feed is not served to another API key', async () => {
  const calls = stubFetch({ [FEED]: feed() });
  await getTripUpdates({ ...config, api_key: 'one' }, { now: NOW_MS, mono: 0 });
  await getTripUpdates({ ...config, api_key: 'one' }, { now: NOW_MS + 1000, mono: 1000 });
  assert.equal(calls.length, 1);
  await getTripUpdates({ ...config, api_key: 'two' }, { now: NOW_MS + 2000, mono: 2000 });
  assert.equal(calls.length, 2);
  // Nor does it stand in for a broken feed read under another key.
  restoreFetch();
  stubFetch({ [FEED]: new Uint8Array(0) });
  await assert.rejects(
    getTripUpdates({ ...config, api_key: 'three' }, { now: NOW_MS + 90_000, mono: 90_000 }),
    GtfsRealtimeDecodeError,
  );
});

test('the last good read stands in for a broken feed for 5 minutes, not longer', async () => {
  let served = feed();
  stubFetch({ [FEED]: () => served });
  const [stop] = config.watched.stops;
  await fetchDepartures(config, stop, { now: NOW_MS, mono: 0 });
  served = new Uint8Array(0);
  const at = (ms) => fetchDepartures(config, stop, { now: NOW_MS, mono: ms });
  assert.equal((await at(299_000)).length, 2);
  await assert.rejects(at(301_000), GtfsRealtimeDecodeError);
});

// --- Kraków: three groups, three feeds ------------------------------------------

/** A feed of one group: `[tripId, routeId | undefined, stopId, minutes]` rows. */
function groupFeed(rows, timestamp = NOW) {
  return encodeFeed({
    timestamp,
    entities: rows.map(([tripId, routeId, stopId, minutes]) => ({
      tripUpdate: {
        trip: { tripId, ...(routeId ? { routeId } : {}) },
        stopTimeUpdates: [{ stopId, departure: { time: NOW + minutes * 60 } }],
      },
    })),
  });
}

test('a pole of buses and trams reads both feeds, each id in its own group', async () => {
  // 802-01 is A 7471 and T stop_203_12519. The bus feed also lists a stop_id
  // "7471"-like number of another group: ids never mix.
  const calls = stubFetch({
    [tripUpdatesPath('A')]: groupFeed([['b1', '125', '7471', 4]]),
    [tripUpdatesPath('T')]: groupFeed([
      ['t1', undefined, 'stop_203_12519', 2],
      ['t2', undefined, '7471', 3],
    ]),
  });
  const mixed = normalizeConfig({ stops: '802-01' });
  const board = await fetchDepartures(mixed, mixed.watched.stops[0], {
    now: NOW_MS,
    mono: NOW_MS,
  });
  assert.deepEqual(
    board.map((departure) => [departure.tripId, departure.route, departure.minutes]),
    [
      ['T_t1', '', 2],
      ['A_b1', '125', 4],
    ],
  );
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname).sort(), [
    tripUpdatesPath('A'),
    tripUpdatesPath('T'),
  ]);
  // A tram stop reads the tram feed only; a Mobilis stop the Mobilis feed only.
  clearRealtimeCache();
  restoreFetch();
  const tramCalls = stubFetch({
    [tripUpdatesPath('T')]: groupFeed([['t1', undefined, 'stop_335_260819', 2]]),
    [tripUpdatesPath('M')]: groupFeed([['m1', '184', '3331', 6]]),
  });
  const two = normalizeConfig({ stops: '760-01, 802-09' });
  const [tram, mobilis] = two.watched.stops;
  assert.equal((await fetchDepartures(two, tram, { now: NOW_MS, mono: NOW_MS })).length, 1);
  const bus = await fetchDepartures(two, mobilis, { now: NOW_MS, mono: NOW_MS });
  assert.deepEqual(
    bus.map((departure) => [departure.route, departure.minutes]),
    [['184', 6]],
  );
  // One read per group for both stops.
  assert.equal(tramCalls.length, 2);
});

test('one group failing fails the stops it serves, never a board without it', async () => {
  stubFetch({
    [tripUpdatesPath('A')]: groupFeed([['b1', '125', '7471', 4]]),
    [tripUpdatesPath('T')]: { status: 503, body: 'down' },
  });
  const mixed = normalizeConfig({ stops: '802-01, 760-09' });
  const [pole, busOnly] = mixed.watched.stops;
  await assert.rejects(fetchDepartures(mixed, pole, { now: NOW_MS, mono: NOW_MS }));
  // A stop of the bus group only does not depend on the trams.
  clearRealtimeCache();
  assert.deepEqual(
    await fetchDepartures(mixed, busOnly, { now: NOW_MS, mono: NOW_MS, stops: [busOnly] }),
    [],
  );
  // A tram feed stopped for over 10 minutes fails the pole too, even with a
  // live bus feed (the oldest header decides).
  restoreFetch();
  clearRealtimeCache();
  stubFetch({
    [tripUpdatesPath('A')]: groupFeed([['b1', '125', '7471', 4]]),
    [tripUpdatesPath('T')]: groupFeed([], NOW - 11 * 60),
  });
  await assert.rejects(
    fetchDepartures(mixed, pole, { now: NOW_MS, mono: NOW_MS, stops: [pole] }),
    /11 minutes old/,
  );
  // A feed without a header: no age, no board.
  restoreFetch();
  clearRealtimeCache();
  stubFetch({
    [tripUpdatesPath('A')]: encodeFeed({ entities: [] }),
    [tripUpdatesPath('T')]: groupFeed([]),
  });
  await assert.rejects(
    fetchDepartures(mixed, pole, { now: NOW_MS, mono: NOW_MS, stops: [pole] }),
    (err) => err instanceof RealtimeApiError && /aucun passage/.test(err.userMessage.fr),
  );
});

test('a filtered tram stop whose trips name no known line is unknown, never "no departure"', async () => {
  stubFetch({
    [tripUpdatesPath('T')]: groupFeed([['t1', undefined, 'stop_335_260819', 2]]),
  });
  const filtered = normalizeConfig({ stops: '760-01@3' });
  await assert.rejects(
    fetchDepartures(filtered, filtered.watched.stops[0], { now: NOW_MS, mono: NOW_MS }),
    (err) => {
      assert.deepEqual(err.userMessage, UNKNOWN_ROUTES_MESSAGE);
      return true;
    },
  );
});

test('I2: a bus line missing from the shipped table shows its number, filtered or not', async () => {
  stubFetch({
    [tripUpdatesPath('A')]: groupFeed([
      ['new', '999', '13718', 5],
      ['old', '130', '13718', 9],
    ]),
  });
  const config = normalizeConfig({ stops: '760-09, 760-09@999, 760-09@304' });
  const [all, nine, other] = config.watched.stops;
  const at = { now: NOW_MS, mono: NOW_MS };
  assert.deepEqual(
    (await fetchDepartures(config, all, at)).map((d) => [d.route, d.minutes]),
    [
      ['999', 5],
      ['130', 9],
    ],
  );
  assert.deepEqual(
    (await fetchDepartures(config, nine, at)).map((d) => d.route),
    ['999'],
  );
  // Another filter: "no departure", never "lines not known".
  assert.deepEqual(await fetchDepartures(config, other, at), []);
});

test('M2: a feed taken off the server says so, and is asked again ever later', async (t) => {
  t.after(() => clearPauses());
  clearPauses();
  const calls = stubFetch({ [tripUpdatesPath('T')]: { status: 404, body: '<html>404</html>' } });
  const config = normalizeConfig({ stops: '760-01' });
  const stop = config.watched.stops[0];
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS }), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(err.userMessage.en, /TripUpdates T feed is not published any more \(HTTP 404\)/);
    assert.match(err.userMessage.fr, /n’est plus publié \(HTTP 404\)/);
    return true;
  });
  // Paused like after a 5xx: no request, the same cause, and when to try.
  const url = NETWORK.realtime.groups.find((group) => group.id === 'T').tripUpdatesUrl;
  assert.ok(pausedFor(url) > PAUSE_MIN_MS * 0.9);
  clearRealtimeCache();
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS }), (err) => {
    assert.match(err.userMessage.en, /not published any more \(HTTP 404\).* Next try in \d+ min\./);
    return true;
  });
  assert.equal(calls.length, 1);
  // A 410 too; a 404 of a source that does not ask for it (a directory) never
  // pauses.
  clearPauses();
  restoreFetch();
  stubFetch({
    [tripUpdatesPath('T')]: { status: 410, body: '' },
    '/elsewhere': { status: 404, body: '' },
  });
  clearRealtimeCache();
  await assert.rejects(fetchDepartures(config, stop, { now: NOW_MS, mono: NOW_MS }), /feed gone/);
  assert.ok(pausedFor(url) > 0);
  const other = new URL('/elsewhere', url).href;
  assert.equal((await request(other)).status, 404);
  assert.equal(pausedFor(other), 0);
});

test('M2: a feed that is not GTFS-Realtime (HTML, cut) says so in the status line', async (t) => {
  t.after(() => clearPauses());
  const config = normalizeConfig({ stops: '760-01' });
  for (const body of ['<html><body>Przerwa techniczna</body></html>', new Uint8Array(0)]) {
    clearRealtimeCache();
    restoreFetch();
    stubFetch({ [tripUpdatesPath('T')]: { status: 200, body } });
    await assert.rejects(
      fetchDepartures(config, config.watched.stops[0], { now: NOW_MS, mono: NOW_MS }),
      (err) => {
        assert.ok(err instanceof GtfsRealtimeDecodeError);
        assert.match(err.userMessage.en, /not a real-time feed/);
        assert.match(
          err.userMessage.fr,
          /pas un flux temps réel|autre chose qu’un flux temps réel/,
        );
        return true;
      },
    );
  }
});
