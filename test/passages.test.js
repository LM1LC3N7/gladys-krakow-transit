// -----------------------------------------------------------------------------
// What the "departure approaching" trigger takes for one passage of a bus: two
// quays of a station, the calls of a loop, a feed without ranks, a hole in the
// reads, a new configuration.
// -----------------------------------------------------------------------------

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import {
  clearSceneMemory,
  departureCrossings,
  forgetSceneReading,
  forgetSceneReadings,
  publishSceneEvents,
} from '../src/scenes/triggers.js';
import { DEVICE_TYPE as STOP_TYPE } from '../src/devices/stop.js';

const NOW = Date.UTC(2027, 0, 5, 11) / 1000;
const ONCE = [15, 10, 5, 3, 2, 1];

beforeEach(() => clearSceneMemory());

/** A departure `wait` minutes after `now`; `rank` tells the calls of the run apart. */
const call = (now, wait, rank, more = {}) => ({
  run: 'T',
  tripId: 'T',
  passage: rank === undefined ? undefined : `T|${rank}`,
  route: 'R',
  time: Math.round(now + wait * 60),
  minutes: Math.max(0, Math.floor(wait)),
  ...more,
});

/** Reads boards of `[minute of the read, ...calls]`; the thresholds of each read. */
const read = (...boards) => {
  const passages = [];
  return boards.map(([minute, ...calls]) => {
    const now = NOW + minute * 60;
    return departureCrossings(
      passages,
      calls.map(([wait, rank, more]) => call(now, wait, rank, more)),
      now,
    ).map(({ threshold }) => threshold);
  });
};

/**
 * Reads a stop every minute until its last call has left. `calls`: the
 * [minute due, rank, fields] of one run.
 */
const follow = (calls) => {
  const last = Math.max(...calls.map(([due]) => due));
  const boards = [];
  for (let minute = 0; minute <= last + 1; minute += 1) {
    boards.push([
      minute,
      ...calls
        .filter(([due]) => due - minute >= -0.5)
        .map(([due, ...rest]) => [due - minute, ...rest]),
    ]);
  }
  return read(...boards).flat();
};

const station = { severalStops: true };

test('a bus calling at two quays of a station is one passage', () => {
  assert.deepEqual(
    follow([
      [17.5, 4, station],
      [20.5, 5, station],
    ]),
    ONCE,
  );
  // The same quay twice, another one in between.
  assert.deepEqual(
    follow([
      [17.5, 4, station],
      [24.5, 5, station],
      [31.5, 6, station],
    ]),
    ONCE,
  );
  // The board may only show the second quay once the first one is behind.
  const quays = [0, 1, 2, 3, 4].map((minute) =>
    minute < 2 ? [minute, [1.5 - minute, 4, station]] : [minute, [4.5 - minute, 5, station]],
  );
  assert.deepEqual(read([-1, [2.5, 4, station]], ...quays).flat(), [1]);
});

test('read for the first time between two quays, a bus fires for the next one', () => {
  // 5 minutes from the second quay, not when it is 2 minutes from the first one.
  const boards = [0, 1, 2, 3].map((minute) => [
    minute,
    [3.5 - minute, 4, station],
    [7.5 - minute, 5, station],
  ]);
  assert.deepEqual(read(...boards), [[], [2], [1, 5], []]);
  // Its rank missing next: the waits are still those of the second quay.
  assert.deepEqual(
    read([0, [2.5, 4, station], [6.5, 5, station]], [3, [3.5, undefined, station]]),
    [[], [3, 5]],
  );
});

test('a real loop keeps its two passages', () => {
  assert.deepEqual(
    follow([
      [17.5, 4, station],
      [47.5, 40, station],
    ]),
    [...ONCE, ...ONCE],
  );
  // Ten minutes make a loop, a little less two quays.
  assert.deepEqual(
    read(
      [0, [2.5, 4, station]],
      [1, [1.5, 4, station], [11.5, 5, station]],
      [3, [9.5, 5, station]],
    ),
    [[], [1], [10]],
  );
  assert.deepEqual(
    read(
      [0, [11.5, 4, station]],
      [1, [10.5, 4, station], [20.4, 5, station]],
      [11, [10.4, 5, station]],
    ),
    [[], [10], [15]],
  );
  assert.deepEqual(
    read(
      [0, [11.5, 4, station]],
      [1, [10.5, 4, station], [20.5, 5, station]],
      [11, [10.5, 5, station]],
    ),
    [[], [10], [10, 15]],
  );
  // At a single pole, a bus back two minutes later is a second call; closer, the
  // rank was corrected.
  assert.deepEqual(read([0, [2.5, 4], [4.5, 8]], [1, [1.5, 4], [3.5, 8]], [3, [1.5, 8]]), [
    [],
    [1, 3],
    [1, 2],
  ]);
  assert.deepEqual(read([0, [2.5, 4], [3.5, 8]], [1, [1.5, 4], [2.5, 8]], [2, [1.5, 8]]), [
    [],
    [1, 2],
    [],
  ]);
});

