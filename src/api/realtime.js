// -----------------------------------------------------------------------------
// The operator's real-time feeds (GTFS-Realtime), read with the user's key —
// or without one when the operator publishes them in the open.
//
// Two consequences of how they are served shape this module:
//
//   - the predictions come as ONE TripUpdates feed covering the whole network:
//     it is read once per refresh interval, decoded for every watched stop at
//     once, and each stop takes its share from that cache. Watching ten stops
//     costs exactly what watching one does. An operator answering stop by
//     stop instead (the TTC's NextBus, `NETWORK.realtime.stopFeed`) is read
//     once per interval and stop, translated to the same stop time updates;
//   - a bad key, a quota and a rate limit come back as HTTP errors: they are
//     turned into a bilingual message the user can act on
//     (`RealtimeApiError`), rather than a bare "HTTP 403".
//
// The key may travel in the URL (TransLink): no URL is ever logged whole.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  MAX_ERROR_BODY_BYTES,
  readBody,
  readBodyJson,
  readBodyText,
  request,
  SourcePausedError,
} from './http.js';
import {
  GtfsRealtimeDecodeError,
  decodeTripUpdates,
  STOP_SCHEDULE_RELATIONSHIP,
  TRIP_SCHEDULE_RELATIONSHIP,
} from './gtfsRealtime.js';
import { stopPlatformId } from '../config.js';
import { readFloorMs } from '../devices/pollSchedule.js';
import { GROUPS, groupOf, NETWORK, prefixed, unprefixed } from '../network.js';
import { normalizeRoute, routeLabel, stopByCode } from './stops.js';
import { knownStop, tidyHeadsign } from './transitous.js';
import { noteRouteId, noteTripId, routeOfTrip } from './routeTable.js';

const logger = createLogger({ name: 'realtime' });

// A prediction this far in the past is a vehicle that has left: the feed keeps
// a stop time update for a short while after the vehicle served the stop.
const DEPARTED_GRACE_SECONDS = 30;

// A feed whose header is older than this is not real-time any more: the
// operator's side has stalled. It is still served (it is the best information
// there is), but the logs say so once.
export const STALE_FEED_SECONDS = 5 * 60;

// A TripUpdates header older than this is a feed that stopped: its
// predictions are not shown as real time any more, the read fails (and the
// outage of src/devices/outage.js says so) rather than publish a board of
// hours-old times, or an empty one that reads "no departure". Kraków rebuilds
// its feeds every few seconds: ten minutes without a new header is a feed
// that stopped.
export const DEAD_FEED_SECONDS = 10 * 60;

// The floor between two reads of the TripUpdates feed: the operator's own
// rebuild period (Kraków: every few seconds, so the 30 s floor of
// src/network.js decides), never read again sooner.
export const FEED_REBUILD_MS = NETWORK.realtime?.rebuildMs ?? 30_000;

// A network without a real-time feed (RTC Québec) never reads one: the label
// only has to exist.
const KEY = NETWORK.realtime?.keyLabel ?? { en: 'API key', fr: 'clé d’API' };

// A trip calling again at a stop this much later is a loop.
const LOOP_SECONDS = 10 * 60;

/** Error of the operator's API, with the explanation the user can act on. */
export class RealtimeApiError extends Error {
  /**
   * @param {string} message technical message, for the logs
   * @param {{ status?: number, userMessage?: { en: string, fr: string } }} [details]
   */
  constructor(message, { status, userMessage } = {}) {
    super(message);
    this.name = 'RealtimeApiError';
    this.status = status;
    this.userMessage = userMessage;
  }
}

export const MISSING_KEY_MESSAGE = {
  en: `No ${KEY.en}: create one on the ${NETWORK.operator} developer portal and paste it in the configuration.`,
  fr: `Aucune ${KEY.fr} : créez-en une sur le portail développeurs de ${NETWORK.operator} et collez-la dans la configuration.`,
};

/**
 * Turn a refused request into a RealtimeApiError carrying what to do about it.
 * The body is matched loosely and never echoed whole: it is the operator's,
 * not ours.
 *
 * @param {number} status
 * @param {string} body
 * @param {string} feed the feed name, for the logs
 * @returns {RealtimeApiError}
 */
