// -----------------------------------------------------------------------------
// Scene triggers (manifest `scene_triggers`, Gladys >= 5.1.0).
//
// A device feature is a state, and Gladys already knows how to start a scene
// on a state. A scene trigger is the other thing: an event, something that
// HAPPENED between two reads — a line just went down, the bus crossed the
// "5 minutes away" mark, the last bike of a station was taken. The core
// matches the event against the filters the scene author configured, and it
// only does equality and membership: every threshold is decided here, and
// travels as a plain value the scene can compare for equality.
//
// Events are computed from two consecutive reads of the same device, in the
// poll path (see `pollDevice` in src/devices/index.js):
//   - nothing fires on the first read after a start: there is no transition
//     without a previous value, and a container restart must not announce
//     that a line "just went back to normal";
//   - a value the feed did not send is not a transition either.
//
// A failed publication only costs the event: the poll has already published
// its states.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { DEVICE_TYPE as STOP_TYPE } from '../devices/stop.js';
import { DEVICE_TYPE as LINES_TYPE } from '../devices/lineStatus.js';
import { DEVICE_TYPE as BIKE_TYPE } from '../devices/bikeStation.js';
import { LINE_STATUS } from '../api/lines.js';

const logger = createLogger({ name: 'scenes' });

/** Keys of the `scene_triggers` declared in the manifest. Never rename one. */
export const SCENE_TRIGGERS = {
  DEPARTURE_APPROACHING: 'departure_approaching',
  LINE_STATUS_CHANGED: 'line_status_changed',
  BIKE_STATION_CHANGED: 'bike_station_changed',
};

/**
 * The "minutes before the departure" marks a scene can wait for. They are the
 * options of the `threshold` select of the manifest: test/manifest.test.js
 * keeps both lists identical.
 */
export const DEPARTURE_THRESHOLDS = [1, 2, 3, 5, 10, 15];

/** Values of the `event` field of the line trigger. */
export const LINE_EVENTS = {
  DISRUPTED: 'disrupted',
  RESTORED: 'restored',
  NOTICE: 'notice',
};

/** Values of the `event` field of the bike station trigger. */
export const BIKE_EVENTS = {
  NO_BIKE: 'no_bike',
  BIKES_BACK: 'bikes_back',
  NO_DOCK: 'no_dock',
  DOCKS_BACK: 'docks_back',
  OUT_OF_SERVICE: 'out_of_service',
  BACK_IN_SERVICE: 'back_in_service',
};

/** @type {Map<string, unknown>} previous reading (a stop: its passages), per blueprint key. */
const previousReadings = new Map();

/**
 * Forget the previous reading of one device: the next one starts afresh
 * (a stop in a long outage, src/devices/outage.js). A stop keeps the thresholds
 * already fired: the same bus is not announced twice.
 * @param {string} key the blueprint key
 */
export function forgetSceneReading(key) {
  const previous = previousReadings.get(key);
  if (!Array.isArray(previous)) {
    previousReadings.delete(key);
    return;
  }
  // A stop no longer watched is not read again: this is where its memory ends.
  dropOldPassages(previous, Date.now() / 1000);
  if (previous.length === 0) previousReadings.delete(key);
  for (const { calls } of previous) {
    for (const above of calls.values()) above.clear();
  }
}

/**
 * A read of one device failed: a bus it would have shown then gone is not announced
 * at the next good read, when it is on the board for a few seconds more.
 * @param {string} key the blueprint key
 */
export function missSceneReading(key) {
  const previous = previousReadings.get(key);
  if (!Array.isArray(previous)) return;
  for (const passage of previous) passage.missed = true;
}

/** Forget the previous reading of every device (configuration change). */
export function forgetSceneReadings() {
  for (const key of [...previousReadings.keys()]) forgetSceneReading(key);
  // The source may change, and with it the way it names its runs.
  for (const passages of previousReadings.values()) {
    for (const passage of passages) passage.unsure = true;
  }
}

/** Forget everything (tests). */
export function clearSceneMemory() {
  previousReadings.clear();
}

const isCount = (value) => Number.isFinite(value);

/**
 * Two times of the same passage are never this far apart, and two runs of the
 * same trip_id (one a day) always are.
 */
const SAME_RUN_SECONDS = 12 * 60 * 60;

/**
 * A bus calling at two quays of a station this close is one passage. A real
 * loop comes back later than that.
 */
const SAME_PASSAGE_SECONDS = 10 * 60;

