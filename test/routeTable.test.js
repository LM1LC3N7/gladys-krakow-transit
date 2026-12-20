// -----------------------------------------------------------------------------
// src/api/routeTable.js: the tram route table of the day, read from the tram
// GTFS archive (its trip_ids are numbered anew with each version, and the tram
// feed names no route_id), its copy in /data, and the pace of its requests.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import {
  ARCHIVE_TIMEOUT_MS,
  DATA_TROUBLE_WAIT_MS,
  hasRouteTable,
  loadRouteTable,
  MAX_ARCHIVE_BYTES,
  MAX_SAVED_BYTES,
  MAX_TABLE_FILE_BYTES,
  MAX_TABLE_ROWS,
  pendingLoadRetryMs,
  noteRouteId,
  refreshRouteTable,
  resetRouteTable,
  ROUTE_TABLE_CHECK_MS,
  ROUTE_TABLE_RETRY_MS,
  routeOfTrip,
  runtimeRouteLabel,
  setRouteTableClock,
  setRouteTableDir,
  setRouteTableReader,
  startRouteTable,
  stopRouteTable,
  tableFromArchive,
} from '../src/api/routeTable.js';
import { routeLabel } from '../src/api/stops.js';
import {
  clearRealtimeCache,
  departuresFromFeed,
  fetchDepartures,
  RealtimeApiError,
  UNKNOWN_ROUTES_MESSAGE,
} from '../src/api/realtime.js';
import { normalizeConfig } from '../src/config.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { zipEntries, ZipError } from '../src/api/gtfsZip.js';
import { clearPauses } from '../src/api/http.js';
import { NETWORK } from '../src/network.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { tripUpdatesPath } from './helpers/fixtures.js';
import { gtfsArchive, makeZip } from './helpers/zip.js';

const ARCHIVE = new URL(NETWORK.realtime.routeTable.url).pathname;
const TRIPS = tripUpdatesPath('T');
const STOP = 'T_stop_335_260819';
const silentWarn = console.warn;

let clock;
let dir;

beforeEach(async () => {
  await resetRouteTable();
  clearPauses();
  clock = { mono: 1_000_000, wall: Date.UTC(2026, 11, 9, 12) };
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  dir = await mkdtemp(join(tmpdir(), 'krakow-routes-'));
  setRouteTableDir(dir);
});

afterEach(async () => {
  await stopRouteTable(100);
  await resetRouteTable();
  restoreFetch();
  console.warn = silentWarn;
  await rm(dir, { recursive: true, force: true });
});

const advance = (ms) => {
  clock.mono += ms;
  clock.wall += ms;
};

const ok = (zip = gtfsArchive(), headers = {}) => ({
  status: 200,
  body: new Uint8Array(zip),
  headers: { etag: '"v1"', 'last-modified': 'Fri, 02 Oct 2026 13:47:12 GMT', ...headers },
});

test('the archive gives the label of each route_id and the route of each trip', async () => {
  const table = await tableFromArchive(
    gtfsArchive({
      trips: [
        ['T-1', '9001'],
        ['T-x', 'unknown'],
      ],
    }),
  );
  assert.equal(table.routes.get('9001'), '1');
  assert.equal(table.routes.get('9002'), '10');
  assert.equal(table.trips.get('T-1'), '9001');
  // A trip of a route the archive does not list is dropped.
  assert.equal(table.trips.has('T-x'), false);
  assert.equal(table.feedVersion, '2027 Winter');
  await assert.rejects(tableFromArchive(makeZip({ 'stops.txt': 'stop_id\n1\n' })), /routes\.txt/);
});

test('started on an empty /data: read once, labels and trips of the day, saved', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(calls.length, 1);
  assert.match(calls[0].headers['User-Agent'], /^gladys-krakow-transit\//);
  assert.equal(calls[0].headers['If-None-Match'], undefined);
  assert.equal(hasRouteTable(), true);
  // The table of the day wins over the shipped one.
  assert.equal(runtimeRouteLabel('T_9002'), '10');
  assert.equal(routeLabel('T_9002'), '10');
  assert.equal(routeLabel('T_route_55'), '3');
  assert.equal(routeOfTrip('T_T-10'), 'T_9002');
  const saved = JSON.parse(await readFile(join(dir, 'route-table.json'), 'utf8'));
  assert.equal(saved.table.routes['9003'], '20');
  assert.deepEqual(saved.table.trips['9001'], ['T-1']);
  assert.equal(saved.attemptedAt, clock.wall);
  assert.equal(saved.table.etag, '"v1"');
});

