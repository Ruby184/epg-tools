/**
 * A channel whose week is the same every week, as a site: say what is on when,
 * and the grab writes it out for each day it is asked for.
 *
 * For a loop channel, a barker, a station that publishes a fixed weekly
 * schedule and no guide — anything whose listings are a timetable to read off
 * rather than data to fetch. The timetable is code, or what a `request` fetched
 * once a pass, as a basic site's does; the grid is asked about each channel-day
 * once, and about the day before the first for what it wrote past midnight.
 */

import type { StalenessPolicy } from '../cache/types.js';
import { addDays, dayToDate, timeOfDay } from '../core/days.js';
import { errorMessage } from '../core/error.js';
import { ProgrammeBuilder } from '../xmltv/builder.js';
import { XmltvDate, XmltvDateError } from '../xmltv/date.js';
import { xmltvZoneOffset } from '../xmltv/zone.js';
import { LABELS } from './labels.js';
import type {
  GrabberChannel,
  PacedRequest,
  StreamContext,
  StreamedChannelDay,
  StreamSiteConfig,
} from './types.js';

/** One programme of a grid: when it starts, how long it runs, what it is. */
export interface GridSlot {
  /**
   * When it starts, as a time of day on the site's `dayZone` clock: `20:00`,
   * `6:05` or `20:00:30`. Hours past 23 run on into the next day, up to
   * `47:59`, so a night that carries on past midnight can be written on the
   * day it began: `25:30`.
   */
  at: string;
  /**
   * How long it runs, in minutes, up to a day — of time, not of the clock on
   * the wall, so a slot that runs through the night a clock changes ends an
   * hour later or earlier by it.
   */
  minutes: number;
  title: string;
  desc?: string;
  /** Written as `<premiere/>`. */
  premiere?: boolean;
  /** Written as `<previously-shown/>`. */
  rerun?: boolean;
}

/** What a {@link GridSiteOptions.grid} is asked about: one channel-day. */
export interface GridContext<TRaw = undefined, TData = unknown> {
  channel: GrabberChannel<TData>;
  /** The day of the week, as ISO counts it: 1 for Monday through 7 for Sunday. */
  weekday: number;
  /** The day as `YYYY-MM-DD`, for a grid with exceptions — a holiday, a one-off. */
  day: string;
  /** The run's, for a timetable read that should stop when the run does. */
  signal?: AbortSignal;
  /**
   * What {@link GridSiteOptions.request} returned, the same for every
   * channel-day of the pass, as a parse's is — nothing without one.
   */
  payload: TRaw;
}

export interface GridSiteOptions<TRaw = undefined, TData = unknown> extends Omit<
  StreamSiteConfig<TData>,
  'stream' | 'conditionalGet'
> {
  /**
   * Fetch the timetable, for a site that publishes one: a basic site's
   * `request`, called once a pass with what a `'both'`-batched one is given,
   * and before the grid is asked about anything. Its calls through `http` are
   * the site's, paced and counted as `'request'` unless `requestLabel` says
   * otherwise, and its `paced` calls without a label as `'paced'`, as a basic
   * request's are. Failing, it fails every channel-day of the pass, as a
   * request fails what it covered; what is cached stays.
   *
   * Written before `grid`, as a basic site's `request` is before its
   * `parseDay`: TypeScript reads the options in order, and `payload` takes its
   * type from a `request` above it.
   */
  request?(ctx: StreamContext<TData>): Promise<TRaw>;
  /**
   * What is on a channel on a day, in any order — or a promise of it, for a
   * timetable read from a file.
   */
  grid(ctx: GridContext<TRaw, TData>): readonly GridSlot[] | Promise<readonly GridSlot[]>;
}

/**
 * Every entry is stale, however lately it was written — by a run a minute ago,
 * or one whose clock was ahead. Not `refetchAll`, which is `--refresh` and
 * would fetch a cached channel list again too.
 */
const NEVER_FRESH: Partial<StalenessPolicy> = {
  maxAgeDays: Number.NEGATIVE_INFINITY,
  emptyMaxAgeDays: Number.NEGATIVE_INFINITY,
};

/** The longest a slot may run, in seconds: a day. */
const LONGEST = 86_400;

