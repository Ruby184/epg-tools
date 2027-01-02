/**
 * When a server should grab next.
 *
 * One type reaches {@link EpgServeConfig.grab}: a function that says when the
 * next run is due. Everything else is a factory returning one — the shape
 * `channelsFromM3u` and `channelsFromChannelsXml` already have, where the field
 * takes a function and the convenient ways of building one are named helpers
 * rather than extra accepted types.
 *
 * That is also how a cron expression gets in without this package carrying a
 * cron parser: the next timestamp is exactly what a cron library already hands
 * out.
 *
 * ```ts
 * import { CronExpressionParser } from 'cron-parser';
 *
 * serve: {
 *   grab: ({ from }) =>
 *     CronExpressionParser.parse('0 4 * * *', { currentDate: from }).next().toDate(),
 * }
 * ```
 */

import { addDays, dayIn, diffDays, resolveTimeZone, timeOfDay, wallTimeIn } from '../core/days.js';
import { GrabberError } from '../core/error.js';

/**
 * What the cache holds for the window this server serves.
 *
 * The thing a schedule cannot find out for itself: the cache *file* exists from
 * the moment the server opens it, so "is there anything to serve?" is not a
 * question that can be answered from outside by looking.
 */
export interface GuideCached {
  /** Channel-days the cache holds for the window, `0` with nothing of it cached. */
  present: number;
  /** How many it would hold if every site had answered for every day. */
  expected: number;
  /**
   * The newest `grabbedAt` among them and those of the day before the window, or
   * `undefined` with nothing of the window cached.
   */
  grabbedAt?: Date;
}

/** What a schedule is asked with. See {@link NextGrab}. */
export interface GrabScheduleContext {
  /**
   * The moment to schedule from: when the server started, when the last grab
   * finished or, after the schedule failed, when it is asked again.
   */
  from: Date;
  /**
   * How many grabs this server has already finished — `0` while it is starting
   * up.
   *
   * Passed rather than left to the schedule to remember, so one schedule can be
   * handed to two servers without the first consuming it.
   */
  runs: number;
  /**
   * What is cached, swept now.
   *
   * A function rather than a value because answering costs something: every
   * site's channel list has to be resolved before the grid can be counted, and
   * a schedule that does not care should not pay for it. The answer is the
   * server's own snapshot, so asking again in the same breath costs nothing.
   */
  cached(): Promise<GuideCached>;
  /**
   * The zone the server's days are on — its `timeZone` — for a schedule that
   * reads a time of day. Absent where none was given.
   */
  timeZone?: string;
}

/**
 * When the next grab is due.
 *
 * Called once when the server starts and again after each grab finishes —
 * after, not before, so a grab that overruns its own interval cannot queue
 * another behind itself.
 *
 * Return the time the next run should happen, as a `Date` or an epoch
 * millisecond count. A time at or before `from` runs as soon as possible, which
 * is how a schedule asks to run at startup. Return `undefined` to stop
 * scheduling: nothing further is planned and the server carries on serving. A
 * promise is awaited, so a schedule may ask {@link GrabScheduleContext.cached}
 * what there is to serve before it decides.
 *
 * A schedule that throws, or answers with something that is not a time, is
 * reported as `serve:grabFailed` and asked again a minute later.
 */
export type NextGrab = (
  context: GrabScheduleContext,
) => Date | number | undefined | Promise<Date | number | undefined>;

/** How a {@link grabEvery} schedule is anchored. See {@link grabEvery}. */
export interface GrabEveryOptions {
  /**
   * A wall-clock time of day to line the interval up with, as `HH:MM` on the
   * clock of {@link timeZone}.
   *
   * Without one the interval is measured from startup and from each grab's
   * finish, and the **first run is at startup** — which is what "every six
   * hours" means for something long running, and what stops a fresh deployment
   * serving an empty cache until the first interval elapses.
   *
   * With one, startup is not a run: naming a time is saying when you want it.
   * Except with nothing cached — see {@link whenEmpty}.
   */
  at?: string;
  /**
   * Grab at startup anyway when there is nothing to serve. On by default, and
   * only relevant with {@link at}.
   *
   * A fresh deployment at three in the afternoon of a server that grabs at four
   * in the morning serves nothing at all for thirteen hours, which is nobody's
   * idea of "nightly at four". And it cannot duplicate work: the condition for
   * running early is that the cache is empty.
   *
   * Only before the first grab. A cache still empty after one has *failed*, and
   * how soon to try again is a retry policy rather than a schedule.
   */
  whenEmpty?: boolean;
  /**
   * The zone {@link at} is read in — an IANA name such as
   * `'Europe/Bratislava'`. Defaults to the server's own `timeZone`, so a
   * config that says it once has its grabs at that zone's half past midnight,
   * and to the process's local time where neither says.
   */
  timeZone?: string;
}

/** A duration, as digits and an optional unit. */
const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/;

const DAY_MS = 86_400_000;

/** What intervals longer than a day are counted from, so that `7d` is every Monday. */
const MONDAY = '1970-01-05';

const UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: DAY_MS,
};