test('checked once a day at most, conditionally; a 304 keeps the table', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  advance(ROUTE_TABLE_CHECK_MS - 60_000);
  await refreshRouteTable();
  assert.equal(calls.length, 1);
  advance(60_000);
  stubFetch({ [ARCHIVE]: { status: 304, body: '' } });
  const again = stubFetch({ [ARCHIVE]: { status: 304, body: '' } });
  await refreshRouteTable();
  assert.equal(again.length, 1);
  assert.equal(again[0].headers['If-None-Match'], '"v1"');
  assert.equal(again[0].headers['If-Modified-Since'], 'Fri, 02 Oct 2026 13:47:12 GMT');
  assert.equal(runtimeRouteLabel('T_9002'), '10');
  // The 304 counts as a check: nothing for another day.
  advance(ROUTE_TABLE_CHECK_MS - 1);
  await refreshRouteTable();
  assert.equal(again.length, 1);
});

test('a failure is tried again an hour later, never sooner; the shipped table stands in', async () => {
  console.warn = () => {};
  const calls = stubFetch({ [ARCHIVE]: { status: 404, body: '<html>gone</html>' } });
  await startRouteTable();
  assert.equal(calls.length, 1);
  assert.equal(hasRouteTable(), false);
  assert.equal(routeLabel('T_route_55'), '3');
  advance(ROUTE_TABLE_RETRY_MS - 1);
  await refreshRouteTable();
  noteRouteId('T_424242');
  await refreshRouteTable({ soon: true });
  assert.equal(calls.length, 1);
  advance(1);
  const next = stubFetch({ [ARCHIVE]: ok() });
  await refreshRouteTable();
  assert.equal(next.length, 1);
  assert.equal(routeLabel('T_9001'), '1');
});

test('a route_id no table knows asks the archive early, an hour after the last try at most', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  // A known route asks nothing.
  noteRouteId('T_9002');
  await refreshRouteTable();
  assert.equal(calls.length, 1);
  advance(ROUTE_TABLE_RETRY_MS - 1);
  noteRouteId('T_424242');
  await refreshRouteTable({ soon: true });
  assert.equal(calls.length, 1);
  advance(1);
  const next = stubFetch({
    [ARCHIVE]: ok(
      gtfsArchive({
        routes: [
          ['424242', '10'],
          ['424243', '20'],
        ],
        trips: [],
        version: '2027 Spring',
      }),
      { etag: '"v2"' },
    ),
  });
  noteRouteId('T_424242');
  await refreshRouteTable({ soon: true });
  assert.equal(next.length, 1);
  assert.equal(runtimeRouteLabel('T_424242'), '10');
  // The table of the previous service change stays as the previous one
  // (review r1, I4): its ids still read, the new ones first.
  assert.equal(runtimeRouteLabel('T_9002'), '10');
  assert.equal(routeOfTrip('T_T-10'), 'T_9002');
});

test('a restart reads /data: no request for a table checked today, nor within an hour of a try', async () => {
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  await stopRouteTable();
  await resetRouteTable();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  advance(2 * 60 * 60_000);
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(calls.length, 0);
  assert.equal(runtimeRouteLabel('T_9002'), '10');
  assert.equal(routeOfTrip('T_T-1'), 'T_9001');

  // A run whose try failed: the next run waits for the hour too.
  console.warn = () => {};
  await stopRouteTable();
  await resetRouteTable();
  await rm(join(dir, 'route-table.json'));
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  const failing = stubFetch({ [ARCHIVE]: { status: 503, body: '' } });
  await startRouteTable();
  assert.equal(failing.length, 1);
  await stopRouteTable();
  await resetRouteTable();
  clearPauses();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  advance(10 * 60_000);
  const after = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(after.length, 0);
});

test('/data truncated, a folder, too big, or dated in the future: ignored, no crash', async () => {
  console.warn = () => {};
  const file = join(dir, 'route-table.json');
  // The archive answers 404: a table could only come from the bad file.
  const restart = async () => {
    await stopRouteTable(100);
    await resetRouteTable();
    setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
    stubFetch({ [ARCHIVE]: { status: 404, body: '' } });
    await startRouteTable();
  };
  for (const bad of [
    '{"version":1,"table":{"rou',
    JSON.stringify({ table: { routes: { 1: '' } } }),
    ' '.repeat(MAX_SAVED_BYTES + 1),
  ]) {
    await writeFile(file, bad);
    await restart();
    assert.equal(hasRouteTable(), false);
  }
  await rm(file);
  await mkdir(file);
  await restart();
  assert.equal(hasRouteTable(), false);
  await stopRouteTable(100);
  await resetRouteTable();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  await rm(file, { recursive: true });
  // An attempt dated after now (a clock set back) does not hold the read.
  await writeFile(file, JSON.stringify({ version: 1, attemptedAt: clock.wall + 3_600_000 }));
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(calls.length, 1);
});

