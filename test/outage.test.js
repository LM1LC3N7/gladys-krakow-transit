// -----------------------------------------------------------------------------
// What the devices show when the feeds go wrong: an alerts feed that cannot be
// told from "no alert" (empty, no header, stale) is never "Normal", and a
// source that keeps failing leaves "Unknown" / 999 on screen, not the last
// values (review r1, I1 and I2).
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsRoutes, lineAlert } from './helpers/fixtures.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import {
  clearOutages,
  OUTAGE_AFTER_FAILURES,
  OUTAGE_AFTER_MS,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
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

const lastText = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.text;
const lastState = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.state;

/** Poll a device as if its interval had elapsed. */
async function poll(gladys, externalId) {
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
});
afterEach(() => {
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
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) {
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

test('disrupted, then a stale feed: "Inconnu" published, no "restored" scene after it', async () => {
  const gladys = createdGladys();
  const blue = `${LINES_ID}:line_tram_status`;
  stubFetch(alertsRoutes([lineAlert('tram')]));
  await poll(gladys, LINES_ID);

  const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86_400;
  restoreFetch();
  stubFetch(alertsRoutes([], twoDaysAgo));
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, blue), 'Inconnu');

  // Back to a fresh feed without the alert: the hole hides when it ended.
  restoreFetch();
  stubFetch(alertsRoutes([]));
  await poll(gladys, LINES_ID);
  assert.equal(lastText(gladys, blue), 'Normal');
  assert.deepEqual(gladys.sceneEvents, []);
});

// --- I2: a source that keeps failing -------------------------------------------

test('an outage starts at the third failure in a row, or 5 minutes after the first', () => {
  assert.equal(OUTAGE_AFTER_FAILURES, 3);
  assert.deepEqual(recordReadFailure('a', null, 0), { entered: false, inOutage: false });
  assert.deepEqual(recordReadFailure('a', null, 1), { entered: false, inOutage: false });
  assert.deepEqual(recordReadFailure('a', null, 2), { entered: true, inOutage: true });
  assert.deepEqual(recordReadFailure('a', null, 3), { entered: false, inOutage: true });

  recordReadFailure('b', null, 0);
  assert.equal(recordReadFailure('b', null, OUTAGE_AFTER_MS - 1).entered, false);
  recordReadSuccess('b');
  recordReadFailure('b', null, OUTAGE_AFTER_MS);
  // A success in between starts the count again.
  assert.equal(recordReadFailure('b', null, OUTAGE_AFTER_MS + 1).inOutage, false);

  recordReadFailure('c', null, 0);
  assert.equal(recordReadFailure('c', null, OUTAGE_AFTER_MS).entered, true);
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
  // Two failures: the last values stand (one timeout must not blank a board).
  await poll(gladys, STOP_ID);
  await poll(gladys, STOP_ID);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 0);
  // The third: unknown everywhere, and the status line told.
  const err = await poll(gladys, STOP_ID);
  assert.ok(err instanceof Error);
  assert.equal(calls.length, 1, 'the paused source is not asked again');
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
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) {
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
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) {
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

test('a line outage drops the scene memory: no event across the hole', async () => {
  const gladys = createdGladys();
  stubFetch(alertsRoutes([lineAlert('tram')]));
  await poll(gladys, LINES_ID);
  restoreFetch();
  stubFetch({ [ALERTS]: { status: 503, body: 'down' } });
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) await poll(gladys, LINES_ID);
  restoreFetch();
  stubFetch(alertsRoutes([]));
  clearPauses();
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, `${LINES_ID}:line_tram_status`), 'Normal');
  assert.deepEqual(gladys.sceneEvents, []);
});
