# Third-party notices

Kraków Transit for Gladys (gladys-krakow-transit)
Copyright 2026 the gladys-krakow-transit contributors, Apache License 2.0
(see LICENSE).

## Code

This product includes software adapted from:

- gladys-transport-commun-lyonnais
  (https://github.com/prohand/gladys-transport-commun-lyonnais), licensed
  under the Apache License 2.0: src/devices/pollSchedule.js, stateCache.js,
  readings.js, featureRange.js, publish.js, refreshLoop.js, and the
  structure of index.js, src/devices/index.js, src/scenes/ and src/widgets/.
- integration-template-js
  (https://github.com/GladysAssistant/integration-template-js), licensed
  under the Apache License 2.0: the GitHub workflows, the release script, the
  Dockerfile and the lint configuration.
- gladys-hamilton-transit (https://github.com/LM1LC3N7/gladys-hamilton-transit:
  src/api/routeTable.js, src/api/gtfsZip.js), gladys-adelaide-metro,
  gladys-mississauga-transit, gladys-stm and their sister integrations,
  licensed under the Apache License 2.0: the rest of the code.

The only runtime dependency, @gladysassistant/integration-sdk, is licensed
under the Apache License 2.0.

## Data

This product includes data derived from the static GTFS of the public
transport of Kraków (gtfs/stops.json, gtfs/routes.json).

Źródło: ZTP w Krakowie - www.ztp.krakow.pl

Source: Zarząd Transportu Publicznego w Krakowie — GTFS archives
GTFS_KRK_A.zip, GTFS_KRK_M.zip, GTFS_KRK_T.zip and GTFS-Realtime feeds,
published on https://gtfs.ztp.krakow.pl/.

Licence: Creative Commons Attribution 4.0 International (CC BY 4.0),
https://creativecommons.org/licenses/by/4.0/

Changes made: the stop table keeps the stop code, name (the name of the group
of poles and the number of the pole), position and GTFS stop_ids (behind the
letter of their group: A, M, T) of each stop pole, and the short name of each
route. At run time, the routes and trips of the tram archive are read to name
the line of each tram, and the alert texts are read as one line. The data are
provided "as is", without warranty. Their use here does not imply that ZTP,
the City of Kraków or the operators participate in, sponsor, approve or
endorse this software.

Data sources read at run time (not distributed with this software):

- GTFS-Realtime TripUpdates and ServiceAlerts of the three groups
  (https://gtfs.ztp.krakow.pl/TripUpdates_A.pb, TripUpdates_M.pb,
  TripUpdates_T.pb, ServiceAlerts_A.pb, ServiceAlerts_M.pb,
  ServiceAlerts_T.pb) and the tram archive
  (https://gtfs.ztp.krakow.pl/GTFS_KRK_T.zip), under the same licence;
- Transitous (https://transitous.org/sources/), community routing service
  built on the same timetables and OpenStreetMap (© OpenStreetMap
  contributors, ODbL).

## Trademarks

ZTP (Zarząd Transportu Publicznego w Krakowie), MPK S.A. w Krakowie, Mobilis
and their logos are or may be names and trademarks of their owners; this
integration is unofficial, not affiliated with nor endorsed by them. No logo
is used, and these names name nothing the integration shows.
