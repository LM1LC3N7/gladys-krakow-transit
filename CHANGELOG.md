# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.5] - 2026-12-31

### Fixed

- During a failure, the message of the trams and of the buses keeps the cause the failure started with. It
  changed at every read, with its number of minutes.

## [0.1.4] - 2026-12-31

### Fixed

- A short failure of a Kraków feed empties the devices and loses events less often. They show 999 or
  "Unknown" after about 3 minutes, three failed reads in a row at least; it was after three failed
  reads, one minute when the refresh interval is 30 seconds. "Departure approaching" forgets the
  thresholds crossed meanwhile only after 5 minutes without a good read.
- "Network status changed" starts, once, for a line that went down or came back while the source was not
  answering, or while its alerts were too old, at the first good read. Such an event was lost after
  three failed reads, or as soon as the alerts were too old.
- A vehicle that left while the reads were failing is not announced any more when they work again.
- States that Gladys does not accept, for instance while it restarts, no longer count as a failure of
  the source.

## [0.1.3] - 2026-12-31

### Fixed

- The lines and directions given with a stop, by the stop search and in the suggestions, could be missing
  or incomplete next to a busy stop, for instance at 558-05 (Rondo Matecznego 05): Transitous also
  answered for the stops around it, whose departures filled the list. Only the stop itself is asked now.
  The departure times of your devices come from the real time and do not change; the number of requests
  does not either.

## [0.1.2] - 2026-12-31

### Fixed

- Requests that fail together count as one failure (configuration saves during an outage):
  each one doubled the pause of the source, up to 6 hours without data after a
  short outage. A good answer already on its way does not lift the pause any
  more; it puts the count of failures back to one.
- Timetable board (Transitous): a pole with several ids listed each departure two or three times; each
  is listed once. This board only stands in for a stop the real-time feed leaves out: none
  today.
- Lines and directions of a stop (Transitous): when one of the ids of a stop is not known there any more,
  the others are read; one missing id made the whole reading fail. An id Transitous does not know is
  asked again after 6 hours only. The timetable board says when its list may be incomplete, and when
  Transitous does not know the stop at all.
- "Departure approaching" trigger: it fires once per departure and threshold. It could start a scene several
  times for one bus when the estimate went back and forth around the threshold (6, 5, 6, 5 minutes).
  An outage or a changed configuration does not announce the same bus again.
- The same trigger: a bus missing from one refresh, just when it crosses the threshold, now fires at
  the next one.
- The same trigger: the bus feed does not always number the calls of a trip. Both passages of a loop
  are then announced if they are 10 minutes apart or more, and a late bus is still one bus.
- The same trigger: a bus missing from the board, then back on it just after its departure, is not
  announced any more.

### Security

- `ws` 8.23.4 in the lock (GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525);
  the development tools updated there too (`npm audit`: 0).

## [0.1.1] - 2026-12-20

### Added

- First version, derived from gladys-adelaide-metro and
  gladys-hamilton-transit (the code base shared with gladys-mississauga-transit,
  gladys-stm and the other networks).
- Next departures of every Kraków bus and tram stop pole, in real time,
  without any key or account (open GTFS-Realtime TripUpdates of the three
  groups of the open data: buses, Mobilis buses, trams), read at most every
  30 s, once a minute by default.
- The line of each tram, from the tram archive read at run time (the tram
  feed names the trip only): every 6 hours at most, conditionally, kept in
  `/data`.
- Status of the tram network and of the bus network, from the three open
  ServiceAlerts feeds; a stale or future header makes the status unknown.
- The closest stops suggested from the house location; stop search by name
  (Polish letters optional) or code, in the stop list shipped with the image.
- Attribution of the CC BY 4.0 data ("Źródło: ZTP w Krakowie -
  www.ztp.krakow.pl") in the status line and the docs, also while some
  devices are in outage.
- The first run of each tram, missing from the tram archive, takes the line
  of the tram's other runs; a bus line newer than the integration shows its
  number; a filtered stop whose next departures name no line says so
  without blaming the trams.
- Each alerts feed is judged on its own: a feed failing, stale or gone makes
  only its own line (trams or buses) unknown.
- An alert about single trips is a notice; alert texts written in HTML are
  shown as plain text.
- A feed taken off the server (404, 410) says so and is asked again ever
  later; a feed that is not GTFS-Realtime says so in the status line.
- Dashboard widgets, scene triggers and scene actions.
- A pause per source after a 429, a 5xx or no answer (1 minute doubling up to
  6 hours, `Retry-After` kept), saved in `/data`; bounded response bodies; the
  configuration read again on `connected` until Gladys answers.

[Unreleased]: https://github.com/LM1LC3N7/gladys-krakow-transit/compare/v0.1.5...HEAD
[0.1.5]: https://github.com/LM1LC3N7/gladys-krakow-transit/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/LM1LC3N7/gladys-krakow-transit/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/LM1LC3N7/gladys-krakow-transit/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/LM1LC3N7/gladys-krakow-transit/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-krakow-transit/releases/tag/v0.1.1