/**
 * At a single pole, two calls closer than this are one, whose rank or planned
 * time was corrected: the shortest loops seen take two minutes.
 */
const SAME_CALL_SECONDS = 90;

/** Forget the passages of the day before, in place. */
function dropOldPassages(passages, nowSeconds) {
  const kept = passages.filter(({ time }) => time > nowSeconds - SAME_RUN_SECONDS);
  passages.splice(0, passages.length, ...kept);
}

/** The call of a departure whose source does not tell the calls of a run apart. */
const ANY_CALL = '';

/**
 * @typedef {{ run: string, tripId?: string, time: number, calls: Map<string, Set<number>>,
 *   above: Set<number>, fired: Set<number>, readAt: number, missed: boolean,
 *   unsure: boolean, comesBack?: boolean }} Passage
 *   One passage of one run at the stop. `time`: when it was last said due (POSIX
 *   seconds); `calls`: the thresholds each of its calls was seen above (two quays of
 *   a station are two calls), `above` those of the last call read; `fired`: the
 *   thresholds announced, once for all its calls; `readAt`: the last read of the
 *   stop, `missed` when the bus was not in it, or it failed; `unsure`: known from before a
 *   configuration change; `comesBack`: whether the feed listed a later call of the
 *   run at the stop (undefined: it does not list them all)
 */

/** Whether only the time tells if a call is one of a passage. */
const timeOnly = (passage, call) => !call || passage.calls.has(ANY_CALL) || passage.unsure;

/**
 * Whether a departure without a rank, far from the last known time of a passage of
 * its run, is that bus put off, rather than the next call of a loop.
 *
 * @param {Passage} passage
 * @param {{ comesBack?: boolean }} departure
 * @param {number} nowSeconds POSIX time
 */
function isPutOff(passage, departure, nowSeconds) {
  // The feed lists the calls to come: it had no other one, or it has one less.
  if (passage.comesBack === false) return true;
  if (passage.comesBack && departure.comesBack === false) return false;
  // Else only the time tells: a bus due by now has called. After a hole in the
  // reads it may as well be late: nothing is announced twice.
  return (
    passage.time > nowSeconds + SAME_CALL_SECONDS ||
    nowSeconds - passage.readAt > SAME_PASSAGE_SECONDS
  );
}

/**
 * The passage a departure belongs to, among the known ones.
 *
 * @param {Passage[]} passages
 * @param {{ run: string, passage?: string, tripId?: string, severalStops?: boolean,
 *   comesBack?: boolean, time: number }} departure
 * @param {number} nowSeconds POSIX time
 * @param {Set<Passage>} seen the passages already found on this board
 * @returns {Passage | undefined}
 */
function findPassage(passages, departure, nowSeconds, seen) {
  const { run, passage: call, tripId, severalStops, time } = departure;
  const gap = (passage) => Math.abs(passage.time - time);
  const sameRun = passages
    .filter(
      (passage) =>
        // The timetable and the real time name a run differently: after a change of
        // configuration, the trip_id tells.
        (passage.run === run || (passage.unsure && passage.tripId === tripId)) &&
        gap(passage) < SAME_RUN_SECONDS,
    )
    .sort((a, b) => gap(a) - gap(b));
  const known = call && sameRun.find(({ calls }) => calls.has(call));
  if (known || sameRun.length === 0) return known || undefined;

  const [closest] = sameRun;
  const wide = severalStops || timeOnly(closest, call);
  if (gap(closest) < (wide ? SAME_PASSAGE_SECONDS : SAME_CALL_SECONDS)) return closest;
  if (call) return undefined;
  return sameRun.find((passage) => !seen.has(passage) && isPutOff(passage, departure, nowSeconds));
}

/**
 * The thresholds the buses of a stop just crossed.
 *
 * A bus is followed by its passage (its run, and its call at the stop), so the
 * next bus of the same route taking the place of the one that just left is never
 * mistaken for a crossing, nor is the same trip of the next day. Every mark
 * crossed fires, not only the closest one: a stop read every five minutes can go
 * from 11 to 4 in one step, and a scene waiting for "10" is as entitled to run as
 * one waiting for "5". A bus never seen above a mark does not fire it: it
 * appeared, it did not approach.
 *
 * A mark fires once per passage: an estimate that goes 6, 5, 6, 5 is one bus, and
 * so is a bus calling at two quays of a station. One missing from a read is still
 * followed at the next one, unless it has left meanwhile.
 *
 * @param {Passage[]} passages what is known of the passages, updated
 * @param {{ run?: string, passage?: string, tripId?: string, severalStops?: boolean,
 *   comesBack?: boolean, route: string, time: number, minutes: number }[]} departures soonest first
 * @param {number} nowSeconds POSIX time
 * @returns {{ departure: object, threshold: number }[]}
 */
