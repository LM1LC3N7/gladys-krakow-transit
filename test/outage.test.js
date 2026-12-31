// -----------------------------------------------------------------------------
// What the devices show when the feeds go wrong: an alerts feed that cannot be
// told from "no alert" (empty, no header, stale) is never "Normal", and a
// source that keeps failing leaves "Unknown" / 999 on screen, not the last
// values (review r1, I1 and I2).
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsPath, alertsRoutes, lineAlert } from './helpers/fixtures.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import {
  clearOutages,
  LONG_FAILURE_MS,
  OUTAGE_AFTER_MS,
  outageOf,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
import { PublishError } from '../src/devices/publish.js';
import { NO_DATA_SUMMARY, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache } from '../src/api/realtime.js';

// The Kraków alerts are rebuilt every minute: stale after 15 minutes.
const STALE_FEED_SECONDS = NETWORK.realtime.alertsStaleSeconds;
import { GtfsRealtimeDecodeError } from '../src/api/gtfsRealtime.js';
import { clearPauses } from '../src/api/http.js';
import { clearLineStatusMemory, fetchLineStatus, LINE_STATUS } from '../src/api/lines.js';
import { describeStatus } from '../src/status.js';
import { NETWORK } from '../src/network.js';

const TRIPS = new URL(NETWORK.realtime.tripUpdatesUrl).pathname;
const ALERTS = '/ServiceAlerts_';
const LINES_ID = 'transit-lines:network';
const STOP_ID = 'transit-stop:760-09';

const config = normalizeConfig({ stops: '760-09', language: 'fr', max_departures: 2 });

function createdGladys() {
  const gladys = createFakeGladys();
  gladys.devices = [
    { external_id: LINES_ID, name: 'Kraków – Network', params: [] },
    {
      external_id: STOP_ID,
      name: 'Bus stop',
      params: [
        { name: 'stop_code', value: '760-09' },
        { name: 'routes', value: '' },
      ],
    },
  ];
  return gladys;
}

const lineEventsOf = (gladys) => gladys.sceneEvents.map(({ data }) => `${data.line} ${data.event}`);
const lastText = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.text;
const lastState = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.state;

const MINUTE = 60_000;
/** The failures, a minute apart, that make an outage: the last one is 3 minutes after the first. */
const OUTAGE_POLLS = 4;
/** The monotonic clock, which moves by a minute at each poll. */
let polls = 0;
const realNow = performance.now.bind(performance);

/** Poll a device a minute later, its interval elapsed. */
async function poll(gladys, externalId) {
  polls += 1;
  clearPollSchedule();
  return pollDevice(gladys, { external_id: externalId }, config).then(
    () => 'ok',
    (err) => err,
  );
}

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearLineStatusMemory();
  clearOutages();
  setOutageListener(null);
  mock.method(performance, 'now', () => realNow() + polls * MINUTE);
});
afterEach(() => {
  mock.restoreAll();
  restoreFetch();
  setOutageListener(null);
});

// --- I1: an alerts feed that says nothing is not "Normal" ---------------------

test('an empty alerts body is refused, never read as "no alert"', async () => {
  stubFetch({ [ALERTS]: new Uint8Array(0) });
  await assert.rejects(fetchLineStatus(config), (err) => {
    assert.ok(err instanceof GtfsRealtimeDecodeError);
    assert.match(err.message, /empty/);
    return true;
  });
});

test('an alerts feed without a header timestamp is refused', async () => {
  stubFetch({ [ALERTS]: encodeFeed({ timestamp: 0 }) });
  await assert.rejects(fetchLineStatus(config), /header timestamp/);
});

test('a header alone (the real empty feed) is "every line normal"', async () => {
  stubFetch(alertsRoutes([]));
  const status = await fetchLineStatus(config);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL));
});

test('an alerts feed older than 30 minutes makes every line unknown, even with alerts', async () => {
  const nowMs = Date.UTC(2026, 11, 8, 12);
  const nowSeconds = nowMs / 1000;
  stubFetch(alertsRoutes([lineAlert('tram')], nowSeconds - STALE_FEED_SECONDS - 1));
  const stale = await fetchLineStatus(config, { now: nowMs });
  assert.ok(
    stale.lines.every(
      (line) => line.status === LINE_STATUS.UNKNOWN && /plus mis à jour/.test(line.message),
    ),
  );

  restoreFetch();
  stubFetch(alertsRoutes([lineAlert('tram')], nowSeconds - STALE_FEED_SECONDS + 30));
  const fresh = await fetchLineStatus(config, { now: nowMs });
  assert.equal(fresh.lines.find((line) => line.id === 'tram').status, LINE_STATUS.DISRUPTED);
});

