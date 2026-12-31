// -----------------------------------------------------------------------------
// Devices: discovery payloads, polling, publication, manifest actions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsRoutes, lineAlert, stopTimesPayload } from './helpers/fixtures.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { GLADYS_POLL_FREQUENCIES_MS, normalizeConfig } from '../src/config.js';
import {
  ACTIONS,
  buildBlueprints,
  buildDiscoveredDevices,
  findSelectedBlueprint,
  DeviceSelectionError,
  pollDevice,
  refreshDeviceNow,
} from '../src/devices/index.js';
import { NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { createBikeStationBlueprint } from '../src/devices/bikeStation.js';
import { assertCoreDevice } from './helpers/coreFeature.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearPublishReports } from '../src/devices/publish.js';
import { clearReadings } from '../src/devices/readings.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache } from '../src/api/realtime.js';
import { clearTransitousCache } from '../src/api/transitous.js';
import { clearSuggestions } from '../src/devices/suggestions.js';
import { NETWORK } from '../src/network.js';

const TRIP_UPDATES = new URL(NETWORK.realtime.tripUpdatesUrl).pathname;

// No key: the Kraków feeds are open.
const config = normalizeConfig({
  stops: '760-09, 461-01@139:Bus to work',
  max_departures: 2,
  language: 'fr',
});

function tripFeed(nowSeconds) {
  return encodeFeed({
    timestamp: nowSeconds,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1', routeId: '130' },
          stopTimeUpdates: [{ stopId: '13718', departure: { time: nowSeconds + 185 } }],
        },
      },
    ],
  });
}

const express = {
  stopId: '8906',
  routeId: '139',
  shortName: '139',
  headsign: 'Os. Podwawelskie',
};

function routes(extra = {}) {
  return {
    [TRIP_UPDATES]: tripFeed(Math.floor(Date.now() / 1000)),
    ...alertsRoutes([]),
    '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 5, ...express }]),
    ...extra,
  };
}

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearPublishReports();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearTransitousCache();
  clearSuggestions();
});
afterEach(() => restoreFetch());

test('one device per watched stop, plus the lines, and no bike device in Kraków', () => {
  const gladys = createFakeGladys();
  const devices = buildDiscoveredDevices(
    gladys,
    normalizeConfig({ ...config, bike_stations: '1' }),
  );
  assert.deepEqual(
    devices.map((device) => device.name),
    ['Kraków – Réseau', 'Kraków – Dworzec Główny Zachód 09', 'Bus to work'],
  );
  assert.deepEqual(
    devices.map((device) => device.external_id),
    ['transit-lines:network', 'transit-stop:760-09', 'transit-stop:461-01@139'],
  );
});

test('every discovery payload is one the core accepts', () => {
  const gladys = createFakeGladys();
  for (const device of buildDiscoveredDevices(gladys, config)) {
    assert.ok(GLADYS_POLL_FREQUENCIES_MS.includes(device.poll_frequency), device.name);
    assert.equal(device.should_poll, true, `${device.name} must be scheduled by the core`);
    const ids = new Set();
    for (const feature of device.features) {
      // t_device_feature.min / max are NOT NULL in the core.
      assert.equal(typeof feature.min, 'number', `${feature.name} needs a min`);
      assert.equal(typeof feature.max, 'number', `${feature.name} needs a max`);
      assert.equal(feature.read_only, true);
      assert.ok(!ids.has(feature.external_id), `duplicate feature ${feature.external_id}`);
      ids.add(feature.external_id);
    }
  }
  // 2 departures x (minutes + route) + summary.
  assert.equal(buildDiscoveredDevices(gladys, config)[1].features.length, 5);
});

