// -----------------------------------------------------------------------------
// Transitous client: departures of a stop code, route labels, descriptions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearTransitousCache,
  describeStop,
  formatRoutes,
  gtfsId,
  knownStop,
  scheduledDepartures,
  stopTimes,
  tidyHeadsign,
  TransitousError,
} from '../src/api/transitous.js';
import { distanceMeters, stopByCode } from '../src/api/stops.js';
import { NETWORK } from '../src/network.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const HOME = { lat: 43.593809, lon: -79.646228 };
const NOW = Date.UTC(2026, 9, 11, 16, 0, 0);

beforeEach(() => clearTransitousCache());
afterEach(() => restoreFetch());

test('Transitous ids give back the GTFS ids', () => {
  assert.equal(gtfsId('pl-ZTP-Kraków-A_8906'), 'A_8906');
  assert.equal(gtfsId('pl-ZTP-Kraków-T_stop_203_12519'), 'T_stop_203_12519');
  assert.equal(
    gtfsId('20261220_05:25_pl-ZTP-Kraków-T_block_174_trip_3_service_3'),
    'T_block_174_trip_3_service_3',
  );
  assert.equal(gtfsId(undefined), '');
});

test('a stop code is asked by its GTFS id, with a User-Agent', async () => {
  const calls = stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 3 }]) });
  await stopTimes('760-09');
  assert.match(calls[0].url, /stopId=pl-ZTP-Krak%C3%B3w-A_13718&n=10/);
  assert.match(calls[0].headers['User-Agent'], /^gladys-krakow-transit\/.*github\.com/);
  // A pole of two groups is asked by each of its ids.
  await stopTimes('802-01');
  assert.match(calls[1].url, /stopId=pl-ZTP-Krak%C3%B3w-A_7471&n=10/);
  assert.match(calls[2].url, /stopId=pl-ZTP-Krak%C3%B3w-T_stop_203_12519&n=10/);
  await assert.rejects(stopTimes('00000'), TransitousError);
});

test('the departures: route labels from the table, other bays and termini dropped', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 3 },
      {
        minutes: 7,
        routeId: '304',
        shortName: '304',
        headsign: 'Downtown | Macewan',
        delayMinutes: 2,
      },
      // Transitous may answer for a group of stops: the other side of the
      // street is another sign.
      { minutes: 8, stopId: '5833' },
      { minutes: 9, cancelled: true },
      { minutes: 10, pickupType: 'NOT_ALLOWED' },
      // A route the table does not know: the short name, without its zeros.
      {
        minutes: 11,
        routeId: 'new',
        shortName: '0R5',
        headsign: 'Mount Royal U',
        realTime: true,
      },
    ]),
  });
  const { departures } = await stopTimes('760-09');
  assert.deepEqual(
    departures.map(({ route, headsign, delaySeconds, realtime }) => [
      route,
      headsign,
      delaySeconds,
      realtime,
    ]),
    [
      ['130', 'Downtown', 0, false],
      ['304', 'Downtown | Macewan', 120, false],
      ['R5', 'Mount Royal U', 0, true],
    ],
  );
});

test('a departure listed by two ids of the stop is one departure', async () => {
  const run = (day, trip) => `${day}_04:31_${NETWORK.transitousPrefix}${trip}`;
  const list = (later = 0) => {
    const payload = stopTimesPayload(NOW, [
      { minutes: 3, delayMinutes: later },
      // Another bus of the same route at the same minute, then one minute later.
      { minutes: 3 },
      { minutes: 4 },
      // The first one again: a loop, then the same trip the next day.
      { minutes: 23 },
      { minutes: 1443 },
      // Without a trip, nothing tells two departures are one.
      { minutes: 30 },
      { minutes: 30 },
    ]);
    const runs = [
      run('20261011', 'T1'),
      run('20261011', 'T2'),
      run('20261011', 'T3'),
      run('20261011', 'T1'),
      run('20261012', 'T1'),
    ];
    payload.stopTimes.forEach((entry, index) => {
      entry.place.stopId = `${NETWORK.transitousPrefix}A_12975`;
      if (runs[index]) entry.tripId = runs[index];
      else delete entry.tripId;
    });
    return payload;
  };
  let asked = 0;
  // Both ids answer the same list; the estimate moved between the two requests.
  stubFetch({ '/v5/stoptimes': () => list((asked += 1) - 1) });
  const { departures } = await stopTimes('103-05');
  assert.equal(asked, 2);
  assert.deepEqual(
    departures.map(({ tripId, time }) => [tripId, Math.round((time - NOW / 1000) / 60)]),
    [
      ['T1', 3],
      ['T2', 3],
      ['T3', 4],
      ['T1', 23],
      ['', 30],
      ['', 30],
      ['', 30],
      ['', 30],
      ['T1', 1443],
    ],
  );
});