test('an archive too big or broken is refused, and tried again an hour later', async () => {
  console.warn = () => {};
  // A valid archive announced too big: refused before it is read.
  const calls = stubFetch({
    [ARCHIVE]: {
      status: 200,
      body: new Uint8Array(gtfsArchive()),
      headers: { 'content-length': String(MAX_ARCHIVE_BYTES + 1) },
    },
  });
  await startRouteTable();
  assert.equal(calls.length, 1);
  assert.equal(hasRouteTable(), false);
  advance(ROUTE_TABLE_RETRY_MS);
  const broken = stubFetch({ [ARCHIVE]: ok(Buffer.from('not a zip at all, sorry')) });
  await refreshRouteTable();
  assert.equal(broken.length, 1);
  assert.equal(hasRouteTable(), false);
});

test('a stop during the save of the attempt: the archive is not asked', async () => {
  console.warn = () => {};
  const calls = stubFetch({ [ARCHIVE]: { status: 404, body: '' } });
  await startRouteTable();
  assert.equal(calls.length, 1);
  advance(ROUTE_TABLE_RETRY_MS);
  const pending = refreshRouteTable();
  await stopRouteTable();
  await pending;
  assert.equal(calls.length, 1);
});

test('stopped: nothing is asked any more, and the stop never waits without end', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await stopRouteTable(50);
  noteRouteId('T_424242');
  await refreshRouteTable({ soon: true });
  assert.equal(calls.length, 0);
});

test('a trip without its route_id gets it from the table; the label is the one of the day', async () => {
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  const now = 1_800_000_000;
  const board = departuresFromFeed(
    {
      stopTimes: [
        { stopId: STOP, tripId: 'T_T-10', departure: { time: now + 120 } },
        { stopId: STOP, tripId: 'T_T-1', routeId: 'T_9001', departure: { time: now + 300 } },
      ],
    },
    { id: '760-01', routes: [] },
    now,
  );
  assert.deepEqual(
    board.map((departure) => departure.route),
    ['10', '1'],
  );
});

test('the ZIP reader refuses offsets out of bounds and files inflating past the bound', () => {
  const zip = makeZip({ 'routes.txt': 'route_id\n1\n' });
  // The central directory points past the end.
  const lying = Buffer.from(zip);
  lying.writeUInt32LE(zip.length + 100, zip.length - 6);
  assert.throws(() => zipEntries(lying), ZipError);
  // A local offset past the end, read on demand.
  const far = Buffer.from(zip);
  const central = far.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  far.writeUInt32LE(0x7fffffff, central + 42);
  assert.throws(() => zipEntries(far).get('routes.txt')(), ZipError);
  // A small deflated file of 2 MB of zeros, bounded at 1 MB.
  const bomb = makeZip({ 'trips.txt': '0'.repeat(2 * 1024 * 1024) });
  assert.throws(
    () => zipEntries(bomb, { maxInflatedBytes: 1024 * 1024 }).get('trips.txt')(),
    ZipError,
  );
  assert.ok(deflateRawSync(Buffer.alloc(10)).length > 0);
});

// --- Review r1 ------------------------------------------------------------------

/** A tram feed at Dworzec Główny Zachód 01 (stop_335_260819), dated now. */
function tripsFeed(now, updates) {
  return encodeFeed({
    timestamp: now,
    entities: updates.map(([tripId, routeId, minutes]) => ({
      tripUpdate: {
        trip: { tripId, ...(routeId ? { routeId } : {}) },
        stopTimeUpdates: [{ stopId: 'stop_335_260819', departure: { time: now + minutes * 60 } }],
      },
    })),
  });
}

const spring = () =>
  gtfsArchive({
    routes: [
      ['424201', '01'],
      ['424210', '10'],
    ],
    trips: [
      ['N-1', '424201'],
      ['N-10', '424210'],
    ],
    version: '2027 Spring',
  });

