# TODO

## Decisions

- **Version 0.1.0** set by hand in package.json, the lock, the manifest and
  `docker_image` (first release; the Release workflow takes over after). No
  test pins it (`test/release.test.js` only checks that the four agree). SDK
  `^0.16.1` (latest on npm, checked 2026-12-19 by the lot brief).
- **Base**: gladys-adelaide-metro (lot 31, published, reviewed APPROVED, with
  its r1 fixes: `readFloorMs`, feed cache keeping the bytes, dead feed
  check), plus from gladys-hamilton-transit (the neighbour named by the lot,
  lot 30, APPROVED): `src/api/routeTable.js`, `src/api/gtfsZip.js`, the
  `request` timeout, the unknown-routes rule of a filtered stop, and their
  tests. Copied whole: `src/app.js` tested outside `index.js`,
  `src/devices/outage.js` (outage after 3 failures or 5 min), empty /
  headerless / stale alerts never "Normal", growing pause per source after
  429/5xx (`Retry-After` kept, read on any status), bounded bodies, monotonic
  clock, category `transport`. The template's dead code (camera, light, plug,
  motionSensor, switchDevice, weatherStation, the template scenes, widgets and
  weather, and their tests) is gone.
- **Access and licence re-checked 2026-12-20**: `gtfs.ztp.krakow.pl` lists
  `GTFS_KRK_A.zip` (19.4 MB), `GTFS_KRK_M.zip` (2.5 MB), `GTFS_KRK_T.zip`
  (5.1 MB), `TripUpdates_{A,M,T}.pb`, `ServiceAlerts_{A,M,T}.pb`,
  `VehiclePositions_{A,M,T}.pb`, all 200 without key, account or form;
  "Licencja: Creative Commons (CC BY 4.0) Źródło: ZTP w Krakowie -
  www.ztp.krakow.pl". The page also announced a maintenance (17-18.12) and
  "Brak danych GTFS-RT dla grupy Tramwaje" (no tram GTFS-RT): on 2026-12-20
  04:33 UTC the tram TripUpdates were nonetheless fresh (header 5 s old) with
  2,101 stop time updates, 40 % of them off the timetable (real
  predictions). No third-party code was used as a reference (nothing to
  clone): the decoder is the sisters' own.
- **Three groups, ids behind their group**: A (city buses, agency MPK),
  M (Mobilis bus lines), T (trams) each have their own archive and feeds,
  and their own numbering (stop_id "12" exists in A and in M, different
  stops). Every id kept by the integration is `<group>_<id>` ("A_7471",
  "T_stop_203_12519", "T_route_2", "T_block_135_trip_1_service_3"), which is
  also the Transitous form behind `pl-ZTP-Kraków-` (checked live:
  `pl-ZTP-Kraków-T_stop_191_7719`, trip ids
  `20261220_05:25_pl-ZTP-Kraków-T_block_174_trip_3_service_3`). The decoder
  is called per group with the raw ids; `inGroup` puts the group back.
- **Live check of the ids, 2026-12-20**: every stop_id of the three
  TripUpdates is in its group's stops.txt (A 9,161 of 9,161, M 1,874 of 1,874,
  T 2,101 of 2,101 stop time updates); every A and M route_id is in its
  routes.txt and equals the short name; every A and M trip_id is in its
  trips.txt. The tram feed carries **no route_id**, and 8 of its 132 trips
  were not in the archive of the day before (version 20261219).
- **Stop codes**: `stop_code` "<group of poles>-<pole>" ("802-01"), the same
  for a pole in every group serving it (Rondo Mogilskie 01 = A 7471 +
  T stop_203_12519). The table merges the groups by code: 3,467 codes, 619
  served by two or three groups. Name = `stop_name` + `stop_desc` (the pole
  number): "Rondo Mogilskie 01". Search folds the Polish "ł" (NFD does not
  decompose it): "dworzec glowny" finds "Dworzec Główny".
- **Tram route table at run time** (`src/api/routeTable.js`, Hamilton's,
  ids behind their group): the tram feed names the trip only, and the tram
  archive renumbers its trips with each version (one a day or so). The
  archive (5.1 MB, 15,573 trips) is read on start, then every 6 hours at most
  (conditional, `ROUTE_TABLE_CHECK_MS`), an hour early when a tram trip or
  route is unknown (`noteTripId`, `noteRouteId`, tram group only), kept in
  `/data/route-table.json` (about 600 KB, the previous version kept for the
  switch). A filtered stop whose departures are all of unknown route fails
  with `UNKNOWN_ROUTES_MESSAGE`, never "no departure"; an unfiltered stop
  shows the tram without its number. The A and M routes come from the
  shipped `gtfs/routes.json` (route_id = short name).