/** A slot as the grid gave it, read once, with the instants it starts and stops at. */
interface Placed {
  slot: GridSlot;
  start: XmltvDate;
  stop: XmltvDate;
}

/** Something placing a day's slots found to say. */
interface Said {
  message: string;
  /** A note — a slot the clock skips, which is no mistake of the grid's — rather than a warning. */
  note: boolean;
  /**
   * Of a slot written past its day's midnight: the next day's to say, as the one
   * that files it — and nobody's, where that day is not written.
   */
  later: boolean;
}

/** A day of one channel, placed — or why the grid could not say what is on it. */
type DayPlaced<TData> = { channel: GrabberChannel<TData>; day: string } & (
  | { placed: Placed[]; later: Said[] }
  | { error: unknown }
);

/**
 * A weekly grid as a site, its timetable fetched as a basic site fetches and
 * read as its `parseDay` reads a `payload`:
 *
 * ```ts
 * defineGridSite({
 *   site: 'tvr.sk',
 *   channels: [{ siteId: 'tvr', xmltvId: 'TVR.sk' }],
 *   ky: { prefix: 'https://www.tvr.sk' },
 *   async request({ http }) {
 *     return parseWeek(await http.get('program').text());
 *   },
 *   grid: ({ weekday, payload }) => payload[weekday] ?? [],
 * });
 * ```
 *
 * `TRaw` first, as on `defineSiteConfig`: what `request` returns, and so
 * `payload`. Everything else is as for a grid without one, below.
 */
export function defineGridSite<TRaw, TData = unknown>(
  options: GridSiteOptions<TRaw, TData> & { request(ctx: StreamContext<TData>): Promise<TRaw> },
): StreamSiteConfig<TData>;
/**
 * A weekly grid as a site.
 *
 * ```ts
 * defineGridSite({
 *   site: 'loop',
 *   channels: [{ siteId: 'promo', xmltvId: 'Promo.sk', name: 'Promo' }],
 *   grid: ({ weekday }) =>
 *     weekday <= 5
 *       ? [{ at: '06:00', minutes: 1080, title: 'Weekday loop' }]
 *       : [{ at: '08:00', minutes: 960, title: 'Weekend loop' }],
 * });
 * ```
 *
 * `TData` alone, as on every other adapter: a channel's `data`, and `payload`
 * nothing. A `TRaw` named with no `request` to give it is refused, rather than
 * typing a `payload` that never comes.
 *
 * A slot's start is read on the site's `dayZone` clock — the run's, unless it
 * names another — and written in the guide's offset, as a parse's `at` reads
 * one. It is filed under the day it starts, as the published-guide adapters
 * file a programme: `25:30` on Friday is Saturday's, which is why the day
 * before the first is asked about too. A slot that cannot be placed is left
 * out and said, once a pass however often the grid gives it; a channel-day the
 * grid throws for, or answers with no list, fails, and the rest are written.
 *
 * Every run writes its whole window afresh — a cache write a channel-day, and
 * an edited grid then shows on the next run rather than as the days cached
 * before go stale. A `staleness` of the site's own replaces that rather than
 * adding to it.
 */