test('every feature of every device kind has a numeric min and max and the other core fields', () => {
  const gladys = createFakeGladys();
  let features = 0;
  for (const language of ['en', 'fr']) {
    for (let max = 1; max <= 5; max += 1) {
      const cfg = normalizeConfig({ ...config, max_departures: max, language });
      for (const device of buildDiscoveredDevices(gladys, cfg)) {
        features += assertCoreDevice(device, `${device.name} ${max} ${language}`);
      }
    }
    // The bike share is unused in Kraków, its code is shared with the sister repositories.
    const bikes = createBikeStationBlueprint({ id: '7', name: 'Station' });
    features += assertCoreDevice(
      bikes.buildDevice(gladys, normalizeConfig({ ...config, language })),
      'bikes',
    );
  }
  // Per language: the lines device (trams and buses: status + message)
  // five times, two stops of 2 x max + 1 features for max = 1..5, and the bike
  // station.
  const bikeFeatures = createBikeStationBlueprint({ id: '7', name: 'Station' }).buildDevice(
    gladys,
    config,
  ).features.length;
  assert.equal(features, 2 * (5 * 4 + 2 * (3 + 5 + 7 + 9 + 11) + bikeFeatures));
});

test('feature names follow the configured language', () => {
  const gladys = createFakeGladys();
  const [, stop] = buildDiscoveredDevices(gladys, normalizeConfig({ ...config, language: 'en' }));
  assert.equal(stop.features[0].name, 'Next departure');
  const [, arret] = buildDiscoveredDevices(gladys, config);
  assert.equal(arret.features[0].name, 'Prochain passage');
});

test('polling a stop publishes the board, and the sentinel for missing departures', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:760-09' }, config);

  const byFeature = Object.fromEntries(
    gladys.published.map((state) => [state.featureExternalId, state.state ?? state.text]),
  );
  assert.equal(byFeature['transit-stop:760-09:departure_1'], 3);
  assert.equal(byFeature['transit-stop:760-09:departure_1_route'], '130');
  assert.equal(byFeature['transit-stop:760-09:departure_2'], NO_DEPARTURE_MINUTES);
  assert.equal(byFeature['transit-stop:760-09:departure_2_route'], '');
  assert.equal(byFeature['transit-stop:760-09:departures'], '130 3 min');
});

test('polling the lines publishes a status and a message per line', async () => {
  stubFetch(routes(alertsRoutes([lineAlert('tram')])));
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-lines:network' }, config);

  const byFeature = Object.fromEntries(
    gladys.published.map((state) => [state.featureExternalId, state.text]),
  );
  assert.equal(byFeature['transit-lines:network:line_bus_status'], 'Normal');
  assert.equal(byFeature['transit-lines:network:line_tram_status'], 'Perturbé');
  assert.equal(
    byFeature['transit-lines:network:line_tram_message'],
    'Tramwaje nie kursują na ul. Basztowej. / Trams do not run on Basztowa street.',
  );
});

test('the ticks inside the refresh interval do not read the API again', async () => {
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:760-09' }, config);
  await pollDevice(gladys, { external_id: 'transit-stop:760-09' }, config);
  assert.equal(calls.length, 1);

  // A device just created is read right away, whole.
  clearRealtimeCache();
  const before = gladys.published.length;
  await refreshDeviceNow(gladys, { external_id: 'transit-stop:760-09' }, config);
  assert.equal(calls.length, 2);
  assert.equal(gladys.published.length - before, 5);
});

test('unchanged values are not published twice', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:461-01@139' }, config);
  clearPollSchedule();
  clearRealtimeCache();
  const before = gladys.published.length;
  await pollDevice(gladys, { external_id: 'transit-stop:461-01@139' }, config);
  assert.equal(gladys.published.length, before);
});

test('a device removed from the configuration is ignored', async () => {
  const calls = stubFetch({});
  await pollDevice(createFakeGladys(), { external_id: 'transit-stop:00000' }, config);
  assert.equal(calls.length, 0);
});

test('a bus pole reads the real time, its filter on the route', async () => {
  const now = Math.floor(Date.now() / 1000);
  const calls = stubFetch({
    [TRIP_UPDATES]: encodeFeed({
      timestamp: now,
      entities: [
        {
          tripUpdate: {
            trip: { tripId: 'V1', routeId: '139' },
            stopTimeUpdates: [{ stopId: '8906', departure: { time: now + 245 } }],
          },
        },
        {
          tripUpdate: {
            trip: { tripId: 'V2', routeId: '304' },
            stopTimeUpdates: [{ stopId: '8906', departure: { time: now + 485 } }],
          },
        },
      ],
    }),
  });
  const gladys = createFakeGladys();
  const platform = normalizeConfig({ stops: '461-01@139', watch_lines: false });
  const [blueprint] = buildBlueprints(gladys, platform);
  assert.equal(blueprint.pollIntervalMs(platform), 60_000);
  const { departures: board } = await blueprint.read(platform);
  // The 304 calls at the same pole: the filter keeps the 139 only.
  assert.deepEqual(
    board.map((departure) => [departure.route, departure.realtime]),
    [['139', true]],
  );
  assert.ok(calls.every((call) => !call.url.includes('/v5/stoptimes')));
});