test('headsigns lose the route they repeat', () => {
  assert.equal(tidyHeadsign('3 Main/To Marine Dr Station', '3'), 'Main/To Marine Dr Station');
  assert.equal(tidyHeadsign('Canada Line To YVR-Airport', 'Canada Line'), 'YVR-Airport');
  assert.equal(tidyHeadsign('Mount Royal U', '130'), 'Mount Royal U');
  assert.equal(tidyHeadsign('130', '130'), '130');
  assert.equal(tidyHeadsign('Hospital ~ Hôpital', '45'), 'Hospital / Hôpital');
  assert.equal(tidyHeadsign('East - 114 Queens Quay East towards Carlaw', '114'), 'Carlaw');
  // ETS repeats the route: "9 Southgate". Capitals stay (no title casing).
  assert.equal(tidyHeadsign('9 Southgate', '9'), 'Southgate');
  assert.equal(tidyHeadsign('360 Lewis Farms Super Express', '360'), 'Lewis Farms Super Express');
  assert.equal(tidyHeadsign('UBC', '130'), 'UBC');
  // Kraków headsigns are the destination alone, kept as written.
  assert.equal(
    tidyHeadsign('Marion (continues to Glenelg)', 'G10'),
    'Marion (continues to Glenelg)',
  );
  assert.equal(
    tidyHeadsign('Rostrevor (continues as 530 to City)', 'H30'),
    'Rostrevor (continues as 530 to City)',
  );
  assert.equal(tidyHeadsign('City', 'GAW'), 'City');
  assert.equal(tidyHeadsign('Downtown', '130'), 'Downtown');
});

test('scheduled departures have the shape of the real-time board', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: -5 },
      { minutes: 4, routeId: '304', shortName: '304', headsign: 'Downtown | Macewan' },
      { minutes: 2 },
    ]),
  });
  const { departures: board } = await scheduledDepartures(
    { id: '760-09', routes: [] },
    { now: NOW },
  );
  assert.deepEqual(
    board.map(({ route, minutes, realtime, headsign }) => [route, minutes, realtime, headsign]),
    [
      ['130', 2, false, 'Downtown'],
      ['304', 4, false, 'Downtown | Macewan'],
    ],
  );
  const { departures: filtered } = await scheduledDepartures(
    { id: '760-09', routes: ['304'] },
    { now: NOW },
  );
  assert.deepEqual(
    filtered.map((departure) => departure.route),
    ['304'],
  );
});

test('a stop description is cached for a day, and survives a failed refresh', async () => {
  const calls = stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 1, routeId: '304', shortName: '304', headsign: 'Downtown | Macewan' },
      { minutes: 2 },
      { minutes: 3 },
    ]),
  });
  const description = await describeStop('760-09', { mono: 1000 });
  assert.equal(formatRoutes(description), '130 → Downtown, 304 → Downtown | Macewan');
  assert.equal(description.name, 'Dworzec Główny Zachód 09');
  // The trips seen at the stop name the route of a bare real-time prediction.
  assert.deepEqual(description.trips.get('T0'), { route: '304', headsign: 'Downtown | Macewan' });
  await describeStop('760-09', { mono: 1000 + 3_600_000 });
  assert.equal(calls.length, 1);
  assert.equal(knownStop('760-09'), description);

  restoreFetch();
  stubFetch({ '/v5/stoptimes': { status: 503, body: 'down' } });
  const stale = await describeStop('760-09', { mono: 1000 + 2 * 86_400_000 });
  assert.equal(stale, description);
  assert.equal(await describeStop('00000', { mono: 1000 }), null);
});