export function departureCrossings(passages, departures, nowSeconds) {
  dropOldPassages(passages, nowSeconds);
  const crossings = [];
  const seen = new Set();
  for (const departure of departures) {
    const { run, tripId, time, comesBack, passage: call } = departure;
    if (!run) continue;
    let passage = findPassage(passages, departure, nowSeconds, seen);
    if (!passage) {
      passage = { time, calls: new Map(), above: new Set(), fired: new Set() };
      passages.push(passage);
    }
    // The next quay of the same bus has its own waits; a call renamed keeps them.
    const renamed = timeOnly(passage, call) || Math.abs(passage.time - time) < SAME_CALL_SECONDS;
    const above = (call && passage.calls.get(call)) || (renamed ? passage.above : new Set());
    passage.calls.set(call || ANY_CALL, above);
    Object.assign(passage, { run, tripId, time, comesBack, above, unsure: false });
    seen.add(passage);
    // Back on the board once gone: nothing to announce any more.
    if (passage.missed && time < nowSeconds) continue;
    for (const threshold of DEPARTURE_THRESHOLDS) {
      if (departure.minutes > threshold) {
        above.add(threshold);
      } else if (above.has(threshold) && !passage.fired.has(threshold)) {
        passage.fired.add(threshold);
        crossings.push({ departure, threshold });
      }
    }
  }
  for (const passage of passages) {
    passage.readAt = nowSeconds;
    passage.missed = !seen.has(passage);
  }
  return crossings;
}

/**
 * The line events between two reads: one per line whose status changed.
 *
 * "Unknown" is a hole in the feed, not a status: a line going from disrupted
 * to unknown has not been restored, and one never known before is not news. Across
 * the hole, a line is compared with its last known status (`lastKnownLines`).
 *
 * @param {{ lines: { id: string, status: string }[] }} previous
 * @param {{ lines: { id: string, status: string, message: string }[] }} current
 * @returns {{ line: object, event: string }[]}
 */
export function lineEvents(previous, current) {
  const before = new Map((previous?.lines ?? []).map((line) => [line.id, line.status]));
  const events = [];
  for (const line of current?.lines ?? []) {
    const was = before.get(line.id);
    if (!was || was === LINE_STATUS.UNKNOWN || line.status === LINE_STATUS.UNKNOWN) continue;
    if (was === line.status) continue;
    if (line.status === LINE_STATUS.DISRUPTED) {
      events.push({ line, event: LINE_EVENTS.DISRUPTED });
    } else if (line.status === LINE_STATUS.NORMAL) {
      events.push({ line, event: LINE_EVENTS.RESTORED });
    } else if (line.status === LINE_STATUS.NOTICE && was === LINE_STATUS.NORMAL) {
      // A notice after a disruption is the service resuming: the RESTORED
      // event follows once the line is back to normal.
      events.push({ line, event: LINE_EVENTS.NOTICE });
    }
  }
  return events;
}

/**
 * The bike station events between two reads of one station.
 *
 * @param {{ bikes?: number, docks?: number, installed?: boolean }} previous
 * @param {{ bikes?: number, docks?: number, installed?: boolean }} current
 * @returns {string[]} values of BIKE_EVENTS
 */
export function bikeStationEvents(previous, current) {
  // A station leaving the feed (removed for the winter) is one event, not
  // three: it reads as 0 bikes and 0 docks too, and "no bike left" plus "no
  // free dock" on top of "out of service" would run three scenes for one
  // fact. Its return is likewise one "back in service".
  if (current.absent && !previous.absent) {
    return previous.installed === false ? [] : [BIKE_EVENTS.OUT_OF_SERVICE];
  }
  if (previous.absent && !current.absent) {
    return current.installed === false ? [] : [BIKE_EVENTS.BACK_IN_SERVICE];
  }
  if (current.absent) {
    return [];
  }
  const events = [];
  if (isCount(previous.bikes) && isCount(current.bikes)) {
    if (previous.bikes > 0 && current.bikes === 0) events.push(BIKE_EVENTS.NO_BIKE);
    if (previous.bikes === 0 && current.bikes > 0) events.push(BIKE_EVENTS.BIKES_BACK);
  }
  if (isCount(previous.docks) && isCount(current.docks)) {
    if (previous.docks > 0 && current.docks === 0) events.push(BIKE_EVENTS.NO_DOCK);
    if (previous.docks === 0 && current.docks > 0) events.push(BIKE_EVENTS.DOCKS_BACK);
  }
  if (previous.installed === true && current.installed === false) {
    events.push(BIKE_EVENTS.OUT_OF_SERVICE);
  }
  if (previous.installed === false && current.installed === true) {
    events.push(BIKE_EVENTS.BACK_IN_SERVICE);
  }
  return events;
}