- **A pole fails as a whole**: a stop needing two groups fails when either
  feed fails, and the OLDEST header decides its age, so a board never shows
  the buses alone while the tram feed is down (a tram could come sooner). A
  stop of one group only does not depend on the others. Said in the docs.
- **Freshness**: the TripUpdates are rebuilt every few seconds: a header
  older than 10 min (`DEAD_FEED_SECONDS`, 30 in Adelaide) or missing fails
  the read with a message; departures every 60 s by default, 30 s minimum
  (`rebuildMs`, the brief's 30-60 s). Alerts rebuilt every minute: stale
  after 15 min, 5 min default, 60 s minimum.
- **Lines device = "Kraków – Network"**: two lines, `tram` (alerts of T) and
  `bus` (alerts of A and M), ids forever. Not one feature per tram line:
  Kraków changes its tram lines with the works of the year (lines 4, 8, 19,
  20, 24, 50, 52 absent from the archive of 2026-12-19, temporary 6, 7, 12,
  15, 16, 74, 78 present), which would leave dead features. Every active
  alert of a group's feed counts for its line (the tram feed speaks of the
  trams), except accessibility and NO_EFFECT; an alert naming stops only is
  a notice. No alert was published on 2026-12-20 (the three feeds were the
  15-byte header only): the wording and classification of ZTP alerts are not
  known (see Next).
- **No logo, no brand as a shown name** (brief: ZTP grants no right): store
  name "Kraków Transit" (14 characters), device prefix "Kraków – ",
  `NETWORK.operator` "Kraków GTFS", lines device "Kraków – Network",
  widgets "Kraków departures" / "Kraków network status". ZTP, MPK and Mobilis
  appear only in the attribution and the trademark notice; a test
  (`test/manifest.test.js`) forbids them in the manifest texts and the
  network names. Cover: the sisters' generated card in colours of its own
  (dark green, orange stripe), no logo. Repository name kept.
- **Attribution** "Źródło: ZTP w Krakowie - www.ztp.krakow.pl" (exact text
  of the server) + CC BY 4.0 link in README.md, docs/en.md, docs/fr.md,
  THIRD_PARTY_NOTICES.md (locked by `test/stops.test.js`) and in the
  "Connected" status line (`NETWORK.attribution`, same text in both
  languages). Changes made are listed in the notices.
- **Tests**: no real response is committed; fixtures are synthetic. Landmarks:
  760-09 (A 13718, Dworzec Główny Zachód 09, buses 130 and 304), 760-07,
  461-01, 802-09 (M 3331, Mobilis 184), 760-01 (T stop_335_260819, tram 3),
  802-01 (A + T), test house at 760-01.
- **Workflows**: the template's `.github/` is kept, nothing changed by hand.
- **Dockerfile**: copies `gtfs/`, `LICENSE` and `THIRD_PARTY_NOTICES.md`.
- **No `keywords`** in the manifest; `countries: ["PL"]` with
  `gladys_version: ">=5.3.0"`.
- **Texts in English and French only** (the SDK's `{ en, fr }`); alert
  messages are published as the city writes them (Polish).

## Open questions for Louis

- None.

## Next

- Mutants: `scripts/mutants.json` (72: the shared ones, Hamilton's route
  table ones, and 16 on the Kraków additions), all killed on 2026-12-20.
  Dropped as equivalent here: "TripUpdates read faster than the operator
  rebuilds them" (`rebuildMs` is the 30 s default itself; the floor is held
  by the config mutant "departures interval under 30 s accepted"), and the
  Adelaide-only ones (header clock, HTML bodies, Accept, regional coaches).
  Run them again after a change of a guard.
- Watch the first real ZTP alerts: their language, informed entities
  (route_id of the tram archive or short name?) and effects; adjust the
  "stops only" rule and the texts if needed.
- If ZTP adds the route_id to the tram feed, the route table becomes a
  fallback only.
- Vehicle positions (`VehiclePositions_{A,M,T}.pb`) if a "where is my tram"
  feature is wanted.