test('I1: a route_id unknown to the departures or the alerts asks the archive, once an hour', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(calls.length, 1);
  advance(ROUTE_TABLE_RETRY_MS);
  const now = 1_800_000_000;
  // Through departuresFromFeed, not by hand.
  departuresFromFeed(
    {
      stopTimes: [{ stopId: STOP, tripId: 'T_X', routeId: 'T_777', departure: { time: now + 60 } }],
    },
    { id: '760-01', routes: [] },
    now,
  );
  await refreshRouteTable();
  assert.equal(calls.length, 2);
  // A tram trip the table does not know, within the hour: nothing more.
  const unknownTrip = () =>
    departuresFromFeed(
      { stopTimes: [{ stopId: STOP, tripId: 'T_Y', departure: { time: now + 60 } }] },
      { id: '760-01', routes: [] },
      now,
    );
  unknownTrip();
  await refreshRouteTable();
  assert.equal(calls.length, 2);
  advance(ROUTE_TABLE_RETRY_MS - 1);
  unknownTrip();
  await refreshRouteTable();
  assert.equal(calls.length, 2);
  advance(1);
  unknownTrip();
  await refreshRouteTable();
  assert.equal(calls.length, 3);
  // A bus route or trip is never the tram table's business.
  advance(ROUTE_TABLE_RETRY_MS);
  departuresFromFeed(
    {
      stopTimes: [
        { stopId: 'A_13718', tripId: 'A_Z', routeId: 'A_999', departure: { time: now + 60 } },
      ],
    },
    { id: '760-09', routes: [] },
    now,
  );
  await refreshRouteTable();
  assert.equal(calls.length, 3);
});

test('I2: an archive inflating past the bound is refused as a stream, the memory kept', async () => {
  console.warn = () => {};
  // 44 KB of ZIP, 30 MB of trips.txt once inflated (the review's archive).
  const row = '9001,1,T-0000000001\n';
  const big =
    'route_id,service_id,trip_id\n' + row.repeat(Math.ceil((30 * 1024 * 1024) / row.length));
  const longField = 'route_id,service_id,trip_id\n' + 'x'.repeat(MAX_TABLE_FILE_BYTES + 1);
  const routes = 'route_id,route_short_name\n9001,01\n';
  globalThis.gc?.();
  const before = process.memoryUsage().rss;
  for (const [label, trips, pattern] of [
    ['30 MB of rows', big, /more than 100000 rows|bytes once inflated/],
    ['one field past the bound', longField, /bytes once inflated/],
  ]) {
    const zip = makeZip({ 'routes.txt': routes, 'trips.txt': trips });
    assert.ok(zip.length < MAX_ARCHIVE_BYTES, label);
    await assert.rejects(tableFromArchive(zip), pattern, label);
  }
  // The rows are bounded on their own (100,000 short rows: 2 MB).
  const many = 'route_id,service_id,trip_id\n' + '9001,1,T\n'.repeat(MAX_TABLE_ROWS + 1);
  await assert.rejects(
    tableFromArchive(makeZip({ 'routes.txt': routes, 'trips.txt': many })),
    /more than 100000 rows/,
  );
  // routes.txt has the same bounds.
  await assert.rejects(
    tableFromArchive(makeZip({ 'routes.txt': 'route_id\n' + '1\n'.repeat(MAX_TABLE_ROWS + 1) })),
    /routes\.txt: more than/,
  );
  // Stored (not deflated) past the bound: refused too.
  await assert.rejects(
    tableFromArchive(makeZip({ 'routes.txt': routes, 'trips.txt': longField }, { deflate: false })),
    /bytes once inflated/,
  );
  const grown = process.memoryUsage().rss - before;
  assert.ok(grown < 150 * 1024 * 1024, `rss grew by ${Math.round(grown / 1048576)} MB`);

  // Through the run: refused, the shipped table stands in, an hour later again.
  const calls = stubFetch({
    [ARCHIVE]: ok(makeZip({ 'routes.txt': routes, 'trips.txt': big })),
  });
  await startRouteTable();
  assert.equal(calls.length, 1);
  assert.equal(hasRouteTable(), false);
  advance(ROUTE_TABLE_RETRY_MS);
  await refreshRouteTable();
  assert.equal(calls.length, 2);
});

test('I2: quoted fields, CRLF, BOM and columns in any order read as by parseCsv', async () => {
  const zip = makeZip({
    'routes.txt':
      '\uFEFFroute_long_name,route_id,route_short_name\r\n"KING, ""EAST""",9001,01\r\n\r\nB,9002,"10"\r\n',
    'trips.txt': 'trip_id,route_id\n"T,1",9001\nT-10,9002',
  });
  const table = await tableFromArchive(zip, {});
  assert.deepEqual(
    [...table.routes],
    [
      ['9001', '1'],
      ['9002', '10'],
    ],
  );
  assert.deepEqual(
    [...table.trips],
    [
      ['T,1', '9001'],
      ['T-10', '9002'],
    ],
  );
});