test('a stop code missing from the stop table says so', async () => {
  const unknown = normalizeConfig({ stops: '99999', watch_lines: false });
  const [blueprint] = buildBlueprints(createFakeGladys(), unknown);
  await assert.rejects(blueprint.read(unknown), (err) =>
    /n’est pas dans la liste des arrêts Kraków GTFS/.test(err.userMessage.fr),
  );
});

test('a widget pointing at nothing gets an explanation', () => {
  const gladys = createFakeGladys();
  assert.throws(
    () => findSelectedBlueprint(gladys, '', config, 'transit-stop'),
    (err) => err instanceof DeviceSelectionError && /Choose a stop/.test(err.userMessage.en),
  );
});

test('an open feed has no key to test: no such button', () => {
  assert.equal(ACTIONS.test_api_key, undefined);
  assert.equal(ACTIONS.search_bike_stations, undefined);
  assert.equal(typeof ACTIONS.search_stops, 'function');
});

test('the lines are not built when they are not watched', () => {
  const blueprints = buildBlueprints(
    createFakeGladys(),
    normalizeConfig({ watch_lines: false, stops: '760-09' }),
  );
  assert.deepEqual(
    blueprints.map((blueprint) => blueprint.type),
    ['transit-stop'],
  );
});

test('a created device keeps refreshing once it is neither typed nor suggested', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const empty = normalizeConfig({ watch_lines: false });
  gladys.devices = [
    {
      external_id: 'transit-stop:760-09@130',
      name: 'Bus to work',
      params: [
        { name: 'stop_code', value: '760-09' },
        { name: 'routes', value: '130' },
      ],
    },
  ];
  assert.deepEqual(
    buildDiscoveredDevices(gladys, empty).map((device) => device.external_id),
    ['transit-stop:760-09@130'],
  );
  // Not in the configuration, yet decoded: its board is not empty.
  await pollDevice(gladys, { external_id: 'transit-stop:760-09@130' }, empty);
  const first = gladys.published.find((state) => state.featureExternalId.endsWith(':departure_1'));
  assert.equal(first.state, 3);
});

test('the real time needs no key, is read every minute, and cannot be turned off', async () => {
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  const off = normalizeConfig({ stops: '760-09', schedule_without_key: false, watch_lines: false });
  const [stop] = buildDiscoveredDevices(gladys, off);
  assert.equal(stop.poll_frequency, 60_000);
  const [blueprint] = buildBlueprints(gladys, off);
  assert.equal(blueprint.pollIntervalMs(off), 60_000);
  const { departures: board } = await blueprint.read(off);
  assert.equal(board[0].route, '130');
  assert.equal(board[0].realtime, true);
  // Transitous is not asked for the board.
  assert.ok(calls.every((call) => !call.url.includes('/v5/stoptimes')));
});

test('search_stops lists the codes with the directions of their routes', async () => {
  stubFetch({ '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 3 }]) });
  const message = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: 'dworzec glowny zachod 09' },
    config,
  });
  assert.match(message.fr, /^Collez un code dans « Arrêts »/);
  assert.match(message.fr, /760-09 — Dworzec Główny Zachód 09 \(130 → Downtown\)/);
});

test('search_stops still lists the stops when Transitous does not answer', async () => {
  stubFetch({ '/v5/stoptimes': { status: 503, body: '' } });
  const message = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: '760-09' },
    config,
  });
  assert.match(message.en, /^760-09 — Dworzec Główny Zachód 09$/m);
  const none = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: 'zzzz qqqq' },
    config,
  });
  assert.match(none.en, /No Kraków GTFS stop matches/);
});
