// -----------------------------------------------------------------------------
// A code asked by several ids, one of which Transitous does not know any more
// (404): the feed numbered it anew. The others are read, and the id is left alone.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import {
  clearTransitousCache,
  describeStop,
  PARTIAL_BOARD,
  scheduledDepartures,
  stopTimes,
  TransitousError,
  UNKNOWN_ID_MS,
} from '../src/api/transitous.js';
import { stopByCode } from '../src/api/stops.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { clearOutages } from '../src/devices/outage.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearReadings } from '../src/devices/readings.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { formatSummary } from '../src/devices/stop.js';
import { NETWORK } from '../src/network.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { WIDGETS } from '../src/widgets/index.js';

const NOW = Date.UTC(2027, 0, 5, 16);
const CODE = '101-05';
const DEVICE = `transit-stop:${CODE}`;
const GONE = { status: 404, body: '{"error":"stop_found=false"}' };
const DOWN = { status: 503, body: '' };
const NIGHT = { stopTimes: [] };
const config = normalizeConfig({ stops: CODE, language: 'fr', max_departures: 2 });

beforeEach(() => {
  clearTransitousCache();
  clearPollSchedule();
  clearReadings();
  clearStateCache();
  clearOutages();
  clearSceneMemory();
});
afterEach(restoreFetch);

/** Answers per id asked; returns the ids asked, in order. */
function answer(byId) {
  restoreFetch();
  const asked = [];
  stubFetch({
    '/v5/stoptimes': (href) => {
      const id = new URL(href).searchParams.get('stopId').slice(NETWORK.transitousPrefix.length);
      asked.push(id);
      return byId[id];
    },
  });
  return asked;
}
/** Two buses, as Transitous lists them. */
const buses = (now) => {
  const payload = stopTimesPayload(now, [{ minutes: 4.5 }, { minutes: 9.5 }]);
  for (const { place } of payload.stopTimes) {
    place.stopId = `${NETWORK.transitousPrefix}A_9996`;
  }
  return payload;
};
const minutes = ({ departures }) => departures.map((departure) => departure.minutes);
const board = (options) =>
  scheduledDepartures({ id: CODE, routes: [] }, { now: NOW, mono: 1000, ...options });
const noneKnown = (err) => {
  assert.ok(err instanceof TransitousError);
  assert.match(err.userMessage.fr, /les prochains sont inconnus/);
  return true;
};

// The ids of the code: its pole in two groups of the feed.
const [BUS, OTHER] = stopByCode(CODE).query;

test('an id Transitous does not know does not hide the other: the list is incomplete', async () => {
  assert.deepEqual([BUS, OTHER], ['A_9996', 'M_12']);
  for (const byId of [
    { [BUS]: GONE, [OTHER]: buses(NOW) },
    { [BUS]: buses(NOW), [OTHER]: GONE },
  ]) {
    clearTransitousCache();
    answer(byId);
    const list = await board();
    assert.deepEqual(minutes(list), [4, 9]);
    assert.equal(list.incomplete, PARTIAL_BOARD);
    assert.equal((await describeStop(CODE, { mono: 1000 })).routes.length, 1);
  }
  clearTransitousCache();
  answer({ [BUS]: buses(NOW), [OTHER]: NIGHT });
  assert.equal((await board()).incomplete, null);
  answer({ [BUS]: NIGHT, [OTHER]: NIGHT });
  assert.deepEqual(await board(), { departures: [], incomplete: null });
});

test('an unknown id is asked again after a while only, whoever reads', async () => {
  const asked = answer({ [BUS]: buses(NOW), [OTHER]: GONE });
  const known = [BUS];
  await board();
  assert.equal(asked.splice(0).length, 2);
  // The next reads: another board, a description.
  assert.equal((await board({ mono: 121_000 })).incomplete, PARTIAL_BOARD);
  assert.deepEqual(asked.splice(0), known);
  await describeStop(CODE, { mono: 1000 + UNKNOWN_ID_MS - 1 });
  assert.deepEqual(asked.splice(0), known);
  await board({ mono: 1000 + UNKNOWN_ID_MS });
  assert.equal(asked.splice(0).length, 2);

  // Known again: read as before.
  answer(Object.fromEntries(stopByCode(CODE).query.map((id) => [id, buses(NOW)])));
  assert.equal((await board({ mono: 1000 + 2 * UNKNOWN_ID_MS })).incomplete, null);
});