export function defineGridSite<TData = unknown>(
  options: GridSiteOptions<undefined, TData> & { request?: undefined },
): StreamSiteConfig<TData>;
// The form with a request first: a call without one fails it on the missing
// property, before any of its callbacks' parameters are typed from it.
export function defineGridSite<TRaw, TData>(
  options: GridSiteOptions<TRaw, TData>,
): StreamSiteConfig<TData> {
  // `request` taken out with the rest: a stream that kept one would be refused
  // as a site that has not said which shape it is.
  const { grid, request, ...site } = options;

  return {
    ...site,
    // Its fetch is the site's own request, and counted as a basic site's is.
    ...(request === undefined || site.requestLabel !== undefined
      ? {}
      : { requestLabel: LABELS.request }),
    // A copy each, so one site's changed is not every site's.
    staleness: site.staleness ?? { ...NEVER_FRESH },
    async *stream(ctx): AsyncGenerator<StreamedChannelDay<TData>> {
      // Its own copy, taken ahead of `request`, which is handed the context: one
      // that cuts its batches out of `channelDays` would otherwise leave this
      // nothing to go through, and every channel-day cached with nothing on.
      const pairs = ctx.channelDays.map(({ channel, day }) => ({ channel, day }));

      // Ahead of the first ask, and outside what fails one channel-day: what
      // it fetched is every channel-day's, so its failing is the pass's. Raced
      // against the run's signal, as a basic request is, so one that does not
      // listen holds no cancelled run up.
      const payload = (
        request === undefined
          ? undefined
          : await untilAborted(request({ ...ctx, paced: pacedAsARequest(ctx.paced) }), ctx.signal)
      ) as TRaw;

      /** The grid's answer for one channel-day, which must be a list. */
      const answer = async (channel: GrabberChannel<TData>, day: string): Promise<unknown[]> => {
        const slots: unknown = await untilAborted(
          Promise.resolve(
            grid({
              channel,
              weekday: dayToDate(day).getUTCDay() || 7,
              day,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
              payload,
            }),
          ),
          ctx.signal,
        );

        if (!Array.isArray(slots)) {
          throw new TypeError(
            `the grid answered ${slots === null ? 'null' : typeof slots}, not a list of slots`,
          );
        }

        return slots;
      };

      // Each day's midnight on the site's clock, worked out once a pass: every
      // channel's days ask for the same few.
      const midnights = new Map<string, number>();

      const midnight = (day: string): number => {
        let at = midnights.get(day);

        if (at === undefined) {
          at = ctx.at('00:00', day).getTime();
          midnights.set(day, at);
        }

        return at;
      };

      // What has been said this pass, by its words, so a bad slot the grid
      // gives every day — written inside it or not — is said once.
      const said = new Set<string>();

      const speak = (channel: GrabberChannel<TData>, day: string, items: readonly Said[]) => {
        for (const item of items) {
          if (!said.has(item.message)) {
            said.add(item.message);

            const line = `${channel.xmltvId} ${day}: ${item.message}`;

            if (item.note) {
              ctx.log(line);
            } else {
              ctx.warn(line);
            }
          }
        }
      };

      // The day placed last, which is the day before the next one asked for
      // when a channel's days come in order — so each is asked about once.
      let last: DayPlaced<TData> | undefined;

      /** The day before, for what it wrote past its midnight: the one placed last, or asked. */
      const dayBefore = async (
        channel: GrabberChannel<TData>,
        day: string,
      ): Promise<DayPlaced<TData>> => {
        const before = addDays(day, -1);

        if (last?.channel === channel && last.day === before) {
          return last;
        }

        let slots: unknown[];

        try {
          slots = await answer(channel, before);
        } catch (error) {
          ctx.signal?.throwIfAborted();

          return { channel, day: before, error: failure(error) };
        }

        // What is wrong with that day's own slots is that day's to say, if it is
        // one written: only what it files into this one is said here.
        const { placed, said: found } = placing(slots, before, ctx, midnight);

        return { channel, day: before, placed, later: found.filter((item) => item.later) };
      };

      for (const { channel, day } of pairs) {
        // Between channel-days, as a grid that throws for each would otherwise
        // go on being asked after the run is called off.
        ctx.signal?.throwIfAborted();

        let slots: unknown[];

        try {
          slots = await answer(channel, day);
        } catch (error) {
          // A cancel is the run's to say, not this channel-day's failure.
          ctx.signal?.throwIfAborted();
          last = { channel, day, error: failure(error) };

          // Failed alone, as a parse that throws fails its channel-day.
          yield { channel, day, error: failure(error) };
          continue;
        }

        const own = placing(slots, day, ctx, midnight);
        const earlier = await dayBefore(channel, day);
        let early: Placed[] = [];

        if ('error' in earlier) {
          // This day may be short of its first hours, which is said — as a note,
          // since a grid kept for the window's dates alone has nothing to say
          // about the day before it, and a day it failed is said already.
          speak(channel, day, [
            {
              message: `nothing of ${earlier.day}'s past its midnight, as the grid could not say what is on it: ${errorMessage(earlier.error)}`,
              note: true,
              later: false,
            },
          ]);
        } else {
          early = earlier.placed;
          speak(channel, earlier.day, earlier.later);
        }

        speak(
          channel,
          day,
          own.said.filter((item) => !item.later),
        );
        last = { channel, day, placed: own.placed, later: own.said.filter((item) => item.later) };

        const from = midnight(day);
        const to = midnight(addDays(day, 1));
        const warn = (message: string) =>
          speak(channel, day, [{ message, note: false, later: false }]);
        const programmes: ProgrammeBuilder[] = [];

        for (const placed of [...early, ...own.placed]) {
          const start = placed.start.getTime();

          if (start >= from && start < to) {
            programmes.push(programmeOf(placed, channel, ctx.timeZone, warn));
          }
        }

        yield { channel, day, programmes };
      }
    },
  };
}

