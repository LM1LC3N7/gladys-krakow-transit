// -----------------------------------------------------------------------------
// A ZIP archive built in memory (stored or deflated entries), for the suites
// that read a static GTFS: synthetic files only, never a real HSR archive.
// -----------------------------------------------------------------------------

import { deflateRawSync } from 'node:zlib';

/**
 * @param {Record<string, string>} files name → text
 * @param {{ deflate?: boolean }} [options]
 * @returns {Buffer}
 */
export function makeZip(files, { deflate = true } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [fileName, text] of Object.entries(files)) {
    const name = Buffer.from(fileName);
    const content = Buffer.from(text);
    const data = deflate ? deflateRawSync(content) : content;
    const method = deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/**
 * A small HSR-like GTFS: route_ids renumbered (9001 is the 1, 9002 the 10),
 * a trip per route.
 * @param {{ routes?: [string, string][], trips?: [string, string][] }} [shape]
 */
export function gtfsArchive({
  routes = [
    ['9001', '01'],
    ['9002', '10'],
    ['9003', '20'],
  ],
  trips = [
    ['T-1', '9001'],
    ['T-10', '9002'],
  ],
  version = '2027 Winter',
} = {}) {
  return makeZip({
    'routes.txt': [
      'route_id,agency_id,route_short_name,route_long_name,route_type',
      ...routes.map(([id, short]) => `${id},HSR,${short},ROUTE ${short},3`),
    ].join('\r\n'),
    'trips.txt': [
      'route_id,service_id,trip_id',
      ...trips.map(([trip, route]) => `${route},1,${trip}`),
    ].join('\r\n'),
    'feed_info.txt': `feed_publisher_name,feed_version\nHSR,${version}\n`,
  });
}
