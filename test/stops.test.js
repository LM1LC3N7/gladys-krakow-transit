// -----------------------------------------------------------------------------
// The stop table (gtfs/) and the script that generates it.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import {
  fold,
  normalizeRoute,
  routeLabel,
  searchStops,
  stopByCode,
  stopsNear,
} from '../src/api/stops.js';
import {
  buildRoutes,
  buildStops,
  groupRoutes,
  prefixRows,
  parseCsv,
  routeLabel as gtfsRouteLabel,
  zipEntries,
} from '../scripts/update-stops.mjs';
import { NETWORK, stopNameOf } from '../src/network.js';

test('a stop code gives its name, its position and its stop_ids, behind their group', () => {
  // The code of the sign is not the stop_id of the feeds.
  const stop = stopByCode('760-09');
  assert.equal(stop.name, 'Dworzec Główny Zachód 09');
  assert.deepEqual(stop.ids, ['A_13718']);
  assert.deepEqual(stop.query, ['A_13718']);
  assert.equal(stop.scheduleOnly, false);
  // A pole of buses and trams: one id per group.
  assert.equal(stopByCode('802-01').name, 'Rondo Mogilskie 01');
  assert.deepEqual(stopByCode('802-01').ids, ['A_7471', 'T_stop_203_12519']);
  assert.deepEqual(stopByCode('802-09').ids, ['M_3331']);
  assert.deepEqual(stopByCode('760-01').ids, ['T_stop_335_260819']);
  assert.equal(stopByCode(' 461-01 '), stopByCode('461-01'));
  // No padding: a short code is unknown, and so is a stop_id.
  assert.equal(stopByCode('760-1'), null);
  assert.equal(stopByCode('13718'), null);
  assert.equal(stopByCode('A_13718'), null);
  assert.equal(stopByCode('99999'), null);
});

test('the three groups are in the table, every id behind its group', () => {
  const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
  const { stops } = read('gtfs/stops.json');
  const groups = new Set(stops.flatMap((stop) => stop[4].map((id) => id.split('_')[0])));
  assert.deepEqual([...groups].sort(), ['A', 'M', 'T']);
  assert.ok(stops.length > 3000, `${stops.length} stop codes`);
  assert.ok(
    stops.every((stop) => /^\d{1,4}-\d{2}$/.test(stop[0])),
    'codes "<group>-<pole>"',
  );
  const { routes } = read('gtfs/routes.json');
  assert.equal(routes.A_130, '130');
  assert.equal(routes.M_184, '184');
  // The tram route_ids are not the numbers riders read.
  assert.equal(routes.T_route_55, '3');
  assert.equal(routes.T_3, '3');
  assert.ok(Object.keys(routes).length > 200);
});

test('the rows and routes of a group get the group in front', () => {
  assert.deepEqual(
    prefixRows(
      'T',
      [{ stop_id: 'stop_1_1', parent_station: '', stop_code: '920-01' }],
      ['stop_id', 'parent_station'],
    ),
    [{ stop_id: 'T_stop_1_1', parent_station: '', stop_code: '920-01' }],
  );
  assert.deepEqual(groupRoutes('T', [{ route_id: 'route_2', route_short_name: '7' }]), {
    T_7: '7',
    T_route_2: '7',
  });
});

test('route ids become the labels riders use', () => {
  assert.equal(routeLabel('A_130'), '130');
  assert.equal(routeLabel('T_route_55'), '3');
  // Without its group, an id is nobody's.
  assert.equal(routeLabel('130'), null);
  assert.equal(routeLabel('nope'), null);
  // I2: a bus line the shipped table does not know (A, M: route_id = short
  // name) shows its route_id; never a tram route_id, nor a sentence.
  assert.equal(routeLabel('A_999'), '999');
  assert.equal(routeLabel('M_K7'), 'K7');
  assert.equal(routeLabel('T_route_999'), null);
  assert.equal(routeLabel('A_two words'), null);
  assert.equal(routeLabel(`A_${'9'.repeat(17)}`), null);
  assert.equal(routeLabel('A_'), null);
  assert.equal(normalizeRoute(' 0130 '), '130');
  assert.equal(normalizeRoute('0'), '0');
  assert.equal(normalizeRoute('a1'), 'A1');
});

test('the stops near a point come closest first, within the radius', () => {
  // The tram stop Dworzec Główny Zachód 01.
  const near = stopsNear({ lat: 50.067689, lon: 19.945342 }, 150);
  assert.ok(near.length > 1);
  assert.ok(near.every((stop) => stop.distance <= 150));
  assert.deepEqual(
    near.map((stop) => stop.distance),
    [...near.map((stop) => stop.distance)].sort((a, b) => a - b),
  );
  assert.equal(near[0].code, '760-01');
});