/**
 * A feed the server no longer publishes (HTTP 404 or 410).
 * @param {string} feed
 * @param {number} status
 */
function goneMessage(feed, status) {
  return {
    en: `The ${NETWORK.operator} ${feed} feed is not published any more (HTTP ${status}): no value is shown until it comes back.`,
    fr: `Le flux ${feed} de ${NETWORK.operator} n’est plus publié (HTTP ${status}) : aucune valeur n’est affichée jusqu’à son retour.`,
  };
}

/** A feed answered that is not GTFS-Realtime (HTML page, empty, cut short). */
export const UNREADABLE_FEED_MESSAGE = {
  en: `${NETWORK.operator} answered something that is not a real-time feed (a web page, an empty or cut file): the next refresh will try again.`,
  fr: `${NETWORK.operator} a répondu autre chose qu’un flux temps réel (une page web, un fichier vide ou coupé) : le prochain rafraîchissement réessaiera.`,
};

/**
 * A decoding error given the message the status line shows (review r1, M2);
 * any other error as it is.
 * @param {Error} err
 */
export function withUnreadableMessage(err) {
  if (err instanceof GtfsRealtimeDecodeError && !err.userMessage) {
    err.userMessage = UNREADABLE_FEED_MESSAGE;
  }
  return err;
}

export function realtimeErrorFor(status, body, feed) {
  const text = String(body ?? '').toLowerCase();
  const message = `${NETWORK.operator} ${feed} feed answered HTTP ${status}`;
  // An open feed has no key to refuse nor quota to exhaust: a refusal there
  // is the operator's side failing, which the next refresh may not see.
  const keyed = !NETWORK.realtime?.keyless;
  if (keyed && text.includes('quota')) {
    return new RealtimeApiError(`${message} (quota)`, {
      status,
      userMessage: {
        en: `The quota of your ${KEY.en} is used up. Raise the refresh intervals.`,
        fr: `Le quota de votre ${KEY.fr} est épuisé. Augmentez les intervalles de rafraîchissement.`,
      },
    });
  }
  if (status === 429) {
    return new RealtimeApiError(`${message} (rate limited)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} is rate limiting requests right now: the next refresh will try again.`,
        fr: `${NETWORK.operator} limite les requêtes en ce moment : le prochain rafraîchissement réessaiera.`,
      },
    });
  }
  if (status === 404 || status === 410) {
    // A feed taken off the server (review r1, M2): said as such; the source
    // pauses like after a 5xx (`pauseGone` in `get`).
    return new RealtimeApiError(`${message} (feed gone)`, {
      status,
      userMessage: goneMessage(feed, status),
    });
  }
  if (keyed && (status === 401 || status === 403 || text.includes('key'))) {
    return new RealtimeApiError(`${message} (key refused)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} refused the API key: check it on the developer portal (${NETWORK.realtime?.portal}).`,
        fr: `${NETWORK.operator} a refusé la clé d’API : vérifiez-la sur le portail développeurs (${NETWORK.realtime?.portal}).`,
      },
    });
  }
  return new RealtimeApiError(message, { status });
}

/**
 * GET one feed with the user's key (none for an open feed).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @param {string} accept the media type asked for
 * @returns {Promise<Response>} an OK response
 */