/**
 * A duration as milliseconds: a number of them, or a string with a unit —
 * `'500ms'`, `'90s'`, `'30m'`, `'6h'`, `'1d'`.
 *
 * One resolver behind both doors, as `resolveAllowance` is for `allowMissing`:
 * the config field and the command-line flag mean the same thing because the
 * same function reads them, and a bad value is refused where it was written
 * rather than on the night it would first have mattered.
 */
export function resolveInterval(interval: number | string, label: string): number {
  const raw = typeof interval === 'number' ? String(interval) : interval.trim();
  const match = DURATION.exec(raw);
  const value = Number(match?.[1]) * (UNITS[match?.[2] ?? 'ms'] ?? 1);

  if (match === null || !Number.isFinite(value) || value <= 0) {
    throw new GrabberError(
      `Invalid ${label} value: ${String(interval)} (expected a duration like 6h, 30m or 1d, or a number of milliseconds)`,
    );
  }

  return value;
}

/**
 * Minutes past midnight for `HH:MM`, or a thrown explanation.
 *
 * Exported for the same reason {@link resolveInterval} is: `--grab-at` reads a
 * value this file defines the meaning of, and a flag that read it a second way
 * would be free to disagree.
 */
export function resolveTimeOfDay(at: string, label: string): number {
  // A listing's `25:30` runs on into the next morning; a schedule's time is a
  // time on the clock, to the minute.
  const time = timeOfDay(at);

  if (time === undefined || time.hours > 23 || time.seconds !== undefined) {
    throw new GrabberError(`Invalid ${label} value: ${at} (expected a time of day like 04:00)`);
  }

  return time.hours * 60 + time.minutes;
}

/**
 * Grab on a fixed interval, optionally lined up with a time of day.
 *
 * ```ts
 * import { grabEvery } from 'epg-tools/serve';
 *
 * serve: {
 *   grab: grabEvery('6h', { at: '04:00' }),  // 04:00, 10:00, 16:00, 22:00
 *   // grabEvery('1d', { at: '04:00' })      // nightly at four
 *   // grabEvery('6h')                       // at startup, then every six hours
 * }
 * ```
 *
 * An interval alone drifts — restart at three in the afternoon and that is when
 * you grab from then on, which is wrong when a source publishes overnight. A
 * time of day alone can only mean once a day. Together they step through the day
 * from that time and start over at it: `7h` from 04:00 is 04:00, 11:00, 18:00 and
 * 01:00, then 04:00 again. With a time of day, an interval longer than a day
 * starts over every so many days instead, counted from Monday 5 January 1970:
 * `2d` is every other day and `7d` every Monday, whenever the server was started.
 *
 * The anchor is a wall-clock time rather than a fixed instant, so a daily
 * schedule keeps its hour across a daylight-saving change instead of sliding by
 * one.
 */
export function grabEvery(interval: number | string, options: GrabEveryOptions = {}): NextGrab {
  // Both read now rather than on the first tick: a schedule that cannot work is
  // worth refusing while somebody is still looking at the config.
  const every = resolveInterval(interval, 'grab.every');
  const at = options.at === undefined ? undefined : resolveTimeOfDay(options.at, 'grab.at');
  const whenEmpty = options.whenEmpty ?? true;
  /** How many days apart its steps start over at `at`. */
  const days = Math.ceil(every / DAY_MS);
  // Only one given here is checked here: left out, it is the server's, which
  // the server has checked already.
  const zone =
    options.timeZone === undefined ? undefined : resolveTimeZone(options.timeZone, 'grab.timeZone');

  return async ({ from, runs, cached, timeZone: serverZone }) => {
    if (at === undefined) {
      // Unanchored: at startup, now — and after that, spaced from each finish,
      // which drifts by however long a grab takes but can never pile up.
      return runs === 0 ? from : from.getTime() + every;
    }

    // Asked on the one tick where the answer can change anything, and after
    // the unanchored branch, which runs at startup regardless and would be
    // paying for a sweep to learn nothing.
    if (runs === 0 && whenEmpty && (await cached()).present === 0) {
      return from;
    }

    // The last day the steps started over on. Each time is asked of the zone
    // rather than added up, since a night the clocks change is not 24 hours
    // long, and the days are counted from a fixed one, since a restart or a grab
    // that ends past midnight would move any other.
    const timeZone = zone ?? serverZone;
    const anchorOn = (day: string) => wallTimeIn(day, timeZone, at);
    const now = from.getTime();
    let last = dayIn(from, timeZone);

    while (anchorOn(last) > now || diffDays(last, MONDAY) % days !== 0) {
      last = addDays(last, -1);
    }

    const next = anchorOn(addDays(last, days));

    // Whole days have no step between, and one counted in hours would come an
    // hour before `next` as the clocks go back.
    if (every % DAY_MS === 0) {
      return next;
    }

    // `+ 1` rather than a ceiling because landing exactly on a step means that
    // one has just been served.
    const step = anchorOn(last) + (Math.floor((now - anchorOn(last)) / every) + 1) * every;

    return Math.min(step, next);
  };
}
