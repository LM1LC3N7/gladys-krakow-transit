// -----------------------------------------------------------------------------
// Payloads shared by the suites. The Transitous ones follow
// api.transitous.org (trimmed to the fields the integration reads); the
// alerts are GTFS-Realtime, encoded by the test encoder.
//
// Stops are network landmarks of the stop table (gtfs/stops.json). The stop
// code ("<group of poles>-<pole>") is NOT the GTFS stop_id the feeds use, and
// each group of the open data (A buses, M Mobilis buses, T trams) has its own
// feed and its own ids, kept behind the group ("A_13718"):
//   code 760-09 = A 13718             Dworzec Główny Zachód 09 (130, 304)
//   code 760-07 = A 13714             Dworzec Główny Zachód 07
//   code 461-01 = A 8906              Dworzec Główny Wschód 01
//   code 802-09 = M 3331              Rondo Mogilskie 09 (184)
//   code 760-01 = T stop_335_260819   Dworzec Główny Zachód 01 (tram 3)
//   code 802-01 = A 7471 + T stop_203_12519   Rondo Mogilskie 01 (bus 125, trams)
// The feeds carry the raw ids ("13718"); the bus route_ids are the short names
// riders read ("130"), the tram ones are not ("route_55" is the 3) and the
// tram feed names no route at all (the route table of the day gives it). The
// lines of the lines device are the trams (group T) and the buses (A and M).
// -----------------------------------------------------------------------------

import { NETWORK } from '../../src/network.js';
import { encodeFeed } from './gtfsRealtimeEncoder.js';

// --- Service alerts ------------------------------------------------------------

/** The path of a group's feeds. */
export const tripUpdatesPath = (group) =>
  new URL(NETWORK.realtime.groups.find((entry) => entry.id === group).tripUpdatesUrl).pathname;
export const alertsPath = (group) =>
  new URL(NETWORK.realtime.groups.find((entry) => entry.id === group).alertsUrl).pathname;

/** The groups whose alerts make a line of the lines device. */
export const groupsOf = (lineId) => NETWORK.lines.find((line) => line.id === lineId).groups;

/** An alert about a whole route (a route_id of the group, no stop). */
export function lineAlert(
  lineId,
  text = 'Tramwaje nie kursują na ul. Basztowej. / Trams do not run on Basztowa street.',
  extra = {},
) {
  return {
    effect: 1, // NO_SERVICE
    severity: 3,
    informedEntities: [{ routeId: lineId === 'tram' ? 'route_55' : '130' }],
    headerText: [{ text, language: 'pl' }],
    line: lineId,
    ...extra,
  };
}

/**
 * An alerts feed, encoded. Dated now by default: a feed older than 15 minutes
 * makes every line unknown (src/api/lines.js).
 */
export function alertsFeed(alerts = [], timestamp = Math.floor(Date.now() / 1000)) {
  return encodeFeed({
    timestamp,
    entities: alerts.map(({ line: _line, ...alert }, index) => ({ id: `alert-${index}`, alert })),
  });
}

/**
 * The routes of `stubFetch` for the three alerts feeds: each `lineAlert` in
 * the feed of the first group of its line (the trams: T; the buses: A), the
 * others empty, all dated `timestamp`.
 * @param {object[]} alerts
 * @param {number} [timestamp]
 * @param {Record<string, number>} [headers] a header per group, over `timestamp`
 */
export function alertsRoutes(alerts = [], timestamp = Math.floor(Date.now() / 1000), headers = {}) {
  const routes = {};
  for (const group of NETWORK.realtime.groups) {
    const own = alerts.filter((alert) => groupsOf(alert.line ?? 'bus')[0] === group.id);
    routes[alertsPath(group.id)] = alertsFeed(own, headers[group.id] ?? timestamp);
  }
  return routes;
}

// --- Transitous ---------------------------------------------------------------

/**
 * /v5/stoptimes for one stop: departures `minutes` from `now` (ms). The
 * default route is the 281, leaving from Dworzec Główny Zachód 09.
 */
export function stopTimesPayload(now, entries) {
  const iso = (ms) => new Date(ms).toISOString();
  const prefix = NETWORK.transitousPrefix;
  return {
    stopTimes: entries.map(
      (
        {
          minutes,
          routeId = 'A_130',
          shortName = '130',
          headsign = 'Downtown',
          stopId = 'A_13718',
          delayMinutes = 0,
          cancelled = false,
          realTime = false,
          pickupType = 'NORMAL',
        },
        index,
      ) => ({
        place: {
          name: 'Dworzec Główny Zachód 09',
          stopId: `${prefix}${stopId}`,
          departure: iso(now + (minutes + delayMinutes) * 60_000),
          scheduledDeparture: iso(now + minutes * 60_000),
          pickupType,
        },
        realTime,
        headsign,
        tripId: `20261011_04:31_${prefix}T${index}`,
        routeId: `${prefix}${routeId}`,
        routeShortName: shortName,
        cancelled,
        tripCancelled: false,
      }),
    ),
  };
}
