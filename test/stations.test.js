// -----------------------------------------------------------------------------
// The "departure approaching" trigger on real boards: a code that
// covers several stops, a loop, in the feed and on the timetable.
// -----------------------------------------------------------------------------

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { stopTimesPayload } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { departuresFromFeed } from '../src/api/realtime.js';
import { stopByCode } from '../src/api/stops.js';
import { scheduledDepartures } from '../src/api/transitous.js';
import { NETWORK } from '../src/network.js';
import { departureCrossings } from '../src/scenes/triggers.js';

const NOW = Date.UTC(2027, 0, 5, 11) / 1000;
const STOP = { id: '300-02', routes: [] };
const [FIRST, SECOND] = stopByCode(STOP.id).ids;

afterEach(() => restoreFetch());

/** The board of the real-time feed; `calls`: [stop_id, minutes away, rank]. */
const realTime = (now, calls) =>
  departuresFromFeed(
    {
      stopTimes: calls.map(([stopId, wait, stopSequence]) => ({
        stopId,
        stopSequence,
        tripId: 'T',
        routeId: '1',
        departure: { time: now + wait * 60 },
      })),
    },
    STOP,
    now,
  );

/** The board of the timetable. */
const timetable = async (now, calls) => {
  const payload = stopTimesPayload(
    now * 1000,
    calls.map(([stopId, minutes]) => ({ stopId, minutes })),
  );
  for (const entry of payload.stopTimes) {
    entry.tripId = `20270105_10:31_${NETWORK.transitousPrefix}T`;
  }
  restoreFetch();
  // A stop known under several ids: the first one answers.
  let asked = 0;
  stubFetch({ '/v5/stoptimes': () => ((asked += 1) === 1 ? payload : { stopTimes: [] }) });
  return (await scheduledDepartures(STOP, { now: now * 1000 })).departures;
};

/** The thresholds fired by one run read every minute; `calls`: [stop_id, minute due, rank]. */
async function thresholds(board, calls) {
  const passages = [];
  const fired = [];
  for (let minute = 0; ; minute += 1) {
    const now = NOW + minute * 60;
    const left = calls
      .map(([stopId, due, rank]) => [stopId, due - minute, rank])
      .filter(([, wait]) => wait > 0);
    if (left.length === 0) break;
    fired.push(...departureCrossings(passages, await board(now, left), now));
  }
  return fired.map(({ threshold }) => threshold);
}

test('one run at two quays of the station fires once', async () => {
  const ranked = [
    [FIRST, 6.5, 3],
    [SECOND, 9.5, 4],
  ];
  const unranked = ranked.map(([stopId, due]) => [stopId, due]);
  assert.deepEqual(await thresholds(timetable, ranked), [5, 3, 2, 1]);
  assert.deepEqual(await thresholds(realTime, ranked), [5, 3, 2, 1]);
  assert.deepEqual(await thresholds(realTime, unranked), [5, 3, 2, 1]);
});

test('a loop back at the stop half an hour later fires again', async () => {
  const ranked = [
    [FIRST, 6.5, 3],
    [FIRST, 36.5, 30],
  ];
  const unranked = ranked.map(([stopId, due]) => [stopId, due]);
  const both = [5, 3, 2, 1, 15, 10, 5, 3, 2, 1];
  assert.deepEqual(await thresholds(timetable, ranked), both);
  assert.deepEqual(await thresholds(realTime, ranked), both);
  assert.deepEqual(await thresholds(realTime, unranked), both);
});

test('the feed says whether a trip comes back at the stop', () => {
  const later = (...calls) => realTime(NOW, calls)[0].comesBack;
  assert.equal(later([FIRST, 6.5], [FIRST, 36.5]), true);
  // A feed limited to the next predictions may miss the second call.
  const complete = NETWORK.realtime?.stopFeed ? undefined : false;
  assert.equal(later([FIRST, 6.5]), complete);
  assert.equal(later([FIRST, 6.5], [FIRST, 9.5]), complete);
});

test('the timetable tells the calls of a run apart by their planned times', async () => {
  const board = await timetable(NOW, [
    [FIRST, 6],
    [FIRST, 36],
  ]);
  assert.equal(board.length, 2);
  assert.ok(board.every(({ passage }) => passage));
  assert.notEqual(board[0].passage, board[1].passage);
});

test('in the feed, the rank of the stop names the call, when there is one', () => {
  assert.equal(realTime(NOW, [[FIRST, 6.5, 3]])[0].passage, 'T|3');
  assert.equal(realTime(NOW, [[FIRST, 6.5]])[0].passage, undefined);
});