test('m2: the archive is bounded at 24 MB as it streams, without Content-Length', async () => {
  console.warn = () => {};
  const realFetch = globalThis.fetch;
  let pulled = 0;
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        // Finite (8 MB past the bound), so an unbounded mutant fails, never
        // fills the memory.
        pull(controller) {
          if (pulled >= MAX_ARCHIVE_BYTES + 8 * 1024 * 1024) return controller.close();
          pulled += 1024 * 1024;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      }),
      { status: 200 },
    );
  try {
    await startRouteTable();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(hasRouteTable(), false);
  assert.ok(pulled > MAX_ARCHIVE_BYTES, 'read up to the bound');
  assert.ok(pulled <= MAX_ARCHIVE_BYTES + 4 * 1024 * 1024, `cut at the bound (${pulled})`);
  assert.equal(MAX_ARCHIVE_BYTES, 24 * 1024 * 1024);
});

test('m2: the archive is given 2 minutes, not the 10 s of a feed', async () => {
  const realTimeout = AbortSignal.timeout;
  const asked = [];
  AbortSignal.timeout = (ms) => {
    asked.push(ms);
    return realTimeout.call(AbortSignal, ms);
  };
  try {
    stubFetch({ [ARCHIVE]: ok() });
    await startRouteTable();
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  assert.equal(ARCHIVE_TIMEOUT_MS, 120_000);
  assert.deepEqual(asked, [ARCHIVE_TIMEOUT_MS]);
});

test('m2: a table read in this run is not overwritten by the copy of /data read later', async () => {
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(runtimeRouteLabel('T_9002'), '10');
  await writeFile(
    join(dir, 'route-table.json'),
    JSON.stringify({
      version: 1,
      attemptedAt: clock.wall,
      checkedAt: clock.wall,
      table: { routes: { 5555: '99' }, trips: { 5555: ['OLD'] } },
    }),
  );
  await loadRouteTable();
  assert.equal(runtimeRouteLabel('T_9002'), '10');
  assert.equal(runtimeRouteLabel('T_5555'), null);
  assert.equal(routeOfTrip('T_OLD'), null);
});

test('I4: the new archive before the feeds switch: the previous table names the old trips', async () => {
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  advance(ROUTE_TABLE_CHECK_MS);
  stubFetch({ [ARCHIVE]: ok(spring(), { etag: '"v2"' }) });
  await refreshRouteTable();
  assert.equal(runtimeRouteLabel('T_424210'), '10');
  const now = 1_800_000_000;
  const board = (routes) =>
    departuresFromFeed(
      {
        stopTimes: [
          // The feed still on the old ids, one trip without its route_id.
          { stopId: STOP, tripId: 'T_T-10', departure: { time: now + 120 } },
          { stopId: STOP, tripId: 'T_T-1', routeId: 'T_9001', departure: { time: now + 300 } },
        ],
      },
      { id: '760-01', routes },
      now,
    ).map((departure) => departure.route);
  assert.deepEqual(board([]), ['10', '1']);
  assert.deepEqual(board(['10']), ['10']);

  // A restart keeps the previous table (from /data).
  await stopRouteTable();
  await resetRouteTable();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  const none = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(none.length, 0);
  assert.deepEqual(board(['10']), ['10']);

  // The same version served again keeps it; the next version replaces it.
  advance(ROUTE_TABLE_CHECK_MS);
  stubFetch({ [ARCHIVE]: ok(spring(), { etag: '"v2b"' }) });
  await refreshRouteTable();
  assert.equal(routeOfTrip('T_T-10'), 'T_9002');
  advance(ROUTE_TABLE_CHECK_MS);
  stubFetch({
    [ARCHIVE]: ok(
      gtfsArchive({ routes: [['555', '10']], trips: [['S-10', '555']], version: '2027 Summer' }),
      { etag: '"v3"' },
    ),
  });
  await refreshRouteTable();
  assert.equal(routeOfTrip('T_T-10'), null);
  assert.equal(routeOfTrip('T_N-10'), 'T_424210');
  assert.equal(routeOfTrip('T_S-10'), 'T_555');
});

test('I4: the feeds switch before the archive: a filtered stop is unknown, never "no departure"', async () => {
  console.warn = () => {};
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  const config = normalizeConfig({ stops: '760-01@10, 760-01' });
  const [filtered, all] = config.watched.stops;
  stubFetch({
    [ARCHIVE]: ok(),
    [TRIPS]: tripsFeed(now, [
      ['N-10', '424210', 5],
      ['N-1', undefined, 8],
    ]),
  });
  await startRouteTable();
  clearRealtimeCache();
  await assert.rejects(fetchDepartures(config, filtered, { now: nowMs }), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.deepEqual(err.userMessage, UNKNOWN_ROUTES_MESSAGE);
    return true;
  });
  // The stop without a filter shows the buses, without their number.
  const unfiltered = await fetchDepartures(config, all, { now: nowMs });
  assert.deepEqual(
    unfiltered.map((departure) => [departure.route, departure.minutes]),
    [
      ['', 5],
      ['', 8],
    ],
  );
  // A departure of a known route at the filtered stop is published as it is.
  restoreFetch();
  stubFetch({
    [ARCHIVE]: ok(),
    [TRIPS]: tripsFeed(now, [
      ['T-10', '9002', 3],
      ['N-10', '424210', 5],
    ]),
  });
  clearRealtimeCache();
  assert.deepEqual(
    (await fetchDepartures(config, filtered, { now: nowMs })).map((d) => d.route),
    ['10'],
  );
  // No departure at all at the filtered stop is "no departure".
  restoreFetch();
  stubFetch({ [ARCHIVE]: ok(), [TRIPS]: tripsFeed(now, []) });
  clearRealtimeCache();
  assert.deepEqual(await fetchDepartures(config, filtered, { now: nowMs }), []);

  // The new archive read (an hour after the last try): the 10 is back.
  restoreFetch();
  advance(ROUTE_TABLE_RETRY_MS);
  stubFetch({
    [ARCHIVE]: ok(spring(), { etag: '"v2"' }),
    [TRIPS]: tripsFeed(now, [
      ['N-10', '424210', 5],
      ['N-1', undefined, 8],
    ]),
  });
  clearRealtimeCache();
  await refreshRouteTable({ soon: true });
  assert.deepEqual(
    (await fetchDepartures(config, filtered, { now: nowMs })).map((d) => [d.route, d.minutes]),
    [['10', 5]],
  );
});