async function get(config, url, feed, accept) {
  if (!config.api_key && !NETWORK.realtime.keyless) {
    throw new RealtimeApiError('No API key configured', { userMessage: MISSING_KEY_MESSAGE });
  }
  const authorized = NETWORK.realtime.authorize(url, config.api_key);
  let response;
  try {
    response = await request(authorized.url, {
      headers: { ...authorized.headers, Accept: accept },
      // A feed taken off the server is asked again ever later, not once per
      // refresh without end (review r1, M2).
      pauseGone: true,
    });
  } catch (err) {
    if (err instanceof SourcePausedError) {
      const minutes = Math.max(1, Math.ceil(err.retryInMs / 60_000));
      const gone = err.status === 404 || err.status === 410;
      throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed: ${err.message}`, {
        userMessage: gone
          ? {
              en: `${goneMessage(feed, err.status).en} Next try in ${minutes} min.`,
              fr: `${goneMessage(feed, err.status).fr} Prochain essai dans ${minutes} min.`,
            }
          : {
              en: `${NETWORK.operator} did not answer well lately: next try in ${minutes} min.`,
              fr: `${NETWORK.operator} a mal répondu ces derniers temps : prochain essai dans ${minutes} min.`,
            },
      });
    }
    // A network error message may quote the URL, and the URL may hold the key.
    throw new RealtimeApiError(
      `${NETWORK.operator} ${feed} feed unreachable: ${redact(err.message, config.api_key)}`,
    );
  }
  if (!response.ok) {
    const body = await readBodyText(response, MAX_ERROR_BODY_BYTES).catch(() => '');
    throw realtimeErrorFor(response.status, body, feed);
  }
  return response;
}

/**
 * GET one GTFS-Realtime feed, as bytes.
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<Uint8Array>}
 */
export async function readFeed(config, url, feed) {
  // ETS answers 406 to a strict application/x-protobuf: its feeds are served
  // as application/protocol-buffer. A network may name its own type first
  // (Adelaide: its gateway answers the protobuf base64-encoded, as JSON, to
  // any other first type).
  const response = await get(
    config,
    url,
    feed,
    NETWORK.realtime.accept ?? 'application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.8',
  );
  // A JSON answer is never a protobuf feed (the Adelaide gateway's base64
  // form): say so rather than "unsupported wire type".
  if (/json/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel().catch(() => {});
    throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed answered JSON, not protobuf`, {
      userMessage: {
        en: `${NETWORK.operator} answered in an unexpected format (JSON instead of GTFS-Realtime): the next refresh will try again.`,
        fr: `${NETWORK.operator} a répondu dans un format inattendu (JSON au lieu de GTFS-Realtime) : le prochain rafraîchissement réessaiera.`,
      },
    });
  }
  return readBody(response);
}

/**
 * GET one text feed of the operator (the NextBus XML).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<string>}
 */
export async function readText(config, url, feed) {
  const response = await get(config, url, feed, 'text/xml');
  return readBodyText(response);
}

/**
 * GET one JSON feed of the operator (the TTC live alerts).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<any>}
 */
export async function readJson(config, url, feed) {
  const response = await get(config, url, feed, 'application/json');
  try {
    return await readBodyJson(response);
  } catch {
    throw new RealtimeApiError(
      `${NETWORK.operator} ${feed} feed answered something else than JSON`,
    );
  }
}

/**
 * A text with the key masked: what may reach the logs.
 * @param {string} text
 * @param {string} key
 */
export function redact(text, key) {
  const value = String(text ?? '');
  return key ? value.split(key).join('***') : value;
}

// --- Departures --------------------------------------------------------------

/**
 * The last good read of each group's feed (src/network.js: A, M, T), shared
 * by every stop for one refresh interval: its bytes, and their decoding per
 * set of watched stop_ids. A device added within the interval decodes the
 * same bytes again for the new set rather than read the feed again (three
 * devices created in a second cost one read per group).
 * @type {Map<string, { at: number, mono: number, apiKey: string, buffer: Uint8Array,
 *   decoded: Map<string, object> }>}
 */
const feedCaches = new Map();
/** @type {Map<string, { apiKey: string, promise: Promise<object> }>} */
const feedsInFlight = new Map();
let staleFeedReported = false;
let missingRouteReported = false;

/**
 * Every stop the integration polls: the typed ones, but also the suggested
 * ones and the devices created from a suggestion, which the configuration
 * does not list. The decoder keeps the stop time updates of these stops only,
 * so the device registry hands them over (src/devices/index.js).
 * @type {{ id: string }[]}
 */
let polledStops = [];

/** @param {{ id: string }[]} stops every stop the devices poll */
export function setPolledStops(stops) {
  polledStops = stops;
}

/** Forget the cached feeds (configuration change, tests). */
export function clearRealtimeCache() {
  stopFeeds.clear();
  feedCaches.clear();
  feedsInFlight.clear();
  staleFeedReported = false;
  missingRouteReported = false;
  polledStops = [];
}

