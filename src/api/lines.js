// -----------------------------------------------------------------------------
// The status of the rapid transit lines, from the operator's GTFS-Realtime
// service alerts (read with the user's key), or from its own alerts API
// translated to the same shape (`NETWORK.realtime.lineAlerts`).
//
// Kraków publishes one alerts feed per group of its open data (src/network.js:
// A, M, T). A line of the device is a group of groups: the trams (T) and the
// buses (A and M). A service alerts feed lists what is wrong, not what is
// fine: a line no active alert of its feeds names runs normally. Every active
// alert of a group's feed counts for the line of that group — whatever it
// names, a route, a stop or the whole group: the feed of the trams speaks of
// the trams — except the accessibility alerts (elevators) and the alerts
// without effect. An alert that names stops or trips only (a closed stop, a
// moved pole, one cancelled run) is a notice, never a disruption: a network
// with one closed stop is running.
//
// The status is read from the alert's effect: no service, reduced service and
// significant delays are a disruption; a detour, a modified service or any
// other effect is a notice worth showing, not an alarm.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  RealtimeApiError,
  readFeed,
  STALE_FEED_SECONDS,
  withUnreadableMessage,
} from './realtime.js';
import {
  ALERT_EFFECT,
  ALERT_SEVERITY,
  decodeAlerts,
  GtfsRealtimeDecodeError,
} from './gtfsRealtime.js';
import { NETWORK } from '../network.js';

const logger = createLogger({ name: 'lines' });

/** The lines of the device, from src/network.js. Never rename an id. */
export const LINES = NETWORK.lines;

/** What a line can be doing, from the integration's point of view. */
export const LINE_STATUS = {
  NORMAL: 'normal',
  DISRUPTED: 'disrupted',
  NOTICE: 'notice',
  UNKNOWN: 'unknown',
};

const DISRUPTING_EFFECTS = new Set([
  ALERT_EFFECT.NO_SERVICE,
  ALERT_EFFECT.REDUCED_SERVICE,
  ALERT_EFFECT.SIGNIFICANT_DELAYS,
]);

/**
 * The text of a translated field, in the wanted language, else in English,
 * else in any language at all (a feed may leave the language unset).
 *
 * @param {{ language?: string, text?: string }[] | undefined} texts
 * @param {string} language
 * @returns {string}
 */
export function pickText(texts, language) {
  const list = Array.isArray(texts) ? texts : [];
  const byLanguage = (lang) =>
    list.find((entry) => entry?.language?.toLowerCase().startsWith(lang) && entry.text)?.text;
  return String(
    byLanguage(language) ?? byLanguage('en') ?? list.find((entry) => entry?.text)?.text ?? '',
  ).trim();
}

/**
 * Whether an alert applies now. A missing bound is open, and no period at all
 * means "until removed from the feed".
 * @param {{ activePeriods?: { start?: number, end?: number }[] }} alert
 * @param {number} nowSeconds
 */
export function isActive(alert, nowSeconds) {
  const periods = alert?.activePeriods ?? [];
  if (periods.length === 0) return true;
  return periods.some(
    (period) =>
      (!period.start || period.start <= nowSeconds) && (!period.end || period.end >= nowSeconds),
  );
}

/**
 * The status an alert describes.
 * @param {{ effect?: number, severity?: number }} alert
 * @returns {string} a LINE_STATUS value
 */
export function classifyAlert(alert) {
  if (DISRUPTING_EFFECTS.has(alert?.effect) || alert?.severity === ALERT_SEVERITY.SEVERE) {
    return LINE_STATUS.DISRUPTED;
  }
  return LINE_STATUS.NOTICE;
}

// The worst status wins when a line has several alerts.
const SEVERITY = {
  [LINE_STATUS.UNKNOWN]: 0,
  [LINE_STATUS.NORMAL]: 1,
  [LINE_STATUS.NOTICE]: 2,
  [LINE_STATUS.DISRUPTED]: 3,
};

/**
 * How far ahead of the local clock an alerts header may read (clocks drift a
 * little): beyond, the status is unknown.
 */
export const FUTURE_FEED_SECONDS = 5 * 60;

/** The longest message published for a line. */
export const MAX_MESSAGE = 500;

/**
 * A message cut cleanly at a word within the limit, with an ellipsis.
 * @param {string} text
 */
