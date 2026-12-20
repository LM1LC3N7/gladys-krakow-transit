# Kraków Transit for Gladys

External integration for [Gladys Assistant](https://gladysassistant.com) that
brings the public transport of Kraków (Poland) into your smart home, from the
open GTFS and GTFS-Realtime data of the city:

- **next bus and tram departures in real time** for every stop pole;
- **status of the tram network and of the bus network**, from the open
  service alerts.

**Nothing to configure, no key, no account:** the integration reads the
location of the house from Gladys and offers the closest stops in the
Discover tab, named the way people know them ("Kraków – Dworzec Główny
Zachód 01 (3 → Nowy Bieżanów P+R)").

**Unofficial**: not affiliated with, nor endorsed by, Zarząd Transportu
Publicznego w Krakowie (ZTP), MPK S.A. w Krakowie or Mobilis. ZTP, MPK,
Mobilis and their logos are or may be names and trademarks of their owners;
no logo is used, and these names name nothing the integration shows (store
entry, devices, widgets, messages): they only name the source of the data.

**Data**: Źródło: ZTP w Krakowie - www.ztp.krakow.pl, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
([gtfs.ztp.krakow.pl](https://gtfs.ztp.krakow.pl/)).

User documentation: [français](docs/fr.md) · [English](docs/en.md).

## What you get in Gladys

| Kind                  | Content                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------- |
| Devices               | one per stop pole (minutes to wait, line, summary), one for the network (trams and buses) |
| Dashboard widgets     | departures board, network status                                                          |
| Scene triggers        | departure approaching (1–15 min), trams or buses disrupted / restored / notice            |
| Scene actions         | read the next departures of a stop, read the status of the trams or the buses             |
| Configuration buttons | find a stop by name                                                                       |

Requires Gladys **5.3.0** or later.

## How it works

- **Three groups of open data**: Kraków publishes its buses (group A), the
  bus lines run by Mobilis (group M) and its trams (group T) apart, each with
  its own GTFS archive, TripUpdates and ServiceAlerts, and its own numbering
  of stop_ids, route_ids and trip_ids. Every id the integration keeps carries
  its group in front ("A_7471", "T_stop_203_12519").
- **The stop table** (`gtfs/stops.json`, `gtfs/routes.json`) is generated
  from the three static archives (`gtfs.ztp.krakow.pl/GTFS_KRK_A.zip`, `_M`,
  `_T`) by `npm run update-stops` and ships with the image. It answers the
  stop search and the "near my home" suggestions without any request. A stop
  pole is known by its code, "<group of poles>-<pole>" ("802-01"), which is
  not the `stop_id` of the feeds: the table maps one to the other, for each
  group serving the pole.
- **Departures**: the GTFS-Realtime TripUpdates of the groups the watched
  stops need (`gtfs.ztp.krakow.pl/TripUpdates_A.pb`, `_M`, `_T`, open, no
  key), read once a minute by default for every watched stop at once (never
  under 30 s). A pole served by buses and trams fails as a whole when one of
  its feeds fails: never a board without the trams.
- **Tram lines**: the tram TripUpdates name no route, only the trip, and the
  tram archive is versioned about once a day. The tram archive (5 MB) is
  read at run time for its routes and trips (`src/api/routeTable.js`): every
  6 hours at most, conditionally (a 304 costs nothing), an hour early when a
  trip neither the archive nor its block names is seen, kept in `/data/route-table.json`. The
  first trip of every block is missing from the archive: it takes the line
  of its block when the block runs one line. A bus route_id missing from the
  shipped `gtfs/routes.json` is shown as is (it is the short name in A and
  M).
- **Network status**: the three GTFS-Realtime ServiceAlerts feeds, every 5
  minutes by default (rebuilt every minute), each judged on its own: a feed
  failing, older than 15 minutes or dated in the future makes the lines it
  speaks for unknown (T: trams; A, M: buses), never "Normal".
- **Directions and stop descriptions**: [Transitous](https://transitous.org/sources/).
- **Politeness**: a User-Agent naming the integration, one read of each feed
  per interval whatever the number of stops, bodies bounded (8 MB, the tram
  archive 24 MB), and a pause per source after a 429, a 5xx, a 404/410 of a
  feed or no answer (1
  minute doubling up to 6 hours, `Retry-After` kept), saved in
  `/data/pauses.json`.

## Development

```bash
npm install
npm test               # node --test, no network access
npm run lint           # ESLint
npm run format:check   # Prettier, as the CI runs it
npm run update-stops   # regenerate gtfs/ from the three static archives
node scripts/mutants.mjs   # the mutants of scripts/mutants.json, each must fail a test
npx github:GladysAssistant/integration-store .   # store admission checks
```

The project follows the official
[integration template](https://github.com/GladysAssistant/integration-template-js):
Node 22+, ES modules, the Gladys SDK as the only runtime dependency, a Docker
image published to GHCR by the Release workflow. It shares its code with
[gladys-hamilton-transit](https://github.com/LM1LC3N7/gladys-hamilton-transit)
(the route table of the day),
[gladys-adelaide-metro](https://github.com/LM1LC3N7/gladys-adelaide-metro),
[gladys-mississauga-transit](https://github.com/LM1LC3N7/gladys-mississauga-transit)
and the other networks of the family: the network lives in `src/network.js`.
See [CLAUDE.md](CLAUDE.md) for the architecture and the conventions.

### Publishing a version

1. In GitHub: **Actions → Release → Run workflow**. It bumps the version
   everywhere, rolls the changelog, tags, builds the multi-arch image
   (`linux/amd64`, `linux/arm64`) and creates the GitHub Release.
2. The first time only: make the GHCR package **public**
   (`github.com/LM1LC3N7/gladys-krakow-transit/pkgs/container/gladys-krakow-transit`
   → Package settings → Change visibility). The store refuses an image it
   cannot pull.
3. Add the topic `gladys-assistant-integration` to the repository: the store
   indexer picks the integration up within the hour.

## Data and licences

- Stop list, real time and alerts: Źródło: ZTP w Krakowie - www.ztp.krakow.pl,
  published on [gtfs.ztp.krakow.pl](https://gtfs.ztp.krakow.pl/) under the
  Creative Commons Attribution 4.0 licence
  (https://creativecommons.org/licenses/by/4.0/). Changes made: the stop list
  keeps the codes, names, positions and ids of the stop poles of the three
  groups, and the short names of the routes; at run time the tram routes and
  trips are read from the tram archive, and the alert texts are read as one
  line. Provided "as is", without warranty; no endorsement implied.
- ZTP, MPK and Mobilis are or may be names and trademarks of their owners;
  this integration is unofficial, not affiliated with nor endorsed by them.
- Directions and stop descriptions: [Transitous](https://transitous.org/sources/)
  (free community service; the integration sends a User-Agent naming it and
  caches every description for a day).
- Code: Apache License 2.0. Parts of `src/devices/` are adapted from
  [prohand/gladys-transport-commun-lyonnais](https://github.com/prohand/gladys-transport-commun-lyonnais)
  (Apache-2.0), see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
