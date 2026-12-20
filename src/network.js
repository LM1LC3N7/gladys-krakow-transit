// -----------------------------------------------------------------------------
// The transit network this integration serves: the public transport of
// Kraków (Poland) — the city buses, the Mobilis bus lines and the trams — as
// published in open data by the city's public transport authority under
// CC BY 4.0 (gtfs.ztp.krakow.pl).
//
// Everything that names the network, its feeds or its lines lives here, so
// the rest of the code reads "the network", "the feeds", "the lines" — and the
// sister integrations (MiWay, Hamilton, London, Adelaide…) differ from this one
// by this file, their gtfs/ folder and their texts, not by their logic.
//
// Kraków publishes its data in three GROUPS, each a GTFS archive of its own
// with its own TripUpdates and ServiceAlerts: A (the city buses), M (the bus
// lines run by Mobilis) and T (the trams). Each group numbers its stop_ids,
// route_ids and trip_ids on its own (stop_id "12" of group A is not stop_id
// "12" of group M), so every id the integration keeps carries its group in
// front: "A_7471", "T_stop_203_12519", "T_route_2". It is also the form of
// the Transitous ids, behind `pl-ZTP-Kraków-`.
//
// The brand of the authority is never a name the integration shows (store
// name, device prefix, messages): it is only written in the attribution of
// the data, which the CC BY 4.0 licence asks for, and in the trademark notice
// of the docs.
// -----------------------------------------------------------------------------

/** The open GTFS and GTFS-Realtime server: no key, no account. */
const FEEDS = 'https://gtfs.ztp.krakow.pl';

/** The time zone of the network (the docs, the tests around midnight). */
export const TIME_ZONE = 'Europe/Warsaw';

/**
 * The three groups of the open data, in the order a stop lists its ids. `id`
 * is the prefix of every id of the group (forever: the stop table, the route
 * table and /data are keyed on it).
 */
export const GROUPS = [
  {
    id: 'A',
    archiveUrl: `${FEEDS}/GTFS_KRK_A.zip`,
    tripUpdatesUrl: `${FEEDS}/TripUpdates_A.pb`,
    alertsUrl: `${FEEDS}/ServiceAlerts_A.pb`,
  },
  {
    id: 'M',
    archiveUrl: `${FEEDS}/GTFS_KRK_M.zip`,
    tripUpdatesUrl: `${FEEDS}/TripUpdates_M.pb`,
    alertsUrl: `${FEEDS}/ServiceAlerts_M.pb`,
  },
  {
    id: 'T',
    archiveUrl: `${FEEDS}/GTFS_KRK_T.zip`,
    tripUpdatesUrl: `${FEEDS}/TripUpdates_T.pb`,
    alertsUrl: `${FEEDS}/ServiceAlerts_T.pb`,
  },
];

/**
 * The group of a prefixed id ("T_stop_203_12519" → T), or null.
 * @param {unknown} id
 */
export function groupOf(id) {
  const value = String(id ?? '');
  const at = value.indexOf('_');
  if (at < 1) return null;
  return GROUPS.find((group) => group.id === value.slice(0, at)) ?? null;
}

/**
 * An id of a group's feed with its group in front: `prefixed('A', '7471')` →
 * "A_7471"; undefined stays undefined.
 * @param {string} group
 * @param {string | undefined} id
 */
export function prefixed(group, id) {
  return id === undefined || id === null || id === '' ? undefined : `${group}_${id}`;
}

/**
 * The id of a group's feed behind its prefix: `unprefixed('A_7471')` → "7471".
 * @param {string} id
 */
export function unprefixed(id) {
  const value = String(id ?? '');
  return value.slice(value.indexOf('_') + 1);
}

/**
 * The name of a stop: the name of its group of poles, then the number of the
 * pole riders see on the sign ("Rondo Mogilskie" + "01" → "Rondo Mogilskie
 * 01"): the poles of one name are its directions.
 * @param {Record<string, string>} row a row of stops.txt
 */
export function stopNameOf(row) {
  const name = String(row?.stop_name ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const pole = String(row?.stop_desc ?? '').trim();
  return /^\d{1,3}$/.test(pole) ? `${name} ${pole}` : name;
}

/** The longest alert text read before tidying: the message is cut at 500 anyway. */
const MAX_ALERT_TEXT = 20_000;

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  bdquo: '„',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
};

/**
 * The character of an HTML entity, named or numeric (`&#8217;`, `&#x2019;`);
 * an unknown one is kept as written.
 * @param {string} entity
 * @param {string} name
 */
function readEntity(entity, name) {
  const numeric = /^#(x[0-9a-f]+|\d+)$/i.exec(name);
  if (numeric) {
    const code =
      numeric[1][0].toLowerCase() === 'x' ? parseInt(numeric[1].slice(1), 16) : Number(numeric[1]);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  }
  return ENTITIES[name.toLowerCase()] ?? entity;
}

/**
 * An alert text read as one line of plain text (no alert was published on
 * 2026-12-20: the texts of Kraków are not known yet, they may be HTML): tags
 * dropped, entities read, blank runs folded. Same rule as
 * gladys-adelaide-metro's `htmlToText` (review r1, M3).
 * @param {unknown} text
 */