test('two runs of one trip_id are two buses', () => {
  // A line described by its headway: one trip, a train every five minutes.
  const train = (run) => ({ run, passage: undefined });
  const boards = [0, 1, 2].map((minute) => [
    minute,
    [2.5 - minute, 1, train('11:00_T')],
    [3.5 - minute, 1, train('11:01_T')],
  ]);
  assert.deepEqual(read(...boards), [[], [1, 2], [1]]);
});

test('a rank missing or changed from one read to the next is one call', () => {
  assert.deepEqual(read([0, [6.5, 3]], [1, [6.2]], [2, [5.5, 3]], [3, [6.1]], [4, [5.2, 3]]), [
    [],
    [],
    [5],
    [],
    [],
  ]);
  // Just at the crossing.
  assert.deepEqual(read([0, [6.5, 3]], [1, [5.5]]), [[], [5]]);
  assert.deepEqual(read([0, [6.5]], [1, [5.5, 3]]), [[], [5]]);
  assert.deepEqual(read([0, [6.5, 3]], [1, [5.5, 4]]), [[], [5]]);
  // The rank gone, and the bus four minutes ahead.
  assert.deepEqual(read([0, [11.5, 3]], [1, [6.5]]), [[], [10]]);
  // The rank back with an estimate several minutes later.
  assert.deepEqual(read([0, [6.5]], [1, [5.5]], [2, [9.5, 3]], [3, [5.5, 3]]), [[], [5], [], []]);
  // The rank gone, a bus about to call put off by a few minutes.
  assert.deepEqual(read([0, [2.5, 3]], [1, [1.5, 3]], [2, [5.5]], [7, [0.5]]), [
    [],
    [1],
    [],
    [2, 3],
  ]);
});

test('another rank more than ten minutes later is another call', () => {
  // The first call left the board before its time.
  assert.deepEqual(read([0, [11.5, 4]], [1, [10.5, 4]], [2, [25.5, 40]], [18, [9.5, 40]]), [
    [],
    [10],
    [],
    [10, 15],
  ]);
});

test('without ranks, the calls of a loop are told apart by their times', () => {
  assert.deepEqual(follow([[17.5], [47.5]]), [...ONCE, ...ONCE]);
  // Both on the board, the second one is not the first one put off.
  assert.deepEqual(read([0, [11.5], [22.5]], [1, [10.5], [21.5]], [12, [10.5]]), [
    [],
    [10],
    [10, 15],
  ]);
  // The board shows the second call once the bus has left the first one...
  assert.deepEqual(
    read([0, [3.5]], [1, [2.5]], [2, [1.5]], [4, [17.5]], [7, [14.5]], [19, [2.5]]),
    [[], [2], [1], [], [15], [2, 3, 5, 10]],
  );
});

test('without ranks, a bus due then back is a second call from ten minutes on', () => {
  const back = (gap) =>
    read([0, [6.5]], [1, [5.5]], [7], [8, [gap - 1.5]], [12, [gap - 5.5]]).flat();
  assert.deepEqual(back(9.9), [5]);
  assert.deepEqual(back(10.1), [5, 5]);
});

test('without ranks, a bus put off is still the same one', () => {
  // Due in 11 minutes, then in 25: its "10" is not announced again.
  assert.deepEqual(read([0, [11.5]], [1, [10.5]], [2, [25.5]], [12, [15.5]], [18, [9.5]]), [
    [],
    [10],
    [],
    [15],
    [],
  ]);
  // After a hole in the reads, nobody knows if it left: nothing is announced twice.
  assert.deepEqual(read([0, [6.5]], [1, [5.5]], [31, [8.5]], [32, [5.5]], [35, [2.5]]), [
    [],
    [5],
    [],
    [],
    [2, 3],
  ]);
  // A good read without the bus, once due, says it has left.
  assert.deepEqual(
    read([0, [6.5]], [1, [5.5]], [10], [25], [31, [8.5]], [32], [35, [4.5]]).flat(),
    [5, 5],
  );
});