test('no id known: a clear error, without a request at every read', async () => {
  const asked = answer({ [BUS]: GONE, [OTHER]: GONE });
  for (const mono of [1000, 121_000, 241_000]) {
    await assert.rejects(board({ mono }), (err) => {
      assert.equal(err.status, 404);
      assert.match(err.message, /does not know stop 101-05/);
      assert.match(err.userMessage.fr, /ne connaît pas cet arrêt/);
      assert.match(err.userMessage.en, /does not know this stop/);
      return true;
    });
    assert.equal(await describeStop(CODE, { mono }), null);
  }
  assert.equal(asked.length, 2);
});

test('an outage is no unknown id: the whole stop is in error, and read again', async () => {
  answer({ [BUS]: DOWN, [OTHER]: GONE });
  await assert.rejects(board(), (err) => {
    assert.equal(err.status, 503);
    assert.equal(err.userMessage, undefined);
    return true;
  });
});

test('nothing on an incomplete list: the next ones are unknown, not absent', async () => {
  answer({ [BUS]: NIGHT, [OTHER]: GONE });
  await assert.rejects(stopTimes(CODE, { mono: 1000 }), noneKnown);
  answer({ [BUS]: buses(NOW), [OTHER]: GONE });
  await assert.rejects(
    scheduledDepartures({ id: CODE, routes: ['X800'] }, { now: NOW, mono: 1000 }),
    noneKnown,
  );
});

test('the device, the card and the scene action say the list is incomplete', async (t) => {
  // The board of the timetable stands in for a stop the real-time feed leaves out.
  const stop = stopByCode(CODE);
  stop.scheduleOnly = true;
  t.after(() => (stop.scheduleOnly = false));
  // Built once: both ids list the same departures, to the millisecond.
  const list = buses(Date.now());
  answer({ [BUS]: list, [OTHER]: GONE });
  const gladys = createFakeGladys();
  gladys.devices = [
    {
      external_id: DEVICE,
      name: 'Arrêt',
      params: [
        { name: 'stop_code', value: CODE },
        { name: 'routes', value: '' },
      ],
    },
  ];
  await pollDevice(gladys, { external_id: DEVICE }, config);
  const summary = gladys.published.find(
    ({ featureExternalId }) => featureExternalId === `${DEVICE}:departures`,
  );
  assert.match(summary.text, /~4 min · .* ~9 min \(liste incomplète\)$/);

  const context = { settings: { stop: DEVICE }, config };
  const card = await WIDGETS.departures(gladys, context);
  assert.deepEqual(validateWidgetContent(card), []);
  assert.deepEqual(card.components.at(-1).text, PARTIAL_BOARD);

  const fields = { stop: DEVICE };
  const outputs = await SCENE_ACTIONS.get_next_departures(gladys, { fields, config });
  assert.match(outputs.summary, /\(liste incomplète\)$/);
  fields.route = 'X800';
  await assert.rejects(
    SCENE_ACTIONS.get_next_departures(gladys, { fields, config }),
    /Incomplete list/,
  );
  assert.equal(
    formatSummary([{ route: '1', minutes: 2 }], 'en', true),
    '1 2 min (incomplete list)',
  );
  assert.equal(formatSummary([{ route: '1', minutes: 2 }], 'en'), '1 2 min');

  // No id known: the card says why.
  clearTransitousCache();
  clearReadings();
  answer({ [BUS]: GONE, [OTHER]: GONE });
  const unknown = await WIDGETS.departures(gladys, context);
  assert.deepEqual(validateWidgetContent(unknown), []);
  assert.match(unknown.components[0].text.fr, /ne connaît pas cet arrêt/);
});