test('a route serving both directions lists both', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 1, headsign: 'West' },
      { minutes: 2, headsign: 'East' },
      { minutes: 3, headsign: 'West' },
    ]),
  });
  assert.equal(formatRoutes(await describeStop('760-09', { mono: 1000 })), '130 → West/East');
});

test('distances', () => {
  assert.equal(distanceMeters(HOME, HOME), 0);
  const oneKmNorth = { lat: HOME.lat + 1 / 111.2, lon: HOME.lon };
  assert.ok(Math.abs(distanceMeters(HOME, oneKmNorth) - 1000) < 5);
});

test('a headsign without a hook of the network is kept as written', () => {
  // Kraków has no headsign hook: a direction-like first letter stays.
  assert.equal(NETWORK.tidyHeadsign, undefined);
  assert.equal(tidyHeadsign('W Mall', ''), 'W Mall');
  assert.equal(tidyHeadsign('10 North Service Rd', '10'), 'North Service Rd');
  assert.equal(tidyHeadsign('', '10'), '');
});

test('a hostile headsign is cut and read in linear time', () => {
  const hostile = `a${' '.repeat(80_000)}b`;
  const started = performance.now();
  const value = tidyHeadsign(hostile, '10');
  assert.ok(performance.now() - started < 300, 'quadratic regex');
  assert.ok(value.length <= 200);
  assert.equal(tidyHeadsign(`x${' '.repeat(1000)}~ y`, '').length <= 200, true);
});

test('the stop description ages on the monotonic clock, never on the wall clock', async (t) => {
  const calls = stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 1 }]) });
  await describeStop('760-09', { mono: 5_000_000 });
  // A wall clock jumping a day ahead ages nothing.
  t.mock.method(Date, 'now', () => NOW + 86_400_000 * 3);
  await describeStop('760-09', { mono: 5_000_000 + 1000 });
  assert.equal(calls.length, 1);
  // A time before the recorded one is stale, never fresh.
  await describeStop('760-09', { mono: 4_000_000 });
  assert.equal(calls.length, 2);
  await describeStop('760-09', { mono: 4_000_000 + 2000 });
  assert.equal(calls.length, 2);
});

/**
 * Transitous at a crossing: it answers for the stops around too, soonest first and
 * `n` at most, unless asked for this stop only (as measured on 2026-12-31).
 */
const crossing = (own) => (href) => {
  const query = new URL(href).searchParams;
  const alone = query.get('radius') === '1' && query.get('exactRadius') === 'true';
  const busy = Array.from({ length: 30 }, (_, i) => ({ minutes: 1 + 3 * i, stopId: 'busy' }));
  const listed = [...own, ...(alone ? [] : busy)].sort((a, b) => a.minutes - b.minutes);
  return stopTimesPayload(NOW, listed.slice(0, Number(query.get('n'))));
};

test('a quiet stop next to a busy one shows its own departures, in one request', async () => {
  // Rondo Matecznego 05, next to a busy stop.
  const own = [{ minutes: 125, stopId: stopByCode('558-05').query[0] }];
  const calls = stubFetch({ '/v5/stoptimes': crossing(own) });
  assert.equal((await stopTimes('558-05')).departures.length, 1);
  assert.equal(calls.length, 1);
  assert.notEqual(formatRoutes(await describeStop('558-05')), '');
});

test('a station is asked with its platforms, a code of several poles pole by pole', async () => {
  const stop = stopByCode('558-05');
  const { ids, query } = stop;
  const calls = stubFetch({ '/v5/stoptimes': crossing([]) });
  const alone = () =>
    calls.splice(0).map(({ url }) => new URL(url).searchParams.get('exactRadius') === 'true');
  try {
    stop.ids = [...query, 'platform'];
    await stopTimes('558-05');
    assert.deepEqual(alone(), [false]);
    stop.query = [...query, 'platform'];
    await stopTimes('558-05');
    assert.deepEqual(alone(), [true, true]);
  } finally {
    Object.assign(stop, { ids, query });
  }
});