/**
 * What the grid threw, as a channel-day fails with it — something, where it
 * threw `undefined`, which would say nothing and read as no error at all.
 */
function failure(error: unknown): NonNullable<unknown> | null {
  return error === undefined
    ? new TypeError('the grid failed, and threw nothing to say why')
    : error;
}

/**
 * A stream's `paced`, counting what it is not told the label of as a basic
 * request's `paced` does — `'paced'` — rather than under the site's
 * `requestLabel`. Options that are no object are handed on as they are, for the
 * check every `paced` makes to refuse.
 */
function pacedAsARequest(paced: PacedRequest): PacedRequest {
  return (task, options) =>
    paced(
      task,
      options === undefined
        ? { label: LABELS.paced }
        : typeof options === 'object' && options !== null && !Array.isArray(options)
          ? // Only one not given: a `null` is a label that is none, for the check
            // to refuse as a basic request's does.
            { ...options, label: options.label === undefined ? LABELS.paced : options.label }
          : options,
    );
}

/**
 * `promise`, or the reason `signal` aborts with, whichever comes first — and
 * nothing left listening to the signal once one has.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return promise;
  }

  if (signal.aborted) {
    // Run on off the books: what it comes to is nobody's to hear.
    promise.catch(() => undefined);

    return Promise.reject(signal.reason);
  }

  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  const aborted = (): void => reject(signal.reason);

  signal.addEventListener('abort', aborted, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));

  return raced;
}

/**
 * One day's slots, placed — those that can be — and what there is to say about
 * the rest.
 */
function placing(
  slots: readonly unknown[],
  day: string,
  zones: Pick<StreamContext, 'at' | 'dayZone' | 'timeZone'>,
  midnight: (day: string) => number,
): { placed: Placed[]; said: Said[] } {
  // Where every slot of the day must have started by: the end of the next day.
  const latest = midnight(addDays(day, 2));
  const placed: Placed[] = [];
  const said: Said[] = [];

  for (const slot of slots) {
    const given = read(slot);

    if (typeof given === 'string') {
      said.push({ message: given, note: false, later: false });
      continue;
    }

    // Read once: for whether it is written past midnight, and so said by the
    // day that files it, and for the clock's check below.
    const time = typeof given.at === 'string' ? timeOfDay(given.at) : undefined;
    const later = time !== undefined && time.hours >= 24 && time.hours < 48;
    const say = (message: string, note = false) => said.push({ message, note, later });
    const problem = problemWith(given);

    if (problem !== undefined) {
      say(problem);
      continue;
    }

    const valid = given as GridSlot;

    if (typeof given.at !== 'string') {
      say(`"${valid.title}" left out: its at, ${shown(given.at)}, is no time of day`);
      continue;
    }

    let start: XmltvDate;

    try {
      start = zones.at(given.at, day);
    } catch (error) {
      if (!(error instanceof XmltvDateError)) throw error;

      say(`"${valid.title}" left out, at "${error.value}": ${error.reason}`);
      continue;
    }

    if (start.getTime() >= latest) {
      say(`"${valid.title}" left out: at "${given.at}", it starts after the next day`);
      continue;
    }

    // A time the clock skips, the night it goes forward, is read as the hour
    // after — where it would start with that hour's own slot, and the guide
    // would make one programme of the two. Not a mistake of the grid's, so a
    // note rather than a warning.
    const wall = new Date(start.getTime() + xmltvZoneOffset(zones.dayZone, start) * 60_000);

    if (
      time !== undefined &&
      (wall.getUTCHours() !== time.hours % 24 || wall.getUTCMinutes() !== time.minutes)
    ) {
      say(
        `"${valid.title}" left out: the clock skips "${given.at}" on ${addDays(day, Math.floor(time.hours / 24))}`,
        true,
      );
      continue;
    }

    const optional = optionalProblems(given, valid.title);

    if (optional !== undefined) {
      say(optional);
    }

    // To the second, which is as fine as XMLTV writes a time.
    const seconds = Math.round(valid.minutes * 60);
    // In the run's zone, as the programme's start is, and as precise as the
    // start, which whole minutes on from it keep.
    const stop = XmltvDate.from(
      new Date(start.getTime() + seconds * 1000),
      seconds % 60 === 0 ? { precision: start.precision } : undefined,
    ).inZone(zones.timeZone);

    placed.push({ slot: valid, start, stop });
  }

  return { placed, said };
}

