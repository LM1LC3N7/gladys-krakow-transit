// -----------------------------------------------------------------------------
// Transitous (https://transitous.org): the keyless half of the integration.
//
// Transitous is a free, community-run public transport routing service (MOTIS)
// that loads the operator's timetables — and, for some networks, its real-time
// feed — among a thousand other feeds. It needs no key, and it answers what
// the stop table (src/api/stops.js) cannot: which routes call at a stop, which
// way they go, and when the next ones leave.
//
// Its usage policy (https://transitous.org/api/) asks for a User-Agent naming
// the application and a contact (src/api/http.js sends it), for open-source,
// non-commercial use only, and to stay light: the stop descriptions are cached
// for a day, and the departures are only read when the user has no operator
// key (see src/devices/stop.js), never faster than every two minutes.
//
// Transitous ids are the GTFS ids prefixed with the feed (NETWORK.transitousPrefix).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { readBodyJson, request } from './http.js';
import { NETWORK } from '../network.js';
import { normalizeRoute, routeLabel, stopByCode } from './stops.js';

const logger = createLogger({ name: 'transitous' });

export const TRANSITOUS_API_URL = 'https://api.transitous.org/api';

// What a stop is (the routes calling there) only changes with the operator's
// schedule, a few times a year: a day is plenty.
const DESCRIPTION_MAX_AGE_MS = 24 * 60 * 60_000;

/** How long an id Transitous does not know (404) is not asked again. */
export const UNKNOWN_ID_MS = 6 * 60 * 60_000;

/** The end of a board when Transitous does not know every stop_id of the code. */
export const PARTIAL_BOARD = {
  en: 'Incomplete list: Transitous does not know every platform.',
  fr: 'Liste incomplète : Transitous ne connaît pas tous les quais.',
};

/** No stop_id is known: the stop is closed, or numbered anew since this release. */
const UNKNOWN_AT_TRANSITOUS = {
  en: 'Transitous does not know this stop: it is closed, or it has a new number that an update of the integration will bring.',
  fr: 'Transitous ne connaît pas cet arrêt : il est supprimé, ou il a un nouveau numéro qu’une mise à jour de l’intégration apportera.',
};

/** The other platforms have nothing: whether a vehicle comes is unknown. */
const NOTHING_KNOWN = {
  en: 'Transitous does not know every platform of this stop, and has no departure at the others: the next ones are unknown.',
  fr: 'Transitous ne connaît pas tous les quais de cet arrêt, et n’a aucun passage aux autres : les prochains sont inconnus.',
};

/** Error of the Transitous API. */
export class TransitousError extends Error {
  /**
   * @param {string} message
   * @param {{ userMessage?: { en: string, fr: string }, status?: number }} [options]
   *   `userMessage`: what the user is told; `status`: the HTTP status
   */
  constructor(message, { userMessage, status } = {}) {
    super(message);
    this.name = 'TransitousError';
    this.status = status;
    if (userMessage) this.userMessage = userMessage;
  }
}

async function getJson(path) {
  const response = await request(`${TRANSITOUS_API_URL}${path}`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new TransitousError(`Transitous ${path.split('?')[0]} answered HTTP ${response.status}`, {
      status: response.status,
    });
  }
  return readBodyJson(response);
}

/**
 * The GTFS id behind a Transitous id: `ca-bc-TransLink_6637` → `6637`. Trip
 * ids carry a date before the prefix (`20261011_04:31_ca-bc-TransLink_1551`).
 * @param {unknown} transitousId
 */
export function gtfsId(transitousId) {
  const value = String(transitousId ?? '');
  const at = value.lastIndexOf(NETWORK.transitousPrefix);
  return at === -1 ? value : value.slice(at + NETWORK.transitousPrefix.length);
}

/**
 * The label of the route of a Transitous stop time: the one of the stop table
 * for its route_id, else the names Transitous gives.
 * @param {object} entry
 * @returns {string}
 */
function entryRoute(entry) {
  return String(
    routeLabel(gtfsId(entry?.routeId)) ||
      String(entry?.routeShortName ?? '').replace(/^0+(?=.)/, '') ||
      entry?.routeLongName ||
      entry?.displayName ||
      '',
  );
}

