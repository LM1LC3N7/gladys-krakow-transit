# CLAUDE.md

Guidance for Claude Code (and any other contributor) working in this repository.

## What this project is

An **external Gladys Assistant integration** for the public transport of
Kraków (Poland): the city buses, the Mobilis bus lines and the trams. It runs
as a Docker container next to a Gladys instance, talks to Gladys through the
official SDK (`@gladysassistant/integration-sdk`, v0.16), and publishes
**read-only** devices: one per watched stop pole, one for the status of the
tram network and of the bus network ("Kraków – Network").

Unofficial: not affiliated with nor endorsed by ZTP Kraków, MPK or Mobilis.
Data: the static GTFS of the three groups (shipped as a stop table in
`gtfs/`; the tram archive also read at run time), the GTFS-Realtime
TripUpdates and ServiceAlerts (keyless), all under CC BY 4.0 with the
attribution "Źródło: ZTP w Krakowie - www.ztp.krakow.pl" (docs, notices,
status line), and Transitous (directions, stop descriptions). **No key
anywhere. No logo, and ZTP, MPK, Mobilis name nothing the integration shows**
(store name "Kraków Transit", device prefix "Kraków – ", messages say
"Kraków GTFS"); they are only written in the attribution and the trademark
notice. A test locks it.

**Three groups.** Kraków publishes A (buses), M (Mobilis) and T (trams)
apart, each with its own archive, feeds and id numbering. Every id the code
keeps is `<group>_<id>` (`src/network.js`: `GROUPS`, `groupOf`, `prefixed`,
`unprefixed`); the decoder gets raw ids per group. A stop needing two groups
fails when one of its feeds fails (oldest header decides).

**Inactive shared code.** No docked bike share in the feeds (`NETWORK.bike`
is null): `src/api/bikes.js` and `src/devices/bikeStation.js` stay, unused, to
keep the code identical to the sister repositories, and so do the `stopFeed`
and `lineAlerts` paths of the TTC, the JSON-answer check of Adelaide and the
`scheduleOnly` timetable path. `NETWORK.realtime.keyless` hides every key
setting, button and message.

**Design goal: usable by somebody who is not technical.** Nothing to type to
start: the house location (`location: true`) gives the suggested stops, there
is no key, and the connection status line (`src/status.js`) says what to do
next. Keep it that way: every new setting needs a default that works, and
every failure a message that says what to do.