/**
 * A slot's fields, read once into an object of this file's own — so nothing it
 * holds is read twice, and a getter that throws does so here — or why it cannot
 * be read.
 */
function read(slot: unknown): Partial<Record<keyof GridSlot, unknown>> | string {
  if (typeof slot !== 'object' || slot === null) {
    return `left out ${shown(slot)}, which is no slot`;
  }

  try {
    const given = slot as Partial<Record<keyof GridSlot, unknown>>;

    return {
      at: given.at,
      minutes: given.minutes,
      title: given.title,
      desc: given.desc,
      premiere: given.premiere,
      rerun: given.rerun,
    };
  } catch (error) {
    return `left out a slot that cannot be read: ${errorMessage(error)}`;
  }
}

/** Why a slot cannot be placed before its time is read, or nothing. */
function problemWith(given: Partial<Record<keyof GridSlot, unknown>>): string | undefined {
  if (typeof given.title !== 'string' || given.title.trim() === '') {
    return `a slot at ${shown(given.at)} left out: it has no title`;
  }

  if (typeof given.minutes !== 'number') {
    return `"${given.title}" left out: its minutes, ${shown(given.minutes)}, are no number`;
  }

  // NaN fails the comparisons too, and a length that rounds to no second is none.
  const seconds = Math.round(given.minutes * 60);

  if (!(seconds >= 1 && seconds <= LONGEST)) {
    return `"${given.title}" left out: it runs ${String(given.minutes)} minutes, where a slot runs more than none and a day at most`;
  }

  return undefined;
}

/** What is wrong with a placed slot's optional fields, each left off the programme. */
function optionalProblems(
  given: Partial<Record<keyof GridSlot, unknown>>,
  title: string,
): string | undefined {
  const wrong: string[] = [];

  // `null` is a field a timetable read from JSON leaves empty: none, not wrong.
  if (given.desc != null && typeof given.desc !== 'string') {
    wrong.push(`desc, ${shown(given.desc)}, which is no text`);
  }

  for (const field of ['premiere', 'rerun'] as const) {
    if (given[field] != null && typeof given[field] !== 'boolean') {
      wrong.push(`${field}, ${shown(given[field])}, which is neither true nor false`);
    }
  }

  return wrong.length === 0
    ? undefined
    : `"${title}" written without its ${wrong.join('; and its ')}`;
}

/**
 * A value as a warning shows it: a string quoted, so `"90"` reads as text, and
 * one that will not be made a string — an object with no prototype — said so.
 */
function shown(value: unknown): string {
  if (typeof value === 'string') {
    return `"${value}"`;
  }

  try {
    return String(value);
  } catch {
    return '[something that cannot be read]';
  }
}

/** A placed slot as a programme of the channel. */
function programmeOf(
  placed: Placed,
  channel: GrabberChannel,
  timeZone: string,
  warn: (message: string) => void,
): ProgrammeBuilder {
  const programme = new ProgrammeBuilder({
    channel: channel.xmltvId,
    start: placed.start,
    stop: placed.stop,
    title: placed.slot.title,
    ...(channel.lang === undefined ? {} : { lang: channel.lang }),
    timeZone,
    warn,
  });

  // A blank one is none, as a timetable written by hand leaves it.
  if (typeof placed.slot.desc === 'string' && placed.slot.desc.trim() !== '') {
    programme.desc(placed.slot.desc);
  }

  if (placed.slot.premiere === true) programme.premiere();
  if (placed.slot.rerun === true) programme.previouslyShown({});

  return programme;
}
