// -----------------------------------------------------------------------------
// Regenerate gtfs/stops.json and gtfs/routes.json from the operator's static
// GTFS (`npm run update-stops`).
//
// Why a table shipped with the image rather than a lookup at run time: the
// number riders know is the stop CODE written on the sign ("Stop #50040"),
// while every feed — the real-time one, Transitous — speaks GTFS stop_id, an
// internal number. Nothing keyless answers "which stop_id is code 50040", and
// the static GTFS is a 16 to 70 MB archive: too much to download in a 256 MB
// container to read a 2 MB file out of it. The table also makes the stop
// search and the "near my home" suggestions instant and free of any request.
//
// Stop ids and codes are stable across the operator's schedule changes; run
// this script before a release when the operator adds stops (a code missing
// from the table is reported to the user as unknown).
//
// No dependency: the archive is read with a minimal ZIP reader (central
// directory + raw inflate, both in node:zlib's reach) and a CSV parser that
// handles the quoted fields of GTFS.
// -----------------------------------------------------------------------------

import { writeFileSync, mkdirSync } from 'node:fs';
import { parseCsv, zipEntries } from '../src/api/gtfsZip.js';
import { NETWORK } from '../src/network.js';
import { USER_AGENT } from '../src/api/http.js';

// The archive readers, shared with the run time (src/api/gtfsZip.js).
export { parseCsv, zipEntries };

/**
 * The route label riders use: the short name without its leading zeros
 * (TransLink publishes "099" for the 99), else the long name ("Canada Line").
 * @param {Record<string, string>} route
 */
export function routeLabel(route) {
  // A network may name some routes its own way (YRT: "Viva Blue"); Kraków does not.
  const own = NETWORK.gtfs.routeLabel?.(route);
  if (own) return own;
  const short = (route.route_short_name ?? '').replace(/^0+(?=.)/, '');
  return short || route.route_long_name || route.route_id;
}

/**
 * The stop table: one entry per stop code.
 *
 * A code may cover several GTFS stops: the platforms of a station share the
 * station's code at OC Transpo, and a station row (location_type 1) stands
 * for its platforms. `ids` lists every stop_id the real-time feed may use for
 * the code; `query` the ids to ask Transitous (the station when there is
 * one: Transitous answers for a station with the departures of its platforms).
 *
 * A 7th element, 1, marks a code whose every stop_id is in `scheduleOnly`:
 * the real-time feed leaves it out, its departures are the timetable.
 *
 * @param {Record<string, string>[]} rows of stops.txt
 * @param {(row: Record<string, string>) => string} stopName
 * @param {Set<string>} [scheduleOnly] stop_ids the real-time feed leaves out
 * @returns {([string, string, number, number, string[], string[]] |
 *   [string, string, number, number, string[], string[], 1])[]}
 *   [code, name, lat, lon, ids, query, scheduleOnly?]
 */
export function buildStops(rows, stopName, scheduleOnly = new Set()) {
  const byCode = new Map();
  const children = new Map();
  for (const row of rows) {
    // A station stands for its platforms (location_type 0), not for its
    // entrances (2): only a platform has departures.
    if (row.parent_station && ['', '0'].includes(row.location_type ?? '')) {
      const list = children.get(row.parent_station) ?? [];
      list.push(row.stop_id);
      children.set(row.parent_station, list);
    }
    // Entrances, generic nodes and boarding areas have no departures.
    if (!row.stop_code || !['', '0', '1'].includes(row.location_type ?? '')) continue;
    const list = byCode.get(row.stop_code) ?? [];
    list.push(row);
    byCode.set(row.stop_code, list);
  }
  const stops = [];
  for (const [code, group] of byCode) {
    const station = group.find((row) => row.location_type === '1');
    const main = station ?? group[0];
    const ids = new Set(group.map((row) => row.stop_id));
    if (station) {
      for (const child of children.get(station.stop_id) ?? []) ids.add(child);
    }
    const parents = new Set(group.map((row) => row.parent_station || row.stop_id));
    const query = station
      ? [station.stop_id]
      : parents.size === 1 && group.length > 1
        ? [...parents]
        : group.map((row) => row.stop_id);
    const entry = [
      code,
      stopName(main),
      Number(Number(main.stop_lat).toFixed(6)),
      Number(Number(main.stop_lon).toFixed(6)),
      [...ids],
      query,
    ];
    if ([...ids].every((id) => scheduleOnly.has(id))) entry.push(1);
    stops.push(entry);
  }
  return stops.sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true }));
}