/**
 * A headsign without the route it repeats: TransLink writes "3 Main/To Marine
 * Dr Station" and "Canada Line To YVR-Airport", which a board already showing
 * the route reads as "Main/To Marine Dr Station" and "YVR-Airport"; the TTC
 * "Line 1 (Yonge-University) towards Finch Station", read as "Finch Station".
 * @param {string} headsign
 * @param {string} route
 */
export function tidyHeadsign(headsign, route) {
  // A headsign is a few words: the cap keeps the regexes below linear on a
  // hostile one (80 000 spaces).
  let value = String(headsign ?? '')
    .trim()
    .slice(0, MAX_HEADSIGN);
  const prefix = `${route} `;
  if (route && value.toLowerCase().startsWith(prefix.toLowerCase())) {
    value = value.slice(prefix.length);
  }
  // OC Transpo writes both languages, "Hospital ~ Hôpital": the "~" would
  // read as the scheduled-time mark of the boards.
  value = value.replace(/\s+~\s+/g, ' / ');
  // The TTC writes the direction, the route and its name before the
  // destination: "East - 114 Queens Quay East towards Carlaw".
  const towards = /\btowards\s+(.+)$/i.exec(value);
  if (towards) value = towards[1];
  // Calgary Transit writes its headsigns in capitals, "RICHMOND RD SW": they
  // read better as "Richmond Rd SW" (the city quadrants stay in capitals).
  // Opt-in: elsewhere a headsign in capitals is an acronym, "UBC".
  if (NETWORK.titleCaseHeadsigns && !/[a-z]/.test(value)) {
    value = value
      .toLowerCase()
      .replace(/(^|[\s/(-])\p{L}/gu, (letter) => letter.toUpperCase())
      .replace(/\b(Nw|Ne|Sw|Se)\b/g, (quadrant) => quadrant.toUpperCase());
  }
  value = value.replace(/^to\s+/i, '').trim();
  // A network may write its headsigns its own way (MiWay: "N Bristol To
  // Meadowvale", read "Meadowvale (N)").
  if (NETWORK.tidyHeadsign) value = NETWORK.tidyHeadsign(value);
  return value || String(headsign ?? '').trim();
}

// Only the stop itself: by default Transitous answers for the stops around it
// too (the other side of the street, the next bay), and a busy one fills the answer:
// the quiet stop next to it would read as empty. One metre: some poles are drawn
// two metres apart.
const THIS_STOP_ONLY = '&radius=1&exactRadius=true';

/**
 * Whether a code stands for a whole station: asked by one id, its departures leave
 * from others. Asked alone, that id has none of its own.
 * @param {{ ids: string[], query: string[] }} stop
 */
const isStation = (stop) => stop.ids.length > stop.query.length;

/**
 * The next departures at one Transitous stop id, restricted to the GTFS stops
 * of the code: Transitous answers for every stop of a station group (the bus
 * bays around a SkyTrain station), and the sign of bay 2 is not the sign of
 * bay 1.
 * @param {string} id GTFS stop_id (a station answers for its platforms)
 * @param {number} count
 * @param {{ ids: string[], query: string[] }} stop the code: the GTFS stop_ids the
 *   departures may leave from, and the ones asked
 */
async function stopTimesAt(id, count, stop) {
  const ids = new Set(stop.ids);
  const payload = await getJson(
    `/v5/stoptimes?stopId=${encodeURIComponent(NETWORK.transitousPrefix + id)}&n=${count}` +
      (isStation(stop) ? '' : THIS_STOP_ONLY),
  );
  const departures = [];
  for (const entry of Array.isArray(payload?.stopTimes) ? payload.stopTimes : []) {
    if (entry?.cancelled || entry?.tripCancelled) continue;
    const place = entry?.place ?? {};
    if (place.stopId && !ids.has(gtfsId(place.stopId))) continue;
    // A terminus: the trip ends here, nobody boards it.
    if (place.pickupType === 'NOT_ALLOWED') continue;
    const at = Date.parse(place.departure ?? place.arrival);
    const scheduled = Date.parse(place.scheduledDeparture ?? place.scheduledArrival);
    if (!Number.isFinite(at)) continue;
    const route = entryRoute(entry);
    departures.push({
      route,
      headsign: tidyHeadsign(entry.headsign, route),
      tripId: gtfsId(entry.tripId),
      run: entry.tripId,
      // What the scenes follow. The trip alone is not enough: a quiet stop lists
      // the same one several days ahead, and a loop calls twice in one run.
      passage:
        entry.tripId && `${gtfsId(entry.tripId)}|${Number.isFinite(scheduled) ? scheduled : at}`,
      // The quays of a station share its code: a run may call at several.
      severalStops: ids.size > 1,
      time: Math.floor(at / 1000),
      realtime: entry.realTime === true,
      delaySeconds: Number.isFinite(scheduled) ? Math.round((at - scheduled) / 1000) : 0,
    });
  }
  return departures;
}

/**
 * Each departure once. Transitous answers for the stops around the one asked: two
 * ids of a code (its pole in two groups of the feed) list the same departures. One
 * run at one scheduled time is one departure; two buses are two runs.
 * @template {{ run?: string, passage?: string }} T
 * @param {T[]} departures
 * @returns {T[]}
 */
function eachOnce(departures) {
  const seen = new Set();
  return departures.filter(({ run, passage }) => {
    const key = `${run}|${passage}`;
    if (run && seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** @type {Map<string, number>} the ids answered 404, and when (monotonic clock) */
const unknownIds = new Map();

/**
 * The departures at one id, `null` when Transitous does not know it. Such an id is
 * not asked again for a while: the timetable it came from is gone.
 * @param {string} id
 * @param {number} count
 * @param {{ ids: string[], query: string[] }} stop
 * @param {number} mono
 */
async function readKnownId(id, count, stop, mono) {
  const age = mono - unknownIds.get(id);
  if (age >= 0 && age < UNKNOWN_ID_MS) return null;
  try {
    return await stopTimesAt(id, count, stop);
  } catch (err) {
    if (err.status !== 404) throw err;
    unknownIds.set(id, mono);
    return null;
  }
}

/**
 * The next departures of a stop code, from Transitous: the timetable, and the
 * operator's real time where Transitous has it (`realtime: true`). An id that
 * Transitous does not know does not hide the others; any other failure is one of
 * the whole stop, read again soon.
 *
 * @param {string} code the stop code of the sign
 * @param {{ count?: number, mono?: number }} [options] `mono`: monotonic time
 * @returns {Promise<{ departures: { route: string, headsign: string, tripId: string,
 *   passage: string, time: number, realtime: boolean, delaySeconds: number }[],
 *   incomplete: { en: string, fr: string } | null }>} `incomplete`: why the list
 *   may miss departures
 */
export async function stopTimes(code, { count = 10, mono = performance.now() } = {}) {
  const stop = stopByCode(code);
  if (!stop) {
    throw new TransitousError(`Stop ${code} is not in the stop table`);
  }
  const lists = await Promise.all(stop.query.map((id) => readKnownId(id, count, stop, mono)));
  const unknown = new Set(stop.query.filter((_, index) => lists[index] === null));
  if (unknown.size === lists.length) {
    throw new TransitousError(`Transitous does not know stop ${code}`, {
      status: 404,
      userMessage: UNKNOWN_AT_TRANSITOUS,
    });
  }
  const departures = eachOnce(lists.flatMap((list) => list ?? [])).sort((a, b) => a.time - b.time);
  const incomplete = unknown.size > 0 ? PARTIAL_BOARD : null;
  if (incomplete && departures.length === 0) throw nothingKnown(code);
  return { departures, incomplete };
}

/** Nothing on an incomplete list: "no departure" is not known. */
const nothingKnown = (code) =>
  new TransitousError(`No departure of stop ${code} at the platforms Transitous knows`, {
    userMessage: NOTHING_KNOWN,
  });

/** The longest headsign read; the rest is cut. */
const MAX_HEADSIGN = 200;

/** @type {Map<string, { at: number, value: object }>} per stop; `at` on the monotonic clock. */
const descriptions = new Map();

/** Forget every stop description and unknown id (tests). */
export function clearTransitousCache() {
  unknownIds.clear();
  descriptions.clear();
}

/**
 * The routes calling at a stop, each with its direction — what tells
 * "Davie St @ Bidwell St (6 → Downtown)" from the stop across the street —
 * and the trips seen there, which name the route and the direction of a
 * real-time prediction whose feed only carries the trip. Cached for a day;
 * `null` when Transitous cannot answer (the caller falls back on the stop
 * name).
 *
 * @param {string} code
 * @param {{ mono?: number }} [options] `mono`: monotonic time, the age of the cache
 * @returns {Promise<{ code: string, name: string,
 *   routes: { route: string, headsigns: string[] }[],
 *   trips: Map<string, { route: string, headsign: string }> } | null>}
 */
export async function describeStop(code, { mono = performance.now() } = {}) {
  const cached = descriptions.get(code);
  // Monotonic age; a negative one is stale.
  if (cached && mono - cached.at >= 0 && mono - cached.at < DESCRIPTION_MAX_AGE_MS) {
    return cached.value;
  }
  const stop = stopByCode(code);
  if (!stop) return null;
  try {
    // Twenty departures cover every route of all but the busiest stops.
    const { departures } = await stopTimes(code, { count: 20, mono });
    // A route may call in both directions at a terminus or on a loop: keep
    // every direction, in order of appearance.
    const byRoute = new Map();
    const trips = new Map();
    for (const departure of departures) {
      const headsigns = byRoute.get(departure.route) ?? [];
      if (departure.headsign && !headsigns.includes(departure.headsign)) {
        headsigns.push(departure.headsign);
      }
      byRoute.set(departure.route, headsigns);
      trips.set(departure.tripId, { route: departure.route, headsign: departure.headsign });
    }
    const routes = [...byRoute]
      .map(([route, headsigns]) => ({ route, headsigns }))
      .sort((a, b) => a.route.localeCompare(b.route, 'en', { numeric: true }));
    const value = { code, name: stop.name, routes, trips };
    descriptions.set(code, { at: mono, value });
    return value;
  } catch (err) {
    logger.debug(`Stop ${code} could not be described: ${err.message}`);
    return cached?.value ?? null;
  }
}

/** The description already known for a stop, without any request. */
export function knownStop(code) {
  return descriptions.get(code)?.value ?? null;
}

/**
 * "6 → Downtown, 50 → Waterfront": the routes of a stop with their directions.
 * @param {{ routes: { route: string, headsigns: string[] }[] } | null} description
 */
export function formatRoutes(description) {
  return (description?.routes ?? [])
    .map(({ route, headsigns }) =>
      headsigns?.length ? `${route} → ${headsigns.join('/')}` : route,
    )
    .join(', ');
}

/**
 * The upcoming departures of a watched stop from Transitous, in the shape the
 * operator's real-time path produces (src/api/realtime.js `departuresFromFeed`),
 * so the devices, widgets and scenes do not care where the board came from.
 *
 * @param {{ id: string, routes: string[] }} stop
 * @param {{ now?: number, mono?: number }} [options] `mono`: monotonic time
 * @returns {Promise<{ departures: object[], incomplete: { en: string, fr: string } | null }>}
 */
export async function scheduledDepartures(stop, { now = Date.now(), mono } = {}) {
  const nowSeconds = Math.floor(now / 1000);
  const board = await stopTimes(stop.id, { count: 10, mono });
  const departures = board.departures
    .filter((departure) => departure.time >= nowSeconds - 30)
    .filter(
      (departure) =>
        stop.routes.length === 0 || stop.routes.includes(normalizeRoute(departure.route)),
    )
    .map((departure) => ({
      route: departure.route,
      headsign: departure.headsign,
      tripId: departure.tripId,
      run: departure.run,
      passage: departure.passage,
      severalStops: departure.severalStops,
      time: departure.time,
      minutes: Math.max(0, Math.floor((departure.time - nowSeconds) / 60)),
      delaySeconds: departure.delaySeconds,
      realtime: departure.realtime,
    }));
  if (departures.length === 0 && board.incomplete) throw nothingKnown(stop.id);
  return { departures, incomplete: board.incomplete };
}