test('m1: /data unreadable, a restart loop never downloads; 10 minutes of running do', async () => {
  console.warn = () => {};
  await writeFile(join(dir, 'file'), 'x');
  setRouteTableDir(join(dir, 'file', 'data'));
  const calls = stubFetch({ [ARCHIVE]: ok() });
  for (let run = 0; run < 5; run += 1) {
    await startRouteTable();
    await stopRouteTable(100);
    await resetRouteTable();
    setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
    advance(60_000);
  }
  assert.equal(calls.length, 0);
  await startRouteTable();
  advance(DATA_TROUBLE_WAIT_MS - 1);
  await refreshRouteTable({ soon: true });
  assert.equal(calls.length, 0);
  advance(1);
  await refreshRouteTable();
  assert.equal(calls.length, 1);
  assert.equal(runtimeRouteLabel('T_9002'), '10');
});

test('m1: /data failing to read (EIO, EACCES), writes working: the same wait', async () => {
  console.warn = () => {};
  const calls = stubFetch({ [ARCHIVE]: ok() });
  for (const code of ['EIO', 'EACCES', 'EIO']) {
    setRouteTableReader(async () => {
      throw Object.assign(new Error(code), { code });
    });
    await startRouteTable();
    assert.equal(pendingLoadRetryMs(), 10_000, code);
    await stopRouteTable(100);
    await resetRouteTable();
    setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
    advance(60_000);
  }
  assert.equal(calls.length, 0);
  setRouteTableReader(async () => {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  });
  await startRouteTable();
  advance(DATA_TROUBLE_WAIT_MS);
  await refreshRouteTable();
  assert.equal(calls.length, 1);
});

test('m1: /data readable but not writable: the attempt cannot be dated, the same wait', async () => {
  console.warn = () => {};
  // The temporary file is a folder: every write fails, the read finds nothing.
  await mkdir(join(dir, 'route-table.json.tmp'));
  const calls = stubFetch({ [ARCHIVE]: ok() });
  for (let run = 0; run < 3; run += 1) {
    await startRouteTable();
    await stopRouteTable(100);
    await resetRouteTable();
    setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
    advance(60_000);
  }
  assert.equal(calls.length, 0);
  await startRouteTable();
  advance(DATA_TROUBLE_WAIT_MS);
  await refreshRouteTable();
  assert.equal(calls.length, 1);
  assert.equal(hasRouteTable(), true);
  // A healthy /data does not wait.
  await stopRouteTable(100);
  await resetRouteTable();
  await rm(join(dir, 'route-table.json.tmp'), { recursive: true });
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  const healthy = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(healthy.length, 1);
});