/**
 * The route table: route_id → label, plus the short name → label when no
 * route_id takes it. Calgary Transit versions its route_ids ("201-20786",
 * "201-20801" are the Red Line of two service periods) while its real-time
 * feeds name the route by its short name ("201").
 * @param {Record<string, string>[]} rows routes.txt
 * @returns {Record<string, string>}
 */
export function buildRoutes(rows) {
  const routes = new Map(rows.map((route) => [route.route_id, routeLabel(route)]));
  for (const route of rows) {
    const short = route.route_short_name ?? '';
    if (short && !routes.has(short)) routes.set(short, routeLabel(route));
  }
  return Object.fromEntries(
    [...routes].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })),
  );
}

/**
 * The rows of a group with every id behind the group: "7471" of group A is
 * "A_7471" (see src/network.js: the groups number their ids on their own).
 * @param {string} group
 * @param {Record<string, string>[]} rows
 * @param {string[]} columns the id columns
 */
export function prefixRows(group, rows, columns) {
  return rows.map((row) => {
    const copy = { ...row };
    for (const column of columns) {
      if (copy[column]) copy[column] = `${group}_${copy[column]}`;
    }
    return copy;
  });
}

/**
 * The route table of a group, its keys behind the group ("A_102" → "102",
 * "T_route_2" → "7", and the short name "T_7" → "7").
 * @param {string} group
 * @param {Record<string, string>[]} rows routes.txt
 */
export function groupRoutes(group, rows) {
  return Object.fromEntries(
    Object.entries(buildRoutes(rows)).map(([id, label]) => [`${group}_${id}`, label]),
  );
}

/**
 * Download one archive of the network.
 * @param {string} url
 */
async function readArchive(url) {
  console.log(`Downloading ${url}…`);
  const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  const entries = zipEntries(Buffer.from(await response.arrayBuffer()));
  return (name) => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`${url}: ${name} missing from the archive`);
    return parseCsv(entry().toString('utf8'));
  };
}

async function main() {
  const { archives, stopName } = NETWORK.gtfs;
  const generated = new Date().toISOString().slice(0, 10);
  const keepStop = NETWORK.gtfs.keepStop ?? (() => true);
  const stopRows = [];
  const routes = {};
  // One archive at a time: the bus one inflates to 170 MB of stop times,
  // which the table does not need (only stops.txt and routes.txt are read).
  for (const { group, url } of archives) {
    const read = await readArchive(url);
    stopRows.push(
      ...prefixRows(group, read('stops.txt').filter(keepStop), ['stop_id', 'parent_station']),
    );
    Object.assign(routes, groupRoutes(group, read('routes.txt')));
  }
  const stops = buildStops(stopRows, stopName);
  const sortedRoutes = Object.fromEntries(
    Object.entries(routes).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })),
  );
  const source = archives.map((archive) => archive.url).join(' ');

  mkdirSync('gtfs', { recursive: true });
  // One stop per line: the diff of a regeneration then reads stop by stop.
  writeFileSync(
    'gtfs/stops.json',
    `{"generated":"${generated}","source":${JSON.stringify(source)},"terms":${JSON.stringify(NETWORK.gtfs.termsUrl)},"stops":[\n` +
      stops.map((stop) => JSON.stringify(stop)).join(',\n') +
      '\n]}\n',
  );
  writeFileSync(
    'gtfs/routes.json',
    `${JSON.stringify({ generated, source, terms: NETWORK.gtfs.termsUrl, routes: sortedRoutes }, null, 1)}\n`,
  );
  console.log(
    `${stops.length} stop codes, ${Object.keys(sortedRoutes).length} routes written to gtfs/`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