test('the search matches every word of the query, or the code itself', () => {
  // The poles of a name share it, not their code; accents are optional.
  const codes = searchStops('dworzec glowny zachod', { limit: 30 }).map((stop) => stop.code);
  assert.ok(codes.includes('760-01') && codes.includes('760-09'), codes.join());
  assert.deepEqual(
    searchStops('rondo mogilskie 01').map((stop) => stop.code),
    ['802-01'],
  );
  assert.equal(searchStops('760-09')[0].code, '760-09');
  assert.deepEqual(searchStops('   '), []);
  assert.equal(fold('Côte-des-Neiges'), 'cote des neiges');
});

test('a stop is named after its group of poles and its pole', () => {
  assert.equal(
    stopNameOf({ stop_name: 'Rondo  Mogilskie', stop_desc: '01' }),
    'Rondo Mogilskie 01',
  );
  assert.equal(stopNameOf({ stop_name: 'PT', stop_desc: '' }), 'PT');
  // Anything but a pole number is not appended.
  assert.equal(stopNameOf({ stop_name: 'Plac', stop_desc: 'see the map' }), 'Plac');
  assert.equal(stopByCode('760-07').name, 'Dworzec Główny Zachód 07');
  // Kraków routes keep their short name ("130", "3").
  assert.equal(
    gtfsRouteLabel({ route_id: 'route_55', route_short_name: '3', route_long_name: '3' }),
    '3',
  );
});

test('the CSV parser handles quotes, commas in fields and a byte order mark', () => {
  const rows = parseCsv('﻿stop_id,stop_name\r\n1,"Main St, ""North"""\n2,Plain\n').map((row) => ({
    ...row,
  }));
  assert.deepEqual(rows, [
    { stop_id: '1', stop_name: 'Main St, "North"' },
    { stop_id: '2', stop_name: 'Plain' },
  ]);
});

test('the stop table groups the platforms of a station under its code', () => {
  const rows = parseCsv(
    [
      'stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station',
      'S,3009,RIDEAU,45.4262,-75.6917,1,',
      'A,3009,RIDEAU A,45.4261,-75.6916,0,S',
      'B,3009,RIDEAU B,45.4263,-75.6918,0,S',
      'E,,RIDEAU ENTRANCE,45.4263,-75.6918,2,S',
      'X,0513,WOODROFFE / STRANDHERD,45.27,-75.75,0,',
      'Y,0513,STRANDHERD / WOODROFFE,45.27,-75.75,0,',
      'Z,,NO CODE,45,-75,0,',
    ].join('\n'),
  );
  const stops = buildStops(rows, (row) => row.stop_name);
  assert.deepEqual(stops, [
    ['0513', 'WOODROFFE / STRANDHERD', 45.27, -75.75, ['X', 'Y'], ['X', 'Y']],
    ['3009', 'RIDEAU', 45.4262, -75.6917, ['S', 'A', 'B'], ['S']],
  ]);
  assert.equal(gtfsRouteLabel({ route_id: '1', route_short_name: '099' }), '99');
  // A network versioning its route_ids (ETS): the short name maps too.
  assert.deepEqual(
    buildRoutes([
      { route_id: '201-20786', route_short_name: '201' },
      { route_id: '201-20801', route_short_name: '201' },
      { route_id: '7', route_short_name: '7' },
    ]),
    { 7: '7', 201: '201', '201-20786': '201', '201-20801': '201' },
  );
  assert.equal(
    gtfsRouteLabel({ route_id: '2', route_short_name: '', route_long_name: 'Expo Line' }),
    'Expo Line',
  );
});

test('the ZIP reader finds a deflated file in an archive', () => {
  const name = Buffer.from('stops.txt');
  const content = Buffer.from('stop_id\n1\n');
  const data = deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = local.length + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  const zip = Buffer.concat([local, name, data, central, name, end]);
  const entries = zipEntries(zip);
  assert.equal(entries.get('stops.txt')().toString(), 'stop_id\n1\n');
  assert.throws(() => zipEntries(Buffer.alloc(40)), /Not a ZIP/);
});

test('the CC BY 4.0 licence and its attribution travel with the data and every text', () => {
  const url = NETWORK.gtfs.termsUrl;
  assert.equal(url, 'https://creativecommons.org/licenses/by/4.0/');
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  for (const path of ['README.md', 'docs/en.md', 'docs/fr.md', 'THIRD_PARTY_NOTICES.md']) {
    const text = read(path);
    assert.ok(text.includes(url), `${path} lacks the licence URL`);
    assert.ok(
      text.includes('Źródło: ZTP w Krakowie - www.ztp.krakow.pl'),
      `${path} lacks the attribution`,
    );
  }
  for (const path of ['gtfs/stops.json', 'gtfs/routes.json']) {
    assert.equal(JSON.parse(read(path)).terms, url, `${path} lacks the terms field`);
  }
  assert.ok(read('scripts/update-stops.mjs').includes('NETWORK.gtfs.termsUrl'));
});
