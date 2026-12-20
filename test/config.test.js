// -----------------------------------------------------------------------------
// Configuration: defaults, type coercion, watch-list mini-syntax.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIG,
  departuresSource,
  linesEnabled,
  estimatedDailyRequests,
  gladysPollFrequency,
  hasApiKey,
  hasRealtime,
  normalizeConfig,
  parseSimpleEntry,
  parseStopEntry,
  stopPlatformId,
} from '../src/config.js';

test('an empty configuration gets the defaults and watches the lines only', () => {
  const config = normalizeConfig();
  assert.equal(config.departures_poll_frequency, DEFAULT_CONFIG.departures_poll_frequency);
  assert.equal(config.language, 'en');
  // Kraków has no docked bike share in the feeds.
  assert.deepEqual(config.watched, { stops: [], bikeStations: [], lines: true });
  assert.equal(hasApiKey(config), false);
  // The Kraków feeds are open: real time and network status without any key.
  assert.equal(hasRealtime(config), true);
  assert.equal(departuresSource(config), 'realtime');
  assert.equal(linesEnabled(config), true);
  assert.equal(config.nearby_stops, 3);
  assert.equal(config.nearby_bike_stations, 0);
});

test('the stop syntax: code, route filter, custom name', () => {
  assert.deepEqual(parseStopEntry('760-09'), { id: '760-09', routes: [], name: null });
  // Kraków codes are "<group>-<pole>": no padding, a code unknown stays as typed.
  assert.deepEqual(parseStopEntry('760-1@3'), { id: '760-1', routes: ['3'], name: null });
  // A code the table does not know is kept as typed (reported unknown later).
  assert.deepEqual(parseStopEntry('99999'), { id: '99999', routes: [], name: null });
  assert.deepEqual(parseStopEntry(' 461-01 @ 139 | 0130 : Bus to work '), {
    id: '461-01',
    // "0130" is the 130: leading zeros are dropped.
    routes: ['139', '130'],
    name: 'Bus to work',
  });
  // The name may hold an '@': the name is cut first.
  assert.deepEqual(parseStopEntry('461-01:Me@home'), {
    id: '461-01',
    routes: [],
    name: 'Me@home',
  });
  assert.equal(parseStopEntry('@24'), null);
  assert.deepEqual(parseSimpleEntry('42:Home'), { id: '42', name: 'Home' });
  assert.equal(parseSimpleEntry(' :x'), null);
});

test('lists accept commas, semicolons and new lines, and drop duplicates', () => {
  const config = normalizeConfig({
    stops: '760-09;461-01@139\n760-01, 461-01@139; 760-01',
    bike_stations: '1, 2',
  });
  assert.deepEqual(config.watched.stops.map(stopPlatformId), ['760-09', '461-01@139', '760-01']);
  // No docked bike share in the feeds: the field is ignored.
  assert.deepEqual(config.watched.bikeStations, []);
});

test('numbers, booleans and the language are coerced and bounded', () => {
  const config = normalizeConfig({
    departures_poll_frequency: '5',
    lines_poll_frequency: 'abc',
    bike_poll_frequency: 99999,
    max_departures: '9',
    watch_lines: 'false',
    language: 'de',
    api_key: '  key  ',
  });
  // Never under the floors of the open data: 30 s, alerts 60 s.
  assert.equal(config.departures_poll_frequency, 30);
  assert.equal(config.lines_poll_frequency, DEFAULT_CONFIG.lines_poll_frequency);
  assert.equal(normalizeConfig({ lines_poll_frequency: 45 }).lines_poll_frequency, 60);
  assert.equal(normalizeConfig({ lines_poll_frequency: 120 }).lines_poll_frequency, 120);
  assert.equal(normalizeConfig({ lines_poll_frequency: 900 }).lines_poll_frequency, 900);
  assert.equal(config.bike_poll_frequency, 3600);
  assert.equal(config.max_departures, 5);
  assert.equal(config.watched.lines, false);
  assert.equal(config.language, 'en');
  assert.equal(config.api_key, 'key');
});

test('poll frequencies map onto the values the Gladys scheduler accepts', () => {
  assert.equal(gladysPollFrequency(30), 30_000);
  assert.equal(gladysPollFrequency(60), 60_000);
  assert.equal(gladysPollFrequency(300), 60_000);
});

test('the daily request estimate counts only what a key pays for', () => {
  // The Kraków feeds are open: no key, no quota to count against.
  assert.equal(estimatedDailyRequests(normalizeConfig({ stops: '1, 2, 3' })), 0);
  assert.equal(estimatedDailyRequests(normalizeConfig({ api_key: 'k', stops: '1' })), 0);
});

test('the departures source: the open real-time feed, keyed or not', () => {
  assert.equal(departuresSource(normalizeConfig({ schedule_without_key: false })), 'realtime');
  assert.equal(linesEnabled(normalizeConfig({ watch_lines: false })), false);
});

test('the suggestion counts are bounded, 0 turning them off', () => {
  const config = normalizeConfig({ nearby_stops: '0', nearby_bike_stations: 99 });
  assert.equal(config.nearby_stops, 0);
  // No bike share: nothing to suggest, whatever the field says.
  assert.equal(config.nearby_bike_stations, 0);
  assert.equal(normalizeConfig({ nearby_stops: 'x' }).nearby_stops, 3);
});