**Sister integrations.** `gladys-adelaide-metro` (the base of this one),
`gladys-hamilton-transit` (the route table of the day, `src/api/routeTable.js`
and `src/api/gtfsZip.js`), `gladys-mississauga-transit`, `gladys-london-transit`
and the others derived from `gladys-stm` share this code base. Everything
that names the network lives in `src/network.js`, its data in `gtfs/`, its
texts in the manifest and the docs. Added here: the groups (several feeds per
network, `getTripUpdates` merging them), lines made of groups
(`NETWORK.lines[].groups`, `fetchLineStatus` reading every group's alerts),
the route table keyed per group, and the folding of the Polish "ł".

## Commands

```bash
npm ci
npm test               # node --test --test-timeout=60000, no network access
npm run lint           # eslint
npm run format         # prettier --write .
npm run format:check   # what CI checks
npm run update-stops   # regenerate gtfs/ from the static GTFS (network)
node scripts/mutants.mjs   # mutants of scripts/mutants.json: each must fail the suite
npx github:GladysAssistant/integration-store .   # store admission checks
```

Run `npm test`, `npm run lint` and `npm run format:check` before every commit:
CI (`.github/workflows/ci.yml`) runs the three. The CI minutes are counted:
batch the pushes (one push a day at most, unless asked otherwise).

## Layout

```
index.js                      builds the SDK object, starts src/app.js
src/app.js                    SDK wiring: handlers, lifecycle, status (tested on a fake Gladys)
src/network.js                the network: operator, groups and feeds, lines, attribution
src/config.js                 defaults, type coercion, watch-list mini-syntax, request estimate
src/configLoader.js           getConfig() on `connected`, tried again until it answers
src/api/http.js               fetch with timeout, User-Agent, pause per source (/data), bounded bodies
src/api/stops.js              the stop table (gtfs/): code → stop_ids, search, nearby, route labels
src/api/gtfsRealtime.js       minimal GTFS-Realtime decoder (watched stops only; alerts)
src/api/realtime.js           operator feeds (key or open): departures, feed caches per group, errors
src/api/routeTable.js         the tram route table of the day (archive at run time, /data)
src/api/gtfsZip.js            bounded ZIP + CSV reader (run time and update-stops)
src/api/lines.js              line status from the service alerts (GTFS-RT or translated JSON)
src/api/bikes.js              bike share GBFS client, per-cycle cache, station search
src/api/transitous.js         Transitous: departures of a stop code, descriptions
src/status.js                 the connection status line: what the user must do next
src/devices/index.js          device registry (typed + suggested + created) + manifest actions
src/devices/suggestions.js    the stops and bike stations closest to the house
src/devices/stop.js           one device per watched stop
src/devices/lineStatus.js     the line status device
src/devices/bikeStation.js    one device per watched bike station
src/devices/pollSchedule.js   drops the poll ticks inside the configured interval
src/devices/stateCache.js     drops the states that did not move since the last read
src/devices/publish.js        publishes only to the features the created device has
src/devices/readings.js       last reading per device, shared with the widgets
src/devices/refreshLoop.js    the container's own ticker over the created devices
src/devices/outage.js         3 failed reads and 3 min: unknown states, status line
src/scenes/triggers.js        scene events, computed between two polls of a device
src/scenes/actions.js         scene actions: a fresh read handed to the scene
src/widgets/index.js          dashboard widgets
scripts/update-stops.mjs      generates gtfs/ from the three static archives (no dependency)
gtfs/                         the stop table, shipped with the image
test/                         node:test suites; helpers: fake SDK, fetch stub, GTFS-RT encoder, fixtures
docs/en.md, docs/fr.md        user documentation (re-hosted by Gladys)
gladys-assistant-integration.json   the store manifest
```

Keep the separation: `index.js` holds no transit logic, `src/api/` only reads
the sources, `src/devices/` only turns a reading into features, `src/scenes/`
and `src/widgets/` only turn a blueprint's `read` into events, outputs and
cards.

## Data sources: what is known and how

- **Static GTFS**: `gtfs.ztp.krakow.pl/GTFS_KRK_A.zip` (19.4 MB, agency MPK,
  2,978 stops, 161 routes), `GTFS_KRK_M.zip` (2.5 MB, Mobilis, 765 stops, 33
  routes), `GTFS_KRK_T.zip` (5.1 MB, trams, 360 stops, 23 routes), versions of
  2026-12-16 to 2026-12-19. stop_id: numbers in A and M (they collide between
  the groups), `stop_<n>_<m>` in T. `stop_code` "<group of poles>-<pole>",
  shared by the groups at one pole; `stop_desc` is the pole number. A and M
  route_ids are the short names; T route_ids are `route_<n>` ("route_55" is
  the 3). T trip_ids are `block_<n>_trip_<m>_service_<k>`, renumbered with
  each version (about one a day).
- **Real time**: `gtfs.ztp.krakow.pl/TripUpdates_{A,M,T}.pb`, keyless,
  `application/octet-stream`, rebuilt every few seconds (51-270 KB). Same
  stop_ids, trip_ids and route_ids as the static GTFS of the group (checked
  2026-12-20, 100 % of the stop ids); the tram feed has no route_id (trip
  only) and no delay field (absolute times; 60 % equal to the timetable at
  05:33, trips not yet started).
- **Alerts**: `ServiceAlerts_{A,M,T}.pb`, rebuilt every minute; on
  2026-12-20 the three were the 15-byte header, no alert: their shape is not
  known yet.
- **Transitous**: ids are `pl-ZTP-Kraków-<group>_<id>` (the ids of the table
  behind `pl-ZTP-Kraków-`), Kraków real time
  included (`realTime: true`); trip ids carry a date before the prefix. Usage
  policy: open-source non-commercial, User-Agent with a contact, stay light —
  keep the caches.
- **Politeness** (`src/api/http.js`): every request names the integration;
  a 429, a 5xx or no answer pauses that source (origin + path) for 1 minute
  doubling to 6 hours, never shorter than `Retry-After` (capped at 6 h);
  pauses run on the monotonic clock and are saved in `/data/pauses.json`
  dated on the wall clock; bodies are read up to 8 MB (errors 64 KB).
- Requests in flight together that fail together are one failure
  (`failuresInARow`: only a request sent after the last failure adds to the
  count); a good answer already on its way keeps the pause and puts the count back
  to one.
- "Departure approaching" fires once per passage (`passage` of a departure: its
  trip and its call at the stop) and threshold; the thresholds fired survive
  a long outage (5 min) and a configuration change (`forgetSceneReading`), not a
  restart.

## Conventions

- ES modules, Node >= 22, no runtime dependency besides the SDK. Do not add
  one without a strong reason (the 256 MB sandbox is why the GTFS-RT decoder is
  hand-written).
- Prettier decides formatting; ESLint decides the rest.
- Comments explain **why**, in full sentences, in English.
- Every user-visible string in the manifest, actions and widgets is bilingual
  (`{ en, fr }`); text features follow the `language` setting.
- **External ids, feature keys, manifest keys are forever**: Gladys keys the
  devices, their history, the scenes and the dashboards on them. The line ids
  of `src/network.js` (`tram`, `bus`) are feature keys; the group letters
  (A, M, T) are in every stored id.
- **Features follow the core model.** Every feature has a numeric `min` and
  `max` (0/0 for text, `src/devices/featureRange.js`), `read_only` and
  `has_feedback`: Gladys answers HTTP 422 otherwise
  (`test/helpers/coreFeature.js` checks every device kind). Every device
  carries `poll_frequency` and `should_poll: true`: Gladys 5.3 polls them,
  and `src/devices/refreshLoop.js` covers the devices created before.
- **Created devices** are rebuilt from their params (`stop_code`, `routes`,
  `station_id`): never rename those params.
- **Versions belong to the Release workflow**: never edit `version` in
  `package.json` / the manifest, nor the `docker_image` tag, by hand.
- **Changelog**: every user-visible change adds a line under
  `## [Unreleased]` in `CHANGELOG.md`.
- **Never commit a personal stop**: use network landmarks in examples and
  tests (760-09 = A 13718, Dworzec Główny Zachód 09, buses 130 and 304;
  760-07 = A 13714; 461-01 = A 8906; 802-09 = M 3331, Mobilis 184; 760-01 =
  T stop_335_260819, tram 3, as the house; 802-01 = A 7471 + T
  stop_203_12519, Rondo Mogilskie 01).
- Tests never touch the network: `test/helpers/stubFetch.js` routes `fetch`.
  They do read the real `gtfs/` table: a regeneration that drops a landmark
  shows there.

## Roadmap ideas

- Vehicle positions (`gtfs.ztp.krakow.pl/VehiclePositions_{A,M,T}.pb`), if
  a "where is my tram" feature is wanted.
- Port the guards of `src/api/http.js` and `src/configLoader.js` to the
  sister repositories.
- Ask the Transitous team for an explicit OK before the integration gets many
  users (their policy asks to be contacted for heavy use).
- Screenshots in the user documentation.