test('m3: /data invalid is not read again; unreadable is, ever later up to 5 minutes', async () => {
  console.warn = () => {};
  const file = join(dir, 'route-table.json');
  await writeFile(file, '{"version":1,"table":{"rou');
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(pendingLoadRetryMs(), null);
  // Not held: the download writes the file anew.
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).table.routes['9002'], '10');
  await stopRouteTable(100);
  await resetRouteTable();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });

  await rm(file);
  await mkdir(file);
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  const delays = [pendingLoadRetryMs()];
  for (let i = 0; i < 6; i += 1) {
    await loadRouteTable();
    delays.push(pendingLoadRetryMs());
  }
  assert.deepEqual(delays, [10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
});

test('m4: a table too large for /data is saved without its previous table, then without it', async () => {
  console.warn = () => {};
  const long = (prefix, i) => `${prefix}-${String(i).padStart(58, '0')}`;
  const archive = (prefix, version, count) =>
    gtfsArchive({
      routes: [[`${prefix}R`, '10']],
      trips: Array.from({ length: count }, (_, i) => [long(prefix, i), `${prefix}R`]),
      version,
    });
  const file = join(dir, 'route-table.json');
  const saved = async () => {
    const text = await readFile(file, 'utf8');
    assert.ok(Buffer.byteLength(text) <= MAX_SAVED_BYTES, 'never past the bound');
    return JSON.parse(text);
  };
  stubFetch({ [ARCHIVE]: ok(archive('A', 'v1', 40_000)) });
  await startRouteTable();
  assert.ok((await saved()).table);
  advance(ROUTE_TABLE_CHECK_MS);
  stubFetch({ [ARCHIVE]: ok(archive('B', 'v2', 40_000), { etag: '"v2"' }) });
  await refreshRouteTable();
  // Two tables of 2.7 MB: the previous one stays in memory, not in /data.
  let content = await saved();
  assert.equal(content.previous, null);
  assert.ok(content.table.routes.BR);
  assert.equal(routeOfTrip(`T_${long('A', 7)}`), 'T_AR');
  // One table past the bound: the attempt times only, read back by a restart.
  advance(ROUTE_TABLE_CHECK_MS);
  stubFetch({ [ARCHIVE]: ok(archive('C', 'v3', 70_000), { etag: '"v3"' }) });
  await refreshRouteTable();
  content = await saved();
  assert.equal(content.table, null);
  assert.ok(Number.isFinite(content.attemptedAt));
  await stopRouteTable();
  await resetRouteTable();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  advance(60_000);
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(calls.length, 0, 'the attempt of the last hour holds');
  assert.equal(pendingLoadRetryMs(), null, 'not read again in a loop');
});

/**
 * A tram archive shaped like Kraków's (review r1, I1): trip_ids
 * "block_N_trip_k_service_S", the first trip of every block missing. Block 73
 * runs the 7 (service 3) and the 3 (service 4); block 42 runs two lines.
 */
const blocks = () =>
  gtfsArchive({
    routes: [
      ['route_2', '7'],
      ['route_5', '3'],
    ],
    trips: [
      ['block_73_trip_2_service_3', 'route_2'],
      ['block_73_trip_3_service_3', 'route_2'],
      ['block_73_trip_2_service_4', 'route_5'],
      ['block_42_trip_2_service_3', 'route_2'],
      ['block_42_trip_3_service_3', 'route_5'],
    ],
    version: '20261219',
  });

test('I1: the first trip of a block, missing from the archive, takes the line of its block', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok(blocks()) });
  await startRouteTable();
  assert.equal(calls.length, 1);
  assert.equal(routeOfTrip('T_block_73_trip_2_service_3'), 'T_route_2');
  // Not in the archive: the line of its block and service.
  assert.equal(routeOfTrip('T_block_73_trip_1_service_3'), 'T_route_2');
  assert.equal(routeOfTrip('T_block_73_trip_1_service_4'), 'T_route_5');
  assert.equal(routeLabel(routeOfTrip('T_block_73_trip_1_service_3')), '7');
  // A block of two lines: unknown. A trip after the known ones, a block or a
  // service the archive does not list, any other shape: unknown.
  for (const trip of [
    'T_block_42_trip_1_service_3',
    'T_block_73_trip_9_service_3',
    'T_block_99_trip_1_service_3',
    'T_block_73_trip_1_service_9',
    'T_block_73_1_service_3',
    'A_block_73_trip_1_service_3',
  ]) {
    assert.equal(routeOfTrip(trip), null, trip);
  }

  // A restart reads the table from /data: the blocks come back with it.
  await stopRouteTable();
  await resetRouteTable();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  const none = stubFetch({ [ARCHIVE]: ok(blocks()) });
  await startRouteTable();
  assert.equal(none.length, 0);
  assert.equal(routeOfTrip('T_block_73_trip_1_service_3'), 'T_route_2');
  assert.equal(routeOfTrip('T_block_42_trip_1_service_3'), null);
});