test('without ranks, a feed listing every call tells a loop from a late bus', () => {
  const only = { comesBack: false };
  const loop = { comesBack: true };
  // Due, absent, then back much later: late, the feed never had a second call.
  assert.deepEqual(
    read(
      [0, [6.5, undefined, only]],
      [1, [5.5, undefined, only]],
      [6, [0.5, undefined, only]],
      [7],
      [8, [18.5, undefined, only]],
      [22, [4.5, undefined, only]],
    ),
    [[], [5], [1, 2, 3], [], [], [10, 15]],
  );
  // The second call, even after a hole in the reads or before the first one was due.
  for (const minute of [8, 40, 2]) {
    assert.deepEqual(
      read(
        [0, [6.5, undefined, loop]],
        [1, [5.5, undefined, loop]],
        [minute, [26.5, undefined, only]],
        [minute + 22, [4.5, undefined, only]],
      ),
      [[], [5], [], [5, 10, 15]],
    );
  }
  // As many calls to come as before: the bus is put off.
  assert.deepEqual(
    read(
      [0, [11.5, undefined, loop]],
      [1, [10.5, undefined, loop]],
      [2, [25.5, undefined, loop]],
      [12, [15.5, undefined, loop]],
      [18, [9.5, undefined, loop]],
    ),
    [[], [10], [], [15], []],
  );
  // Three calls: the time tells the first two apart.
  assert.deepEqual(
    read(
      [0, [2.5, undefined, loop]],
      [1, [1.5, undefined, loop]],
      [3, [29.5, undefined, loop]],
      [30, [2.5, undefined, loop]],
    ),
    [[], [1], [], [2, 3, 5, 10, 15]],
  );
});

test('a late bus missing from a read after its time is still known', () => {
  assert.deepEqual(read([0, [11.5, 3]], [1, [10.5, 3]], [12], [13, [12.5, 3]], [15, [10.5, 3]]), [
    [],
    [10],
    [],
    [],
    [],
  ]);
});

test('nothing is announced for a bus already gone', () => {
  assert.deepEqual(read([0, [6.5, 3]], [2], [7, [-0.2, 3]]), [[], [], []]);
  // Still on its way, however late it is seen again; or read at long intervals.
  assert.deepEqual(read([0, [6.5, 3]], [2], [6, [0.5, 3]]), [[], [], [1, 2, 3, 5]]);
  assert.deepEqual(read([0, [6.5, 3]], [7, [-0.2, 3]]), [[], [1, 2, 3, 5]]);
});

test('the memory of a stop no longer read ends the day after', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW * 1000 });
  const gladys = createFakeGladys();
  const stop = { type: STOP_TYPE, key: 'stop', deviceExternalId: () => 'stop' };
  const passage = call(NOW, 11.5, 3);
  await publishSceneEvents(gladys, stop, 'Stop', [passage], 'en');
  await publishSceneEvents(gladys, stop, 'Stop', [{ ...passage, minutes: 9 }], 'en');
  /** Whether "10" is still known as announced, `hours` later. */
  const known = async (hours) => {
    t.mock.timers.setTime((NOW + hours * 3600) * 1000);
    forgetSceneReadings();
    gladys.sceneEvents.length = 0;
    t.mock.timers.setTime(NOW * 1000);
    await publishSceneEvents(gladys, stop, 'Stop', [passage], 'en');
    await publishSceneEvents(gladys, stop, 'Stop', [{ ...passage, minutes: 9 }], 'en');
    return gladys.sceneEvents.length === 0;
  };
  assert.equal(await known(11), true);
  assert.equal(await known(13), false);
});

test('a new configuration announces nothing twice, even from another source', async () => {
  const gladys = createFakeGladys();
  const stop = { type: STOP_TYPE, key: 'stop', deviceExternalId: () => 'stop' };
  const now = Math.floor(Date.now() / 1000);
  const board = (...calls) => publishSceneEvents(gladys, stop, 'Stop', calls, 'en');
  const fired = () => gladys.sceneEvents.map(({ data }) => Number(data.threshold));
  const planned = { run: '20270105_10:40_x_T', passage: 'T|1798000000000' };
  await board(call(now, 11.5, 0, planned));
  await board(call(now, 9.5, 0, planned));
  assert.deepEqual(fired(), [10]);
  // An API key was added: the timetable gives way to the real time.
  forgetSceneReadings();
  await board(call(now, 14.5, 3));
  await board(call(now, 9.5, 3));
  assert.deepEqual(fired(), [10]);
  await board(call(now, 4.5, 3));
  assert.deepEqual(fired(), [10, 5]);
  // From then on its calls are told apart by their ranks again.
  await board(call(now, 0.5, 3), call(now, 6.5, 9));
  await board(call(now, 4.5, 9));
  assert.deepEqual(fired(), [10, 5, 1, 2, 3, 5]);
});

test('a hole in the reads fires nothing by itself', async () => {
  const gladys = createFakeGladys();
  const stop = { type: STOP_TYPE, key: 'stop', deviceExternalId: () => 'stop' };
  const now = Math.floor(Date.now() / 1000);
  const board = (wait) => publishSceneEvents(gladys, stop, 'Stop', [call(now, wait, 3)], 'en');
  await board(11.5);
  await board(9.5);
  for (const forget of [() => forgetSceneReading('stop'), forgetSceneReadings]) {
    forget();
    await board(4.5);
    assert.equal(gladys.sceneEvents.length, 1);
    await board(11.5);
    await board(9.5);
  }
  // "5" was never announced.
  await board(4.5);
  assert.deepEqual(
    gladys.sceneEvents.map(({ data }) => data.threshold),
    ['10', '5'],
  );
});