/** The stop_ids (behind their group) of the watched stop codes: what the decoder keeps. */
function watchedStopIds(stops) {
  const ids = new Set();
  for (const stop of stops) {
    for (const id of stopByCode(stop.id)?.ids ?? []) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * How long the last good read of the feed stands in for a feed served cut
 * short or empty. The Calgary open data portal publishes such a file for 30 s
 * to a minute or more, now and then (2026-10), while it rewrites it; the times
 * of the feed are absolute, so a reading of a few minutes still gives the
 * right waits.
 */
export const STALE_FEED_MAX_MS = 5 * 60_000;

/**
 * A stop time update of a group's feed, its ids behind the group.
 * @param {string} group
 * @param {object} stopTime
 */
function inGroup(group, stopTime) {
  return {
    ...stopTime,
    stopId: prefixed(group, stopTime.stopId),
    routeId: prefixed(group, stopTime.routeId),
    tripId: prefixed(group, stopTime.tripId),
  };
}

/**
 * The feed of a cache entry decoded for a set of watched stop_ids of its
 * group (memoized per set). Throws GtfsRealtimeDecodeError on a corrupt feed.
 * @param {string} group
 * @param {{ at: number, mono: number, buffer: Uint8Array, decoded: Map<string, object> }} entry
 * @param {string[]} stopIds the ids of the group, behind it ("A_7471")
 */
function decodedFor(group, entry, stopIds) {
  const key = stopIds.join(',');
  let feed = entry.decoded.get(key);
  if (!feed) {
    const decoded = decodeTripUpdates(entry.buffer, stopIds.map(unprefixed));
    logger.debug(
      `TripUpdates ${group}: ${entry.buffer.length} bytes, ${decoded.stopTimes.length} stop time(s) ` +
        `for ${stopIds.length} watched stop id(s)`,
    );
    feed = {
      at: entry.at,
      mono: entry.mono,
      key,
      timestamp: decoded.timestamp,
      stopTimes: decoded.stopTimes.map((stopTime) => inGroup(group, stopTime)),
    };
    entry.decoded.set(key, feed);
  }
  return feed;
}

/**
 * Read a group's feed, and decode it for the stops of the first asker (a
 * corrupt feed fails here, before it is cached).
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string, tripUpdatesUrl: string }} group
 * @param {string[]} stopIds
 * @param {{ now: number, mono: number }} clock
 */
async function readTripUpdates(config, group, stopIds, { now, mono }) {
  const buffer = await readFeed(config, group.tripUpdatesUrl, `TripUpdates ${group.id}`);
  // An empty body decodes as a feed without any trip: every board would go
  // blank.
  if (buffer.length === 0) throw new GtfsRealtimeDecodeError('empty feed');
  const entry = { at: now, mono, apiKey: config.api_key, buffer, decoded: new Map() };
  decodedFor(group.id, entry, stopIds);
  return entry;
}

/**
 * How long a read of the TripUpdates stands for the next asker: a little
 * under the shortest gap the poll schedule lets two reads of a device through
 * (`readFloorMs`, 55 s for 60 s), so a tick the schedule lets through always
 * finds the cache expired and reads the feed — never a 60 s refresh served
 * the same feed twice, two minutes old. The second of margin covers the time
 * between the schedule's clock reading and this one.
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 */
export function feedMaxAgeMs(config) {
  return readFloorMs(Math.max(config.departures_poll_frequency * 1000, FEED_REBUILD_MS)) - 1_000;
}

/**
 * One group's decoded feed, read at most once per refresh interval whatever
 * the number of stops asking, and once for concurrent askers.
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string, tripUpdatesUrl: string }} group
 * @param {string[]} stopIds the watched ids of the group
 * @param {{ now: number, mono: number, fresh: boolean }} options
 */
async function getGroupFeed(config, group, stopIds, { now, mono, fresh }) {
  const apiKey = config.api_key;
  const cached = feedCaches.get(group.id);
  // The age of the cache is read on the monotonic clock (`mono`): a wall
  // clock set back must not keep an old feed "fresh" until it catches up.
  if (!fresh && cached?.apiKey === apiKey && mono - cached.mono < feedMaxAgeMs(config)) {
    return decodedFor(group.id, cached, stopIds);
  }
  const lastGood = cached?.apiKey === apiKey ? cached : null;
  // The feed being read for another asker (the same stops or not) is waited
  // for: its bytes serve this one too.
  const flight = feedsInFlight.get(group.id);
  let promise = !fresh && flight?.apiKey === apiKey ? flight.promise : null;
  if (!promise) {
    promise = readTripUpdates(config, group, stopIds, { now, mono }).then((entry) => {
      feedCaches.set(group.id, entry);
      return entry;
    });
    const settled = promise.finally(() => {
      if (feedsInFlight.get(group.id)?.promise === promise) feedsInFlight.delete(group.id);
    });
    settled.catch(() => {});
    feedsInFlight.set(group.id, { apiKey, promise });
  }
  try {
    return decodedFor(group.id, await promise, stopIds);
  } catch (err) {
    if (
      err instanceof GtfsRealtimeDecodeError &&
      lastGood &&
      mono - lastGood.mono < STALE_FEED_MAX_MS
    ) {
      // The cache keeps its age: the next poll reads the feed again.
      logger.debug(`TripUpdates ${group.id}: ${err.message}, the last good read stands in`);
      return decodedFor(group.id, lastGood, stopIds);
    }
    throw withUnreadableMessage(err);
  }
}

/**
 * The decoded feeds of the groups the stops need (a tram stop: the tram feed
 * only), merged: every stop time update of the watched stops, and the OLDEST
 * header of them as `timestamp` (a stopped feed is never hidden by a live
 * one). Any group that fails fails the whole read: a stop served by buses and
 * trams never shows the buses alone as if no tram came.
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ now?: number, mono?: number, fresh?: boolean, stops?: { id: string }[] }} [options]
 *   `fresh` skips the cache (the connection test must reach the API, not the
 *   last poll); `stops` the stops to decode (every polled one)
 */
export async function getTripUpdates(
  config,
  {
    now = Date.now(),
    mono = performance.now(),
    fresh = false,
    stops = [...config.watched.stops, ...polledStops],
  } = {},
) {
  const byGroup = new Map();
  for (const id of watchedStopIds(stops)) {
    const group = groupOf(id);
    if (!group) continue;
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(id);
  }
  // Nothing watched yet (the connection test): the first group's feed tells
  // whether the server answers.
  if (byGroup.size === 0) byGroup.set(GROUPS[0], []);
  const feeds = await Promise.all(
    [...byGroup].map(([group, ids]) => getGroupFeed(config, group, ids, { now, mono, fresh })),
  );
  const headers = feeds.map((feed) => feed.timestamp);
  return {
    at: Math.min(...feeds.map((feed) => feed.at)),
    mono: Math.min(...feeds.map((feed) => feed.mono)),
    // A group without a header says nothing of its age: the read has none.
    timestamp: headers.every((header) => Number.isInteger(header) && header > 0)
      ? Math.min(...headers)
      : undefined,
    stopTimes: feeds.flatMap((feed) => feed.stopTimes),
  };
}

/**
 * The upcoming departures of one watched stop, soonest first, route filter
 * applied.
 *
 * A departure is a stop time update of the feed for one of the stop's
 * stop_ids, from a trip that is not cancelled, which the vehicle does not
 * skip, and which carries a time. The route comes from the trip's route_id
 * (the stop table names it); a feed that omits it is completed from the trips
 * Transitous saw at the stop, which also give the direction when the feed
 * does not.
 *
 * @param {{ stopTimes: object[] }} feed
 * @param {{ id: string, routes: string[] }} stop
 * @param {number} nowSeconds POSIX time
 * @returns {{ departures: { route: string, headsign: string, tripId: string | undefined,
 *   passage: string | undefined,
 *   directionId: number | undefined, time: number, minutes: number,
 *   delaySeconds: number | undefined, realtime: boolean }[], unknownRoutes: number }}
 */
export function boardFromFeed(feed, stop, nowSeconds) {
  let unknownRoutes = 0;
  const ids = new Set(stopByCode(stop.id)?.ids ?? []);
  const known = knownStop(stop.id);
  const trips = known?.trips;
  // A trip Transitous has not listed (later than the departures it gave)
  // still has its direction when its route goes one way only at the stop.
  const onlyHeadsign = (route) => {
    const headsigns = known?.routes?.find((entry) => entry.route === route)?.headsigns ?? [];
    return headsigns.length === 1 ? headsigns[0] : '';
  };
  const departures = [];
  for (const stopTime of feed.stopTimes) {
    if (!ids.has(stopTime.stopId)) continue;
    if (stopTime.tripScheduleRelationship === TRIP_SCHEDULE_RELATIONSHIP.CANCELED) continue;
    if (stopTime.scheduleRelationship === STOP_SCHEDULE_RELATIONSHIP.SKIPPED) continue;
    const event = stopTime.departure?.time ? stopTime.departure : stopTime.arrival;
    if (!event?.time) continue;
    if (event.time < nowSeconds - DEPARTED_GRACE_SECONDS) continue;
    const seen = trips?.get(stopTime.tripId);
    // The tram feed names no route_id: the route table of the day knows the
    // route of the trip_id, or of its block for a first trip (a trip of an
    // unknown block asks for the next version of the archive).
    const routeId = stopTime.routeId ?? routeOfTrip(stopTime.tripId) ?? undefined;
    if (routeId === undefined) noteTripId(stopTime.tripId);
    noteRouteId(routeId);
    const route = routeLabel(routeId) ?? seen?.route ?? '';
    if (!route && !missingRouteReported) {
      missingRouteReported = true;
      logger.warn('The real-time feed names no route for some trips: they show without a route.');
    }
    // A filtered stop cannot tell a departure of unknown route from one of
    // another route: counted, so that a board of such departures only is
    // "unknown", never "no departure".
    if (stop.routes.length > 0 && !route) {
      unknownRoutes += 1;
      continue;
    }
    if (stop.routes.length > 0 && !stop.routes.includes(normalizeRoute(route))) continue;
    // A trip on a detour may come twice (ETS): as itself, and as the trip
    // modified, without a route. One departure, the one naming its route.
    const twin = departures.find(
      (departure) => stopTime.tripId && departure.tripId === stopTime.tripId,
    );
    if (twin) {
      if (!twin.route && route) twin.route = route;
      // A loop, not a second quay nor a trip listed twice.
      if (Math.abs(event.time - twin.time) >= LOOP_SECONDS) twin.comesBack = true;
      continue;
    }
    departures.push({
      route,
      // A feed naming the direction (NextBus) is the freshest word on it.
      headsign: stopTime.headsign
        ? tidyHeadsign(stopTime.headsign, route)
        : seen?.headsign || onlyHeadsign(route),
      tripId: stopTime.tripId,
      // A loop calls twice at the stop in one trip: the rank of the stop tells which.
      // Without it, the time does.
      run: stopTime.tripId,
      passage:
        stopTime.stopSequence === undefined
          ? undefined
          : `${stopTime.tripId}|${stopTime.stopSequence}`,
      severalStops: ids.size > 1,
      // A stop feed (NextBus) only lists the next predictions: a later call may be missing.
      comesBack: NETWORK.realtime?.stopFeed ? undefined : false,
      directionId: stopTime.directionId,
      time: event.time,
      minutes: Math.max(0, Math.floor((event.time - nowSeconds) / 60)),
      delaySeconds: event.delay,
      realtime: true,
    });
  }
  return { departures: departures.sort((a, b) => a.time - b.time), unknownRoutes };
}

/**
 * The departures of `boardFromFeed` alone (the tests, the sisters' callers).
 * @param {{ stopTimes: object[] }} feed
 * @param {{ id: string, routes: string[] }} stop
 * @param {number} nowSeconds
 */
export function departuresFromFeed(feed, stop, nowSeconds) {
  return boardFromFeed(feed, stop, nowSeconds).departures;
}

/**
 * The message of a filtered stop whose departures all name no known line: a
 * trip no timetable lists, or a timetable not read yet. Neutral: it may be a
 * bus or a tram, and nothing says it comes soon (review r1, I1 and I2).
 */
export const UNKNOWN_ROUTES_MESSAGE = {
  en: `${NETWORK.operator} does not say the line of the next departures at this stop (trip not in the timetable): departures of the filtered stop unknown.`,
  fr: `${NETWORK.operator} ne donne pas la ligne des prochains passages à cet arrêt (course absente des horaires) : passages de l’arrêt filtré inconnus.`,
};

/**
 * The predictions of one stop, for an operator read stop by stop
 * (`NETWORK.realtime.stopFeed`, the TTC's NextBus): at most once per refresh
 * interval and stop, and once for concurrent askers (the poll and a widget).
 * @type {Map<string, { at: number, feed?: object, promise?: Promise<object> }>}
 */
const stopFeeds = new Map();

/**
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string }} stop
 * @param {{ now?: number }} [options]
 * @returns {Promise<{ stopTimes: object[] }>}
 */
export async function getStopFeed(config, stop, { now = Date.now() } = {}) {
  const { stopFeed } = NETWORK.realtime;
  const maxAgeMs = config.departures_poll_frequency * 1000 * 0.9;
  const cached = stopFeeds.get(stop.id);
  if (cached?.feed && now - cached.at < maxAgeMs) return cached.feed;
  if (cached?.promise) return cached.promise;
  const promise = readText(config, stopFeed.url(stop.id), 'Predictions')
    .then((text) => {
      const feed = stopFeed.parse(text, stop.id);
      stopFeeds.set(stop.id, { at: now, feed });
      return feed;
    })
    .catch((err) => {
      stopFeeds.delete(stop.id);
      throw err;
    });
  stopFeeds.set(stop.id, { at: now, promise });
  return promise;
}

/**
 * The upcoming departures of one watched stop (see `departuresFromFeed`).
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string, routes: string[] }} stop
 * @param {{ now?: number, mono?: number, stops?: { id: string }[] }} [options]
 *   `now` dates the countdowns (wall clock), `mono` ages the cache
 */
export async function fetchDepartures(
  config,
  stop,
  { now = Date.now(), mono = performance.now(), stops } = {},
) {
  const feed = NETWORK.realtime.stopFeed
    ? await getStopFeed(config, stop, { now })
    : await getTripUpdates(config, {
        now,
        mono,
        stops: stops ?? [...config.watched.stops, ...polledStops, stop],
      });
  const nowSeconds = Math.floor(now / 1000);
  // A feed without a header cannot say how old its predictions are: never
  // shown as real time (an empty one would read "no departure").
  if (!NETWORK.realtime.stopFeed && !feed.timestamp) {
    throw new RealtimeApiError(`${NETWORK.operator} TripUpdates feed without a header time`, {
      userMessage: {
        en: `The ${NETWORK.operator} real-time feed carries no date: no departure is shown.`,
        fr: `Le flux temps réel ${NETWORK.operator} ne porte pas de date : aucun passage n’est affiché.`,
      },
    });
  }
  if (feed.timestamp && nowSeconds - feed.timestamp > DEAD_FEED_SECONDS) {
    const minutes = Math.round((nowSeconds - feed.timestamp) / 60);
    throw new RealtimeApiError(`${NETWORK.operator} TripUpdates feed is ${minutes} minutes old`, {
      userMessage: {
        en: `The ${NETWORK.operator} real-time feed has not been updated for ${minutes} min: no departure is shown.`,
        fr: `Le flux temps réel ${NETWORK.operator} n’est plus mis à jour depuis ${minutes} min : aucun passage n’est affiché.`,
      },
    });
  }
  if (feed.timestamp && nowSeconds - feed.timestamp > STALE_FEED_SECONDS && !staleFeedReported) {
    staleFeedReported = true;
    logger.warn(
      `The ${NETWORK.operator} feed is ${Math.round((nowSeconds - feed.timestamp) / 60)} minutes ` +
        'old: the predictions may be out of date.',
    );
  }
  const { departures, unknownRoutes } = boardFromFeed(feed, stop, nowSeconds);
  if (stop.routes.length > 0 && departures.length === 0 && unknownRoutes > 0) {
    throw new RealtimeApiError(
      `Stop ${stopPlatformId(stop)}: ${unknownRoutes} departure(s) of unknown route`,
      { userMessage: UNKNOWN_ROUTES_MESSAGE },
    );
  }
  logger.debug(`Stop ${stopPlatformId(stop)}: ${departures.length} departure(s)`);
  return departures;
}