test('I1: a first trip asks no archive; a trip of an unknown block or past the known ones does', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok(blocks()) });
  await startRouteTable();
  advance(ROUTE_TABLE_RETRY_MS);
  const now = 1_800_000_000;
  const seen = (tripId) =>
    departuresFromFeed(
      { stopTimes: [{ stopId: STOP, tripId, departure: { time: now + 60 } }] },
      { id: '760-01', routes: [] },
      now,
    );
  // The first trip of a block of one line, or of two lines: no archive lists
  // it, a new version would not either.
  seen('T_block_73_trip_1_service_3');
  seen('T_block_42_trip_1_service_3');
  await refreshRouteTable();
  assert.equal(calls.length, 1);
  // A trip after the known ones of its block: a new version, asked early.
  seen('T_block_73_trip_9_service_3');
  await refreshRouteTable();
  assert.equal(calls.length, 2);
  advance(ROUTE_TABLE_RETRY_MS);
  seen('T_block_99_trip_1_service_3');
  await refreshRouteTable();
  assert.equal(calls.length, 3);
});

test('I1: a filtered tram stop shows the first trips of a block; a block of two lines stays unknown', async () => {
  console.warn = () => {};
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  stubFetch({
    [ARCHIVE]: ok(blocks()),
    [TRIPS]: tripsFeed(now, [['block_73_trip_1_service_3', undefined, 2]]),
  });
  await startRouteTable();
  const config = normalizeConfig({ stops: '760-01@7, 760-01@3, 760-01' });
  const [seven, three, all] = config.watched.stops;
  clearRealtimeCache();
  assert.deepEqual(
    (await fetchDepartures(config, seven, { now: nowMs })).map((d) => [d.route, d.minutes]),
    [['7', 2]],
  );
  // The 3 does not come: "no departure", not an error.
  assert.deepEqual(await fetchDepartures(config, three, { now: nowMs }), []);
  // The first trip of a block of two lines: unknown at a filtered stop, with
  // a message that promises nothing.
  restoreFetch();
  stubFetch({
    [ARCHIVE]: ok(blocks()),
    [TRIPS]: tripsFeed(now, [
      ['block_42_trip_1_service_3', undefined, 4],
      ['block_73_trip_1_service_3', undefined, 6],
    ]),
  });
  clearRealtimeCache();
  await assert.rejects(fetchDepartures(config, three, { now: nowMs }), (err) => {
    assert.deepEqual(err.userMessage, UNKNOWN_ROUTES_MESSAGE);
    assert.doesNotMatch(err.userMessage.en, /tram|new timetable|read again/i);
    assert.doesNotMatch(err.userMessage.fr, /tramway|nouvel horaire|relecture/i);
    return true;
  });
  assert.deepEqual(
    (await fetchDepartures(config, all, { now: nowMs })).map((d) => [d.route, d.minutes]),
    [
      ['', 4],
      ['7', 6],
    ],
  );
});

test('M5: a trip_id of both tables names the line of the table of the day', async () => {
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(routeOfTrip('T_T-10'), 'T_9002');
  advance(ROUTE_TABLE_CHECK_MS);
  // The next version gives "T-10" to another line.
  stubFetch({
    [ARCHIVE]: ok(
      gtfsArchive({
        routes: [
          ['9001', '01'],
          ['9002', '10'],
        ],
        trips: [['T-10', '9001']],
        version: '2027 Spring',
      }),
      { etag: '"v2"' },
    ),
  });
  await refreshRouteTable();
  assert.equal(routeOfTrip('T_T-10'), 'T_9001');
  assert.equal(routeLabel(routeOfTrip('T_T-10')), '1');
  // A trip of the previous table only is still named.
  assert.equal(routeOfTrip('T_T-1'), 'T_9001');
});