test('a stale alerts header: "Inconnu" with its cause, then the outage in the status line', async () => {
  const gladys = createdGladys();
  stubFetch(alertsRoutes([lineAlert('tram')], Math.floor(Date.now() / 1000) - 3600));
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, `${LINES_ID}:line_tram_status`), 'Inconnu');
  assert.match(lastText(gladys, `${LINES_ID}:line_tram_message`), /depuis 60 min/);
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  // From the third read in a row, the read fails: after three failures, the
  // outage, and the status line says why.
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    assert.ok((await poll(gladys, LINES_ID)) instanceof Error);
  }
  assert.match(describeStatus(gladys, config).message.fr, /flux des alertes.*60 min/);
  // The cause stays on every line (review r2, M-e), not only in the status line.
  for (const line of ['tram', 'bus']) {
    assert.equal(lastText(gladys, `${LINES_ID}:line_${line}_status`), 'Inconnu');
    assert.match(lastText(gladys, `${LINES_ID}:line_${line}_message`), /depuis 60 min/);
  }
});

test('disrupted, then an empty body: no "Normal" published, no "restored" scene', async () => {
  const gladys = createdGladys();
  const blue = `${LINES_ID}:line_tram_status`;
  stubFetch(alertsRoutes([lineAlert('tram')]));
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, blue), 'Perturbé');

  restoreFetch();
  stubFetch({ [ALERTS]: new Uint8Array(0) });
  assert.ok((await poll(gladys, LINES_ID)) instanceof GtfsRealtimeDecodeError);
  assert.equal(lastText(gladys, blue), 'Perturbé');
  assert.deepEqual(gladys.sceneEvents, []);
});

test('disrupted, then a stale feed: "Inconnu" published, "restored" once at the next good read', async () => {
  const gladys = createdGladys();
  const blue = `${LINES_ID}:line_tram_status`;
  stubFetch(alertsRoutes([lineAlert('tram')]));
  await poll(gladys, LINES_ID);

  const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86_400;
  restoreFetch();
  stubFetch(alertsRoutes([], twoDaysAgo));
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, blue), 'Inconnu');

  // Back to a fresh feed without the alert: the line did come back meanwhile.
  assert.deepEqual(gladys.sceneEvents, []);
  restoreFetch();
  stubFetch(alertsRoutes([]));
  for (let i = 0; i < 3; i += 1) await poll(gladys, LINES_ID);
  assert.equal(lastText(gladys, blue), 'Normal');
  assert.deepEqual(lineEventsOf(gladys), ['tram restored']);
});

// --- I2: a source that keeps failing -------------------------------------------

test('an outage takes three failures in a row, and three minutes since the first', () => {
  const failure = (key, now) => recordReadFailure(key, null, now);
  const cause = { userMessage: undefined };
  const no = { entered: false, inOutage: false, long: false, cause };
  // Every 30 seconds: a hole of a minute and a half is not one.
  for (let now = 0; now < 180_000; now += 30_000) assert.deepEqual(failure('a', now), no);
  assert.deepEqual(failure('a', 180_000), { entered: true, inOutage: true, long: false, cause });
  const later = { entered: false, inOutage: true, cause };
  assert.deepEqual(failure('a', LONG_FAILURE_MS - 1), { ...later, long: false });
  assert.deepEqual(failure('a', LONG_FAILURE_MS), { ...later, long: true });

  // Two failures are not one, however far apart: the third is.
  failure('b', 0);
  assert.deepEqual(failure('b', LONG_FAILURE_MS), no);
  assert.equal(failure('b', LONG_FAILURE_MS + 1).entered, true);

  // A tick may be a little early, and a good read starts the count again.
  for (const now of [0, 1]) failure('c', now);
  assert.equal(failure('c', OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(recordReadSuccess('c'), false);
  for (const now of [0, 1]) failure('c', OUTAGE_AFTER_MS + now);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS).entered, true);
  assert.equal(recordReadSuccess('c'), true);
});