/**
 * The scene events a read produced, as `{ key, data }` ready for
 * `publishSceneEvent`.
 *
 * The device fields (`stop`, `station`) are `source: "devices"` selects: the
 * core compares the external_id sent here with the device the author picked.
 * The line trigger has no device field — there is one line status device —
 * but a `line` select instead.
 *
 * @param {object} blueprint the blueprint that was read
 * @param {string} deviceExternalId
 * @param {string} name the name of the device, for the scene variables
 * @param {unknown} previous the reading before this one (a stop: its passages)
 * @param {unknown} current the reading that was just made
 * @param {string} language
 * @returns {{ key: string, data: Record<string, string | number | boolean | null> }[]}
 */
export function sceneEventsBetween(
  blueprint,
  deviceExternalId,
  name,
  previous,
  current,
  language = 'fr',
) {
  switch (blueprint.type) {
    case STOP_TYPE:
      return departureCrossings(previous, current, Math.floor(Date.now() / 1000)).map(
        ({ departure, threshold }) => ({
          key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
          data: {
            stop: deviceExternalId,
            stop_name: name,
            route: departure.route,
            threshold: String(threshold),
            minutes: departure.minutes,
          },
        }),
      );
    case LINES_TYPE:
      return lineEvents(previous, current).map(({ line, event }) => ({
        key: SCENE_TRIGGERS.LINE_STATUS_CHANGED,
        data: {
          line: line.id,
          line_name: line.name[language],
          event,
          message: line.message,
        },
      }));
    case BIKE_TYPE:
      return bikeStationEvents(previous, current).map((event) => ({
        key: SCENE_TRIGGERS.BIKE_STATION_CHANGED,
        data: {
          station: deviceExternalId,
          station_name: name,
          event,
          bikes: current.bikes ?? null,
          electric_bikes: current.electricBikes ?? null,
          docks: current.docks ?? null,
        },
      }));
    default:
      return [];
  }
}

/**
 * The line status to compare the next one with: a line now unknown (the alerts are
 * too old) keeps the status it had, which it may have left meanwhile.
 * @param {{ lines: { id: string, status: string }[] } | undefined} previous
 * @param {{ lines: { id: string, status: string }[] }} current
 */
function lastKnownLines(previous, current) {
  const before = new Map((previous?.lines ?? []).map((line) => [line.id, line]));
  return {
    lines: current.lines.map((line) =>
      line.status === LINE_STATUS.UNKNOWN ? (before.get(line.id) ?? line) : line,
    ),
  };
}

/**
 * Remember a fresh reading of a device and fire the scene events it produced.
 *
 * @param {object} gladys
 * @param {object} blueprint
 * @param {string} name the name of the device, for the scene variables
 * @param {unknown} reading what `blueprint.onPoll` returned
 * @param {string} [language]
 */
export async function publishSceneEvents(gladys, blueprint, name, reading, language) {
  if (reading === undefined || reading === null) {
    return;
  }
  // A stop remembers its passages, not its last board (`departureCrossings`).
  const isStop = blueprint.type === STOP_TYPE;
  const previous = previousReadings.get(blueprint.key) ?? (isStop ? [] : undefined);
  const known = blueprint.type === LINES_TYPE ? lastKnownLines(previous, reading) : reading;
  previousReadings.set(blueprint.key, isStop ? previous : known);
  if (previous === undefined) {
    return;
  }

  const events = sceneEventsBetween(
    blueprint,
    blueprint.deviceExternalId(gladys),
    name,
    previous,
    reading,
    language,
  );
  for (const { key, data } of events) {
    try {
      await gladys.publishSceneEvent(key, data);
      logger.info(`Scene event ${key} fired for ${name}`);
    } catch (err) {
      logger.warn(`Scene event ${key} for ${name} could not be published: ${err.message}`);
    }
  }
}