export function flattenAlertText(text) {
  return String(text ?? '')
    .slice(0, MAX_ALERT_TEXT)
    .replace(/<\/?(p|li|ul|ol|div|br|h\d)\b[^<>]*>/gi, ' ')
    .replace(/<[^<>]*>/g, '')
    .replace(/&(#?\w+);/g, readEntity)
    .replace(/\s+/g, ' ')
    .trim();
}

export const NETWORK = {
  /**
   * How the messages name the source of the data: the open feed, not the
   * brand of the authority ("Kraków GTFS did not answer well lately…").
   */
  operator: 'Kraków GTFS',
  /** The device names start with it: "Kraków – Rondo Mogilskie 01". */
  stopPrefix: 'Kraków – ',
  /** The language of the texts when the user did not choose one. */
  defaultLanguage: 'en',
  /** Kraków stop codes are "<group of poles>-<pole>" ("802-01"): no padding. */
  stopCodeDigits: null,

  /**
   * The static GTFS of the three groups, the stop table (gtfs/stops.json,
   * gtfs/routes.json) is generated from by `npm run update-stops`, published
   * under CC BY 4.0 on gtfs.ztp.krakow.pl.
   */
  gtfs: {
    archives: GROUPS.map((group) => ({ group: group.id, url: group.archiveUrl })),
    // The licence the redistributed stop table stays under; written into gtfs/*.json.
    termsUrl: 'https://creativecommons.org/licenses/by/4.0/',
    stopName: stopNameOf,
    keepStop: () => true,
    // Every route of the three groups is in their TripUpdates.
    scheduleOnlyRoutes: [],
    // The short names are what riders read ("52", "139", "902").
    routeLabel: () => null,
    // The groups whose route_id is the short name (2026-12-20: 161 routes of
    // A and 33 of M, none apart): a line the shipped table does not know
    // shows its route_id. Not the trams ("route_2" is the 7).
    routeIdIsLabel: ['A', 'M'],
  },

  /**
   * Transitous ids are the GTFS ids of a group behind this prefix and the
   * group: `pl-ZTP-Kraków-A_7471`, `pl-ZTP-Kraków-T_stop_203_12519` — the
   * prefixed ids of the stop table behind `pl-ZTP-Kraków-`.
   */
  transitousPrefix: 'pl-ZTP-Kraków-',

  /**
   * The Kraków real time, open: no key, no account. Three groups, each with
   * its TripUpdates (rebuilt every few seconds: Last-Modified 04:33:44 to
   * 04:33:50 UTC on 2026-12-20 for three files read within ten seconds) and
   * its ServiceAlerts (rebuilt every minute, per the server's own listing).
   * The tram TripUpdates name no route_id (trip_id only): the route comes
   * from the route table of the day (`routeTable`).
   */
  realtime: {
    keyless: true,
    keyLabel: null,
    portal: 'https://gtfs.ztp.krakow.pl/',
    groups: GROUPS,
    // The first group's feeds: the connection test and the shared helpers.
    tripUpdatesUrl: GROUPS[0].tripUpdatesUrl,
    alertsUrl: GROUPS[0].alertsUrl,
    /** Never read a TripUpdates feed faster than every 30 s. */
    rebuildMs: 30_000,
    /** The service alerts are rebuilt every minute: never read faster. */
    alertsRebuildMs: 60_000,
    /** An alerts header older than this says nothing about now (rebuilt every minute). */
    alertsStaleSeconds: 15 * 60,
    /**
     * The route table read at run time (src/api/routeTable.js): the tram
     * archive. It comes out in a new version about once a day, its trip_ids
     * ("block_135_trip_2_service_3") may be numbered anew, and the tram
     * TripUpdates carry the trip_id only: a table shipped with the image
     * could name no tram a day after a release. The first trip of each block
     * is not in it: its line is the one of its block. Its ids carry the group
     * in front, like the rest.
     */
    routeTable: { group: 'T', url: `${FEEDS}/GTFS_KRK_T.zip` },
    /**
     * The request of one feed: nothing to add.
     * @param {string} url
     */
    authorize: (url) => ({ url, headers: {} }),
    /**
     * Alert texts read as one line each.
     * @param {{ timestamp: number, alerts: object[] }} feed
     */
    tidyAlerts: (feed) => ({
      ...feed,
      alerts: feed.alerts.map((alert) => ({
        ...alert,
        headerText: (alert.headerText ?? []).map((entry) => ({
          ...entry,
          text: flattenAlertText(entry?.text),
        })),
        descriptionText: (alert.descriptionText ?? []).map((entry) => ({
          ...entry,
          text: flattenAlertText(entry?.text),
        })),
      })),
    }),
  },

  /**
   * The "lines" of the lines device: the tram network and the bus network,
   * each made of the alerts of its groups. Kraków changes its tram lines with
   * the works of the year (23 tram routes in the archive of 2026-12-19, lines
   * 4, 8, 19, 20, 24, 50 and 52 absent): one feature per line would leave
   * dead features behind. The `id` keys are forever: Gladys keys the
   * features, the history and the scenes on them.
   */
  lines: [
    { id: 'tram', groups: ['T'], name: { en: 'Trams', fr: 'Tramways' } },
    { id: 'bus', groups: ['A', 'M'], name: { en: 'Buses', fr: 'Bus' } },
  ],
  /** "Network" in the device and widget names. */
  linesName: { en: 'Network', fr: 'Réseau' },

  /**
   * The attribution the CC BY 4.0 licence and the server ask for ("Źródło:
   * ZTP w Krakowie - www.ztp.krakow.pl"), said in the status line once the
   * devices publish (the docs carry the full notice).
   */
  attribution: {
    en: 'Źródło: ZTP w Krakowie - www.ztp.krakow.pl (CC BY 4.0).',
    fr: 'Źródło: ZTP w Krakowie - www.ztp.krakow.pl (CC BY 4.0).',
  },

  /** No docked bike share in the feeds. */
  bike: null,

  /** The search example of the "Find a stop" answers: a network landmark. */
  examples: { search: 'Rondo Mogilskie' },
};