test('an outage is explained by its last failure, not by an earlier one', () => {
  const paused = { en: 'Paused.', fr: 'En pause.' };
  const refused = { en: 'Refused.', fr: 'Refusé.' };
  recordReadFailure('a', { userMessage: paused }, 0);
  recordReadFailure('a', { userMessage: paused }, 1);
  recordReadFailure('a', { userMessage: refused }, OUTAGE_AFTER_MS);
  assert.deepEqual(outageOf(['a']), { keys: ['a'], userMessage: refused });
  recordReadFailure('a', new Error('HTTP 500'), OUTAGE_AFTER_MS + 1);
  assert.equal(outageOf(['a']).userMessage, undefined);
});

test('a stop whose feed keeps failing shows 999, no route and "no data", then recovers', async () => {
  const gladys = createdGladys();
  let reports = 0;
  setOutageListener(() => {
    reports += 1;
  });
  const now = Math.floor(Date.now() / 1000);
  const trips = encodeFeed({
    timestamp: now,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1', routeId: '130' },
          stopTimeUpdates: [{ stopId: '13718', departure: { time: now + 125 } }],
        },
      },
    ],
  });
  stubFetch({ [TRIPS]: trips });
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(lastText(gladys, `${STOP_ID}:departure_1_route`), '130');

  restoreFetch();
  const calls = stubFetch({ [TRIPS]: { status: 503, body: 'down' } });
  clearRealtimeCache();
  // Two minutes: the last values stand (one timeout must not blank a board).
  for (let i = 1; i < OUTAGE_POLLS; i += 1) await poll(gladys, STOP_ID);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 0);
  // Three: unknown everywhere, and the status line told.
  const err = await poll(gladys, STOP_ID);
  assert.ok(err instanceof Error);
  assert.equal(calls.length, 3, 'the paused source is not asked each time');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), NO_DEPARTURE_MINUTES);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_2`), NO_DEPARTURE_MINUTES);
  assert.equal(lastText(gladys, `${STOP_ID}:departure_1_route`), '');
  assert.equal(lastText(gladys, `${STOP_ID}:departures`), NO_DATA_SUMMARY.fr);
  assert.equal(reports, 1);
  const published = gladys.published.length;
  await poll(gladys, STOP_ID);
  assert.equal(gladys.published.length, published, 'the unknown states are published once');

  // The status line names it; every created device down is not "connected".
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true, 'the lines device still reads');
  assert.match(status.message.fr, /prochain essai/);
  assert.match(status.message.fr, /1 appareil/);

  // Back: real values again, and the status line told.
  restoreFetch();
  stubFetch({ [TRIPS]: trips });
  clearPauses();
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 2);
  assert.doesNotMatch(describeStatus(gladys, config).message.fr, /prochain essai/);
});

test('every created device in outage: the integration is not "connected"', async () => {
  const gladys = createdGladys();
  stubFetch({ [TRIPS]: { status: 503, body: 'down' }, [ALERTS]: { status: 503, body: 'down' } });
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    await poll(gladys, STOP_ID);
    await poll(gladys, LINES_ID);
  }
  assert.equal(lastText(gladys, `${LINES_ID}:line_tram_status`), 'Inconnu');
  assert.match(lastText(gladys, `${LINES_ID}:line_tram_message`), /a mal répondu/);
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, false);
  assert.match(status.message.en, /Every device shows/);
});

test('M4: one device in outage, another still publishing: the attribution stays', async () => {
  const gladys = createdGladys();
  stubFetch({ [TRIPS]: { status: 503, body: 'down' }, ...alertsRoutes([]) });
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    clearPauses();
    await poll(gladys, STOP_ID);
    await poll(gladys, LINES_ID);
  }
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true);
  assert.match(status.message.en, /1 device\(s\) show/);
  assert.ok(status.message.en.endsWith(NETWORK.attribution.en), status.message.en);
  assert.ok(status.message.fr.endsWith(NETWORK.attribution.fr), status.message.fr);
});

test('a line that changes during an outage is announced once, at the first good read', async () => {
  const disrupted = alertsRoutes([lineAlert('tram')]);
  const normal = alertsRoutes([]);
  for (const [before, after, expected] of [
    [normal, disrupted, ['tram disrupted']],
    [disrupted, normal, ['tram restored']],
    [disrupted, disrupted, []],
    [normal, normal, []],
  ]) {
    for (const failures of [OUTAGE_POLLS, 30]) {
      clearSceneMemory();
      clearOutages();
      clearStateCache();
      const gladys = createdGladys();
      stubFetch(before);
      await poll(gladys, LINES_ID);
      stubFetch({ [ALERTS]: { status: 503, body: 'down' } });
      for (let i = 0; i < failures; i += 1) await poll(gladys, LINES_ID);
      assert.equal(lastText(gladys, `${LINES_ID}:line_tram_status`), 'Inconnu');
      stubFetch(after);
      for (let i = 0; i < 3; i += 1) assert.equal(await poll(gladys, LINES_ID), 'ok');
      assert.deepEqual(lineEventsOf(gladys), expected);
    }
  }
});

// --- The scenes and the other devices, across a failure -------------------------

/** The source with one vehicle at the stop, this many minutes away. */
const busIn = (minutes) => {
  const now = Math.floor(Date.now() / 1000);
  const departure = { time: now + minutes * 60 };
  return {
    [TRIPS]: encodeFeed({
      timestamp: now,
      entities: [
        {
          tripUpdate: {
            trip: { tripId: 'T1', routeId: '130' },
            stopTimeUpdates: [{ stopId: '13718', stopSequence: 5, departure }],
          },
        },
      ],
    }),
  };
};
const FAILING = { [TRIPS]: { status: 503, body: 'down' } };

/** Poll the stop a minute later, its source asked again. */
async function read(gladys, routes) {
  clearRealtimeCache();
  stubFetch(routes);
  return poll(gladys, STOP_ID);
}

const thresholdsOf = (gladys) =>
  gladys.sceneEvents
    .filter(({ data }) => data.tracking !== 'all')
    .map(({ data }) => data.threshold);

test('a hole of 5 minutes loses no approach, a longer one announces none late', async () => {
  for (const [failures, expected] of [
    [3, ['5', '10', '3']],
    [5, ['5', '10', '3']],
    [6, ['3']],
  ]) {
    clearSceneMemory();
    clearOutages();
    const gladys = createdGladys();
    // Due in 12 minutes, then 4 after the hole: 10 and 5 are crossed in it.
    assert.equal(await read(gladys, busIn(12.5)), 'ok');
    for (let i = 0; i < failures; i += 1) await read(gladys, FAILING);
    assert.equal(await read(gladys, busIn(4.5)), 'ok');
    await read(gladys, busIn(3.5));
    await read(gladys, busIn(3.5));
    assert.deepEqual(thresholdsOf(gladys), expected, `${failures} failures`);
  }
});

test('a vehicle gone during a failure is not announced when the source is back', async () => {
  const gladys = createdGladys();
  for (const failures of [1, 3]) {
    clearSceneMemory();
    clearOutages();
    await read(gladys, busIn(3.5));
    for (let i = 0; i < failures; i += 1) await read(gladys, FAILING);
    assert.equal(await read(gladys, busIn(-0.2)), 'ok');
    assert.deepEqual(thresholdsOf(gladys), [], `${failures} failures`);
  }

  // Seen again since the failure: its marks were crossed between two good reads.
  clearSceneMemory();
  await read(gladys, busIn(3.5));
  await read(gladys, FAILING);
  await read(gladys, busIn(3.5));
  await read(gladys, busIn(-0.2));
  assert.deepEqual(thresholdsOf(gladys), ['1', '2']);
});

test('Gladys refusing the states is no outage of the source', async () => {
  const gladys = createdGladys();
  const accept = gladys.publishStates;
  const refuse = async () => {
    throw new Error('Gladys is restarting');
  };
  gladys.publishStates = refuse;
  for (let i = 0; i < OUTAGE_POLLS + 1; i += 1) {
    const err = await read(gladys, busIn(12.5));
    assert.ok(err instanceof PublishError);
    assert.equal(err.message, 'Gladys is restarting');
  }
  const key = STOP_ID;
  assert.deepEqual(outageOf([key]).keys, []);
  // The source fails: its outage, whatever Gladys does, and over at the first good read.
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    assert.ok(!((await read(gladys, FAILING)) instanceof PublishError));
  }
  assert.deepEqual(outageOf([key]).keys, [key]);
  assert.ok((await read(gladys, busIn(12.5))) instanceof PublishError);
  assert.deepEqual(outageOf([key]).keys, []);
  gladys.publishStates = accept;
  assert.equal(await read(gladys, busIn(12.5)), 'ok');
});

test('one stop in error: the other one reads, and starts its scenes', async () => {
  const other = 'NOWHERE1';
  const gladys = createdGladys();
  gladys.devices.push({
    external_id: `transit-stop:${other}`,
    name: 'Unknown stop',
    params: [
      { name: 'stop_code', value: other },
      { name: 'routes', value: '' },
    ],
  });
  for (const minutes of [12.5, 11.5, 10.5, 9.5, 8.5, 7.5]) {
    assert.equal(await read(gladys, busIn(minutes)), 'ok');
    assert.ok((await poll(gladys, `transit-stop:${other}`)) instanceof Error);
  }
  assert.deepEqual(thresholdsOf(gladys), ['10']);
  assert.deepEqual(outageOf([STOP_ID, `transit-stop:${other}`]).keys, [`transit-stop:${other}`]);
  assert.equal(describeStatus(gladys, config).connected, true);
});

test('the lines keep the cause their outage started with', async () => {
  const gladys = createdGladys();
  const messages = () =>
    gladys.published
      .filter(({ featureExternalId }) => featureExternalId === `${LINES_ID}:line_tram_message`)
      .map(({ text }) => text);
  stubFetch({ [ALERTS]: { status: 503, body: 'down' } });
  // Asked again after 1, 2, then 4 minutes, paused in between: not one message for each.
  for (let i = 0; i < 12; i += 1) await poll(gladys, LINES_ID);
  const causes = messages().filter(Boolean);
  assert.equal(causes.length, 1);
  assert.match(causes[0], /prochain essai dans \d+ min/);
  assert.ok(messages().length <= 2);
  // The next outage has its own.
  stubFetch(alertsRoutes([]));
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  const anHourAgo = Math.floor(Date.now() / 1000) - 3600;
  stubFetch(alertsRoutes([], anHourAgo));
  for (let i = 0; i < 2 + OUTAGE_POLLS; i += 1) await poll(gladys, LINES_ID);
  assert.match(messages().at(-1), /depuis 60 min/);
});

test('one feed failing: its lines keep the first cause, until it is read again', async () => {
  const gladys = createdGladys();
  const messages = () =>
    gladys.published
      .filter(({ featureExternalId }) => featureExternalId === `${LINES_ID}:line_tram_message`)
      .map(({ text }) => text);
  stubFetch({ ...alertsRoutes([]), [alertsPath('T')]: { status: 503, body: 'down' } });
  for (let i = 0; i < 12; i += 1) assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(messages().length, 1);
  assert.match(messages()[0], /n’a pas pu être lu/);
  assert.equal(lastText(gladys, `${LINES_ID}:line_bus_status`), 'Normal');

  stubFetch(alertsRoutes([]));
  await poll(gladys, LINES_ID);
  assert.equal(messages().at(-1), '');
  // Another failure, another cause.
  stubFetch({ ...alertsRoutes([]), [alertsPath('T')]: { status: 404, body: 'Not found' } });
  await poll(gladys, LINES_ID);
  assert.match(messages().at(-1), /HTTP 404/);
  // A new configuration starts afresh.
  clearLineStatusMemory();
  stubFetch({ ...alertsRoutes([]), [alertsPath('T')]: { status: 503, body: 'down' } });
  await poll(gladys, LINES_ID);
  assert.match(messages().at(-1), /n’a pas pu être lu/);
});

test('the cause kept is the one of the failure that starts the outage', () => {
  const said = (text, now) =>
    recordReadFailure('a', text && { userMessage: { en: text, fr: text } }, now).cause.userMessage;
  assert.equal(said('in 1 min', 0), undefined);
  assert.equal(said('in 2 min', 1), undefined);
  assert.equal(said('in 3 min', OUTAGE_AFTER_MS).en, 'in 3 min');
  assert.equal(said('in 4 min', OUTAGE_AFTER_MS + 1).en, 'in 3 min');
  assert.equal(said(null, OUTAGE_AFTER_MS + 2).en, 'in 3 min');
});