export function boundMessage(text) {
  if (text.length <= MAX_MESSAGE) return text;
  const cut = text.slice(0, MAX_MESSAGE - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > MAX_MESSAGE / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Whether an alert names stops or trips only (no route, no agency, no route
 * type): a closed stop, a moved pole, one cancelled run (review r1, M1).
 * @param {{ informedEntities?: object[] }} alert
 */
function stopsOrTripsOnly(alert) {
  const entities = alert?.informedEntities ?? [];
  return (
    entities.length > 0 &&
    entities.every(
      (entity) =>
        (entity.stopId || entity.tripId !== undefined) &&
        !entity.routeId &&
        entity.agencyId === undefined &&
        entity.routeType === undefined,
    )
  );
}

/**
 * The status of every line out of the decoded alerts feeds, each alert
 * tagged with the group of its feed (`group`).
 *
 * @param {{ timestamp?: number, alerts: (object & { group?: string })[] }} feed
 * @param {{ language: string, now?: number }} options
 * @returns {{ timestamp: number | undefined,
 *   lines: { id: string, name: { en: string, fr: string }, status: string, message: string }[] }}
 */
export function parseAlerts(feed, { language, now = Date.now() }) {
  const nowSeconds = Math.floor(now / 1000);
  const lines = new Map(
    LINES.map((line) => [line.id, { ...line, status: LINE_STATUS.NORMAL, messages: [] }]),
  );
  const linesOfGroup = (group) => LINES.filter((line) => line.groups.includes(group));

  for (const alert of feed?.alerts ?? []) {
    if (alert.effect === ALERT_EFFECT.ACCESSIBILITY_ISSUE) continue;
    if (alert.effect === ALERT_EFFECT.NO_EFFECT) continue;
    if (!isActive(alert, nowSeconds)) continue;
    const affected = linesOfGroup(alert.group);
    if (affected.length === 0) continue;
    const status = stopsOrTripsOnly(alert) ? LINE_STATUS.NOTICE : classifyAlert(alert);
    const message =
      pickText(alert.headerText, language) || pickText(alert.descriptionText, language);
    for (const { id } of affected) {
      const line = lines.get(id);
      if (SEVERITY[status] > SEVERITY[line.status]) line.status = status;
      if (message && !line.messages.some((entry) => entry.text === message)) {
        line.messages.push({ status, text: message });
      }
    }
  }

  const result = [...lines.values()].map(({ messages, groups: _groups, ...line }) => ({
    ...line,
    // The message shown is the one of the status retained.
    message: boundMessage(
      messages
        .filter((entry) => entry.status === line.status)
        .map((entry) => entry.text)
        .join(' '),
    ),
  }));
  return { timestamp: feed?.timestamp, lines: result };
}

/**
 * Every line unknown, with the cause as its message (none by default).
 * @param {string} [message]
 */
export function unknownLines(message = '') {
  return LINES.map(({ groups: _groups, ...line }) => ({
    ...line,
    status: LINE_STATUS.UNKNOWN,
    message,
  }));
}

/**
 * Reads in a row whose alerts header could not be trusted (old, or ahead of
 * now) after which that feed counts as failed: the lines it speaks for fail
 * with it. Before, they show "Unknown" with the cause as their message.
 */
export const UNTRUSTED_HEADER_READS = 3;
/** Untrusted headers in a row, per group. @type {Map<string, number>} */
const untrustedHeaderReads = new Map();

/**
 * Why each unknown line is, as first said for that feed and that kind of failure: the
 * later messages count the minutes, and would change at every read.
 * @type {Map<string, { why: string, cause: { en: string, fr: string } }>}
 */
const unknownCauses = new Map();

/** Forget the untrusted headers counted and the causes (configuration change, tests). */
export function clearLineStatusMemory() {
  untrustedHeaderReads.clear();
  unknownCauses.clear();
}

/**
 * Why a header is not trusted, in both languages.
 * @param {'stale' | 'ahead'} cause
 * @param {number} minutes
 */
function headerMessage(cause, minutes) {
  return cause === 'stale'
    ? {
        en: `The ${NETWORK.operator} alerts feed has not been updated for ${minutes} min: line status unknown.`,
        fr: `Le flux des alertes ${NETWORK.operator} n’est plus mis à jour depuis ${minutes} min : état des lignes inconnu.`,
      }
    : {
        en: `The ${NETWORK.operator} alerts feed is dated ${minutes} min in the future: line status unknown.`,
        fr: `Le flux des alertes ${NETWORK.operator} est daté de ${minutes} min dans le futur : état des lignes inconnu.`,
      };
}

/** The cause of a feed failing without a message of its own. */
const FEED_FAILED_MESSAGE = {
  en: `The ${NETWORK.operator} alerts feed of this line could not be read: line status unknown.`,
  fr: `Le flux des alertes ${NETWORK.operator} de cette ligne n’a pas pu être lu : état de la ligne inconnu.`,
};

/**
 * A group's header judged: trusted (null), or untrusted with its cause, which
 * turns into a failure after UNTRUSTED_HEADER_READS reads in a row.
 * @param {string} group
 * @param {number} timestamp
 * @param {number} nowSeconds
 * @returns {null | { kind: string, message: { en: string, fr: string } } | { kind: string, error: Error }}
 */
function judgeHeader(group, timestamp, nowSeconds) {
  const staleSeconds = NETWORK.realtime.alertsStaleSeconds ?? STALE_FEED_SECONDS;
  // A feed whose header is old says nothing about now: an alert removed
  // since, or one added, would not show. A header still ahead of now once
  // read is a clock nobody can trust: a frozen feed would look fresh for hours.
  const cause =
    nowSeconds - timestamp > staleSeconds
      ? { kind: 'stale', seconds: nowSeconds - timestamp }
      : timestamp - nowSeconds > FUTURE_FEED_SECONDS
        ? { kind: 'ahead', seconds: timestamp - nowSeconds }
        : null;
  if (!cause) {
    untrustedHeaderReads.delete(group);
    return null;
  }
  const minutes = Math.round(cause.seconds / 60);
  const message = headerMessage(cause.kind, minutes);
  logger.warn(`Alerts ${group}: ${message.en}`);
  const reads = (untrustedHeaderReads.get(group) ?? 0) + 1;
  untrustedHeaderReads.set(group, reads);
  if (reads >= UNTRUSTED_HEADER_READS) {
    return {
      kind: cause.kind,
      error: new RealtimeApiError(
        `${NETWORK.operator} alerts ${group} header ${cause.kind} by ${minutes} min`,
        { userMessage: message },
      ),
    };
  }
  return { kind: cause.kind, message };
}

/**
 * Decode a GTFS-Realtime alerts feed, refusing one that cannot be told from
 * "no alert": an empty body, or no header timestamp (the real feed without
 * any alert still carries its header, 15 bytes). Publishing those as
 * "Normal" would fire a false "restored" scene event.
 * @param {Uint8Array} buffer
 */
export function readAlertsFeed(buffer) {
  if (!buffer || buffer.length === 0) throw new GtfsRealtimeDecodeError('empty alerts feed');
  const feed = decodeAlerts(buffer);
  if (!Number.isInteger(feed.timestamp) || feed.timestamp <= 0) {
    throw new GtfsRealtimeDecodeError('alerts feed without a header timestamp');
  }
  return feed;
}

/**
 * Read the current status of the lines.
 *
 * Every group's feed is read and judged on its own (review r1, I3): a feed
 * that fails, or whose header cannot be trusted, makes "Unknown" the lines it
 * speaks for, with the cause as their message, never the others (the trams
 * depend on T only). The read fails only when every line fails: the outage of
 * src/devices/outage.js then says so in the status line.
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ now?: number }} [options]
 */
export async function fetchLineStatus(config, { now = Date.now() } = {}) {
  const nowSeconds = Math.floor(now / 1000);
  const wanted = new Set(LINES.flatMap((line) => line.groups));
  const groups = NETWORK.realtime.groups.filter((group) => wanted.has(group.id));
  // One after the other (the server is the same).
  /** @type {Map<string, { feed?: object, kind?: string, message?: { en: string, fr: string }, error?: Error }>} */
  const reads = new Map();
  for (const group of groups) {
    try {
      const buffer = await readFeed(config, group.alertsUrl, `Alerts ${group.id}`);
      const feed = readAlertsFeed(buffer);
      reads.set(group.id, judgeHeader(group.id, feed.timestamp, nowSeconds) ?? { feed });
    } catch (err) {
      logger.warn(`Alerts ${group.id} not read: ${err.message}`);
      reads.set(group.id, { kind: 'failed', error: withUnreadableMessage(err) });
    }
  }
  const lineOf = (line) => line.groups.map((group) => reads.get(group));
  const failed = LINES.map((line) => lineOf(line).find((read) => read.error)?.error);
  if (failed.every(Boolean)) throw failed[0];

  const trusted = [...reads].filter(([, read]) => read.feed);
  const merged = {
    timestamp:
      trusted.length > 0 ? Math.min(...trusted.map(([, read]) => read.feed.timestamp)) : undefined,
    alerts: trusted.flatMap(([group, read]) =>
      read.feed.alerts.map((alert) => ({ ...alert, group })),
    ),
  };
  const { tidyAlerts } = NETWORK.realtime;
  const parsed = parseAlerts(tidyAlerts ? tidyAlerts(merged) : merged, {
    language: config.language,
    now,
  });
  const text = (message) => message?.[config.language] ?? message?.en ?? '';
  const status = {
    timestamp: parsed.timestamp,
    lines: parsed.lines.map((line, index) => {
      const { groups: own } = LINES[index];
      const group =
        own.find((id) => reads.get(id).error) ?? own.find((id) => reads.get(id).message);
      if (!group) {
        unknownCauses.delete(line.id);
        return line;
      }
      const { kind, error, message } = reads.get(group);
      const why = `${group} ${kind}`;
      if (unknownCauses.get(line.id)?.why !== why) {
        const cause = message ?? error.userMessage ?? FEED_FAILED_MESSAGE;
        unknownCauses.set(line.id, { why, cause });
      }
      return {
        ...line,
        status: LINE_STATUS.UNKNOWN,
        message: text(unknownCauses.get(line.id).cause),
      };
    }),
  };
  logger.debug(`Lines: ${status.lines.map((line) => `${line.id}=${line.status}`).join(', ')}`);
  return status;
}
