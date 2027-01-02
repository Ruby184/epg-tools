/**
 * One site's turn in a run: work out what is missing, ask the source for it, and
 * put what comes back in the cache.
 *
 * A class rather than a closure because of how much of it is shared — the site's
 * queue and client, its settings, its state, the run's counters — and how many
 * steps share it. What each step is for is in its own doc; how the four queues
 * fit together is the thing to know first:
 *
 * - **`requests`** (per site, from its {@link SiteSession}) paces the source. A task in it
 *   is one call's turn at the source and nothing else: every call through the
 *   site's `http` waits for one, wherever it is made, and a `paced` task holds
 *   one for all of its calls. A request, a parse or a pass holds none while its
 *   own code runs, which is what lets each of them make calls of its own.
 * - **`pipelines`** (per site) bounds how many responses this site has in hand
 *   at once: fetched, and not yet written.
 * - **`localWork`** (per run) bounds what never leaves the machine — the
 *   staleness sweep, and parsing a channel-day and writing it. A parse waiting
 *   on a request of its own is not that, and gives its slot up meanwhile.
 * - **`sites`** (per run, in {@link grab}) is how many sites go at once.
 */

import type { KyInstance } from 'ky';
import PQueue from 'p-queue';
import { isStale } from '../cache/main.js';
import type { CacheStore } from '../cache/types.js';
import { count } from '../core/count.js';
import { errorMessage } from '../core/error.js';
import { noCounts, type Emit, type GrabCounts } from '../core/events.js';
import { ProgrammeBuilder } from '../xmltv/builder.js';
import { XmltvDate } from '../xmltv/date.js';
import type { XmltvProgramme } from '../xmltv/types.js';
import { resolveChannels } from './channels.js';
import type { SiteClock, TimeSink } from './clock.js';
import {
  parseContext,
  requestContext,
  streamContext,
  type ContextDeps,
  type PacedDeps,
} from './context.js';
import { LocalSlot } from './local-slot.js';
import { planRequests, type Pair, type Request } from './planner.js';
import { holdingNothing, Memory, type Away } from './remember.js';
import {
  forget,
  isUnchanged,
  pruneValidators,
  revalidation,
  unrevalidated,
  type Revalidation,
  type Validator,
} from './revalidate.js';
import { LABELS } from './labels.js';
import {
  openSession,
  siteDone,
  type Caller,
  type RequestSink,
  type SiteSession,
} from './session.js';
import { received, resolveSite, type ResolvedSite } from './site.js';
import { StateKey, TrackedMap, type SiteStateHandle } from './state.js';
import type {
  AnySiteConfig,
  BaseRequestContext,
  BatchingOption,
  GrabberChannel,
  GrabOptions,
  ParsedProgramme,
  SiteConfig,
  SiteState,
  StreamSiteConfig,
} from './types.js';

/** Queue one task on `queue`, cancellable with the run — see {@link grab}. */
export type Enqueue = <T>(
  queue: PQueue,
  task: (options: { signal?: AbortSignal | undefined }) => Promise<T>,
  options?: { priority?: number },
) => Promise<T>;

/** What the run lends each of its sites. */
export interface Run {
  /**
   * The two run-level values a site may fall back to, and no others.
   *
   * Named rather than the whole `GrabOptions`: everything else a site needs off
   * the run is resolved below, and carrying both was two ways to read one value.
   */
  defaults: Pick<GrabOptions, 'days' | 'staleness'>;
  cache: CacheStore;
  /** The reference for staleness, settled once for the whole run. */
  now: Date;
  /** What every entry this run writes is stamped with. */
  grabbedAt: string;
  /** First day of the window. */
  startDay: string;
  /** Say what happened, for whoever is listening — see `core/events.ts`. */
  emit: Emit;
  signal?: AbortSignal | undefined;
  /** The zone whose calendar says which day is today — see `GrabOptions.timeZone`. */
  timeZone: string;
  /** The run-wide queue for work that never leaves the machine. */
  localWork: PQueue;
  enqueue: Enqueue;
  /**
   * What the run has counted so far — a site adds to it as it goes, and one in
   * a thread of its own as its turn ends, from the memory it counted in.
   */
  tally: GrabCounts;
  /**
   * Told of each request as it is done, for `grab:done`'s `requestsBy` — as
   * {@link tally} is told of each count, so a site that never says `site:done`
   * has still said what it asked.
   */
  requested: RequestSink;
  /**
   * Told of the site's time as it is spent — see `site:done`'s `msBy`. A site
   * in a thread's into the memory both threads see, so one whose thread dies
   * has said where its time went. Said, every run, if only as `undefined`: a
   * site on this thread's is read off its own clock as its turn ends, and has
   * nothing to keep as it goes — which costs its clock nothing.
   */
  spent: TimeSink | undefined;
}

/** The dates of an object a parse handed back, as a site written in JavaScript may have left them. */
interface LooseDates {
  start?: unknown;
  stop?: unknown;
  pdcStart?: unknown;
  vpsStart?: unknown;
  date?: unknown;
  previouslyShown?: { start?: unknown } | null;
}

/** Whether an object's date is what its type says: an `XmltvDate`, or none. */
function isModelDate(value: unknown): boolean {
  return value === undefined || value instanceof XmltvDate;
}

/**
 * An object's date as the model has it. A plain `Date` — an instant and nothing
 * about how to write it — is made one, in `zone`, as `ctx.programme` makes one,
 * and `null` is none, as JSON says it. Throws for what is no date.
 */
function modelDate(value: unknown, zone?: string): XmltvDate | undefined {
  if (value === undefined || value === null || value instanceof XmltvDate) {
    return value ?? undefined;
  }

  if (!(value instanceof Date)) {
    throw new TypeError(`expected an XmltvDate (got ${received(value)})`);
  }

  const date = XmltvDate.from(value);

  return zone === undefined ? date : date.inZone(zone);
}

/**
 * A parse may hand back either form; the cache only knows the object.
 *
 * An object's dates are XmltvDates by its type, which a site written in
 * JavaScript is not held to: they are read as {@link modelDate} reads them, and
 * one that is no date is left out and said, as `ctx.programme` does with a field
 * it cannot use. Kept, it would make an entry that never reads. The object is
 * copied only where there is one to read.
 */
function builtProgramme(
  entry: ParsedProgramme,
  timeZone: string,
  leaveOff: (kind: string, message: string) => void,
): XmltvProgramme {
  if (entry instanceof ProgrammeBuilder) {
    return entry.build();
  }

  // An entry may be nothing at all: an item the site's `map` stepped over. It is
  // left out with those that have no start.
  const { start, stop, pdcStart, vpsStart, date, previouslyShown } = (entry ?? {}) as LooseDates;

  if (
    isModelDate(start) &&
    isModelDate(stop) &&
    isModelDate(pdcStart) &&
    isModelDate(vpsStart) &&
    isModelDate(date) &&
    isModelDate(previouslyShown?.start)
  ) {
    return entry;
  }

  const read = (field: string, value: unknown, zone?: string): XmltvDate | undefined => {
    try {
      return modelDate(value, zone);
    } catch (error) {
      // Without its start a programme is left out whole, and counted there.
      if (field !== 'start') {
        const message = `${field}: ${errorMessage(error)}`;
        // The message names a date out of range, and each is another date: one
        // mistake all the same.
        const named = value instanceof Date && !Number.isNaN(value.getTime());

        leaveOff(named ? field : message, message);
      }

      return undefined;
    }
  };

  return {
    ...entry,
    start: read('start', start, timeZone),
    stop: read('stop', stop, timeZone),
    pdcStart: read('pdc-start', pdcStart, timeZone),
    vpsStart: read('vps-start', vpsStart, timeZone),
    // In no zone, a `<date>` having no offset to write.
    date: read('date', date),
    ...(previouslyShown
      ? {
          previouslyShown: {
            ...previouslyShown,
            start: read('previously-shown start', previouslyShown.start, timeZone),
          },
        }
      : {}),
  } as XmltvProgramme;
}

/**
 * What a parse handed back for one channel-day, as the cache keeps it — and so
 * what `epg try` shows: each programme built, on the channel it was asked for,
 * in the order they start.
 *
 * A programme with no time it starts at is no listing, and no codec writes one
 * it can read back: kept, it would make the entry one that never reads, removed
 * and grabbed again by every run.
 */
export function keptProgrammes(
  parsed: Iterable<ParsedProgramme>,
  channel: string,
  timeZone: string,
  warn: (message: string) => void,
): XmltvProgramme[] {
  const kept: XmltvProgramme[] = [];
  // What was left off, by kind, and off how many: a date a source gets wrong it
  // mostly gets wrong throughout, which a line for each programme would say all
  // day long.
  const leftOff = new Map<string, { messages: Set<string>; programmes: number }>();
  const leaveOff = (kind: string, message: string): void => {
    const off = leftOff.get(kind) ?? { messages: new Set(), programmes: 0 };

    off.messages.add(message);
    off.programmes++;
    leftOff.set(kind, off);
  };
  let undated = 0;

  for (const entry of parsed) {
    const programme = { ...builtProgramme(entry, timeZone, leaveOff), channel };

    if (programme.start instanceof XmltvDate) {
      kept.push(programme);
    } else {
      undated++;
    }
  }

  for (const { messages, programmes } of leftOff.values()) {
    const [first] = messages;
    const others = messages.size > 1 ? 'it and others like it ' : '';

    warn(`${first} — ${others}left out of ${count(programmes, 'programme')}`);
  }

  if (undated > 0) {
    warn(`${count(undated, 'programme')} without a valid start left out`);
  }

  return kept.sort((a, b) => a.start.getTime() - b.start.getTime());
}

export class SiteRun {
  readonly #run: Run;
  readonly #config: AnySiteConfig;

  /**
   * Which shape this site is, with the config narrowed to match.
   *
   * Kept as the one object `resolveSite` handed back rather than picked apart,
   * because that is what carries the narrowing: reading `isStreaming` off it
   * tells the compiler what `config` is, so neither pipeline can be given the
   * wrong kind and neither has to assert what it was given.
   */
  readonly #resolved: ResolvedSite;

  /** This site's name, which every log line and cache key starts with. */
  readonly #site: string;

  /**
   * What a site says, as its contexts are handed it.
   *
   * Two closures for the site rather than two per context: a request context is
   * built per request and a parse context per channel-day, so a 500-channel
   * fortnight was building fourteen thousand of these to hand out.
   */
  readonly #says: Pick<BaseRequestContext, 'log' | 'warn'>;

  /**
   * The site's queue, client and state for this run — handed over by a run that
   * fetched the site's list before the grab, and opened here otherwise.
   */
  readonly #session: SiteSession;

  /** The site's own client, each call through it paced — see {@link SiteSession.http}. */
  readonly #http: KyInstance;

  /** One planned request each, start to finish. */
  readonly #pipelines: PQueue;

  /** What this site remembers between runs. */
  readonly #state: SiteStateHandle;

  /**
   * The channel-days this run has already written, so a second lot of
   * programmes for one of them is added rather than put in its place.
   *
   * Only a stream can do that — a request's channel-days are parsed once each —
   * and a document that is not grouped by channel is where it happens: the split
   * flushes what it has when the channel changes, and finds the channel again
   * later.
   */
  readonly #written = new Set<string>();

  /**
   * Writes in flight, by channel-day, so two for one entry cannot overlap.
   *
   * The append path is a read-modify-write — read what is there, concatenate,
   * write it back — and `localWork` runs sixteen tasks at once. Two emissions of
   * one channel-day landing together would have the second read before the
   * first's write landed and then overwrite it: programmes lost, silently, in
   * the cache. Which is reachable through the documented `stream` contract,
   * since saying a channel-day twice is what append-on-repeat is *for*.
   *
   * A chain per id rather than a lock over all of them: nothing waits except
   * another write for the same channel-day, and the map holds only what is in
   * flight rather than growing with the guide.
   */
  readonly #writing = new Map<string, Promise<void>>();

  /** Whether this site asked to be told when nothing has changed. */
  readonly #revalidates: boolean;

  /**
   * What this site came to, beside what the run came to.
   *
   * Both, rather than a diff of the run's at either end: sites go at once, so
   * the run's counters move under this one and nothing could be attributed
   * afterwards. Five numbers per site, and the site is the unit a reader
   * actually wants — "which of my six sources is the one that failed" has no
   * answer in a single total.
   */
  /** When this site's turn began, for the wall clock the session's two are not. */
  #began = 0;
  /**
   * How long its list took to settle, where a session the run settled it
   * through was handed on: its turn too, though before this one began.
   */
  readonly #settledMs: number;

  readonly #counts = noCounts();

  /** Filled in by {@link run}, since each of them has to be waited for. */
  #siteState: SiteState = new Map();
  /** What the site remembers between runs — opened the first time it asks. */
  readonly #memory: Memory;
  #validators: TrackedMap<Validator> = new TrackedMap();
  #channels: GrabberChannel[] = [];

  constructor(config: AnySiteConfig, run: Run, session?: SiteSession) {
    // Before its queue exists, let alone a request: a site that cannot be
    // resolved is one nothing else here can be asked about.
    const resolved = resolveSite(config, run.defaults, run.startDay, run.timeZone, run.now);

    this.#run = run;
    this.#config = config;
    this.#resolved = resolved;
    this.#site = resolved.site;
    this.#revalidates = config.conditionalGet === true;
    this.#says = {
      // A site may log at every step, with fields of its own: nothing made of
      // it where nobody reads it — nor, from a thread, sent.
      log: (message, data) => {
        if (run.emit.hears.has('site:note')) {
          run.emit({ type: 'site:note', site: resolved.site, message, ...(data ? { data } : {}) });
        }
      },
      warn: (message, data) =>
        run.emit({ type: 'site:warning', site: resolved.site, message, ...(data ? { data } : {}) }),
    };

    // The queue and the client together: the signal rides on the instance, so
    // every call a site makes through it is abortable without the site having to
    // pass it on, and a slow-down the client meets stops the queue.
    //
    // A task of the queue is one request to the source and nothing else — not
    // the work its response is for. That is what its `concurrency`, `rateLimit`
    // and backoff are about, and keeping it to that is what lets a `parseDay` ask
    // for a request of its own.
    this.#settledMs = session?.spanMs ?? 0;
    this.#session =
      session ??
      openSession(config, run.cache, {
        ...(run.signal ? { signal: run.signal } : {}),
        emit: run.emit,
        counted: run.requested,
        spent: run.spent,
      });
    this.#http = this.#session.http;
    this.#state = this.#session.state;
    this.#memory = new Memory(this.#state, this.#site, run.now, {
      refresh: this.#resolved.staleness.refetchAll,
      warn: this.#says.warn,
      holding: this.#session.holding,
      ahead: this.#session.ahead,
    });

    /**
     * What this bounds is how many responses the site has in hand at once:
     * fetched, and not yet parsed and written.
     *
     * The request queue used to bound that on its own, by holding a slot until
     * the response's channel-days were written — which is also what made a
     * request from inside `parseDay` impossible: the parse would have waited for
     * the slot its own response had arrived through. So that slot now covers the
     * fetch alone, and what a site may hold in memory is said here instead, where
     * it is not also what paces the source. The same number either way, so a site
     * keeps the footprint it had: one response per unit of concurrency, however
     * wide a response is.
     *
     * Its tasks are the only ones here added without a signal, deliberately.
     * p-queue drops a *waiting* task on abort but only rejects a *running* one's
     * promise — the task itself carries on, off the books, so the queue reports
     * idle with work still in it and a summary can be read before the work that
     * belongs in it has finished. A task with no signal is never abandoned, which
     * makes reaching idle mean what it says; cancelling is then the pipeline's own
     * business, where it can say what a dropped channel-day amounts to.
     */
    this.#pipelines = new PQueue({ concurrency: Math.max(1, config.concurrency ?? 1) });
  }

  /**
   * One request's worth of this site's queue, counted and timed as it goes —
   * see {@link SiteSession.send}.
   *
   * The queue is the one place every request passes through — the channel list,
   * whatever a request, a parse or a pass asks for through `ctx.paced`, and
   * every call through the site's client, which {@link SiteSession.http}
   * counts the same way. Counting the `request:started` events instead would
   * miss all but the first and report a streamed site as having made one
   * request for a document it fetched a hundred times.
   */
  #sending<T>(
    task: (options: { signal?: AbortSignal | undefined }) => Promise<T>,
    options: { label: string; priority?: number },
  ): Promise<T> {
    return this.#session.send(task, options);
  }

  /** Count one channel-day, for this site and for the run it is part of. */
  #count(field: keyof GrabCounts, delta = 1): void {
    this.#counts[field] += delta;
    this.#run.tally[field] += delta;
  }

  /**
   * Everything this site does, start to finish.
   *
   * All of it inside the `try`, including the reads and the channel list: those
   * are a network call and a cache call, either of which can throw, and the
   * `finally` is what lets go of a `setTimeout` that is deliberately not
   * unref'd. A site whose channel list failed after a `429` used to leave that
   * timer running and hold the process open for up to a minute after the run
   * had resolved.
   */
  async run(): Promise<void> {
    this.#began = Date.now();
    this.#session.clock.turn(true);
    let failed = false;

    try {
      await this.#work();
    } catch (error) {
      // Counted and said here, the moment it fails, rather than left to the
      // run: what the site says of itself is the one account of it, and the
      // run waits for every site's turn — cancelled or not — before it adds
      // them up.
      // The site's own count, not one of its channel-days: what failed here is
      // the site — its channel list, or its whole turn — and none of the grid
      // it would have covered was ever asked for.
      failed = true;
      this.#count('sitesFailed');
      this.#run.emit({ type: 'site:failed', site: this.#site, error });
    } finally {
      // A site that threw, or was cancelled part way, has as much to hand back
      // as one that finished — the
      // channel list it fetched, and whatever its own code remembered. Only the
      // groups that changed are written. What the site remembered is pruned
      // first, so a site that no longer asks stops keeping what it kept.
      //
      // Said here rather than thrown, should it fail: the run then counts the
      // site once, and hears its `site:done` either way. A site that had not
      // failed has now; one that had is told so beside why.
      try {
        await this.#memory.prune();
        await this.#state.save();
      } catch (error) {
        if (failed) {
          this.#run.emit({
            type: 'site:warning',
            site: this.#site,
            message: `what it remembered could not be saved either: ${errorMessage(error)}`,
          });
        } else {
          this.#count('sitesFailed');
          this.#run.emit({ type: 'site:failed', site: this.#site, error });
        }
      } finally {
        // Let go of only once the turn's last wait is over: until then a
        // cancel is still the site's to hear — its pacing lets go of a hold,
        // and its clock of what the cancel dropped — however the turn ended,
        // and whatever saying so above threw.
        this.#session.pacing.dispose();
      }

      // For a failed site too, with what it did count — nought, where it
      // failed before it began — and beside the `site:failed` that says why.
      //
      // Wall clock, which is the one a nightly run is long by — and nothing
      // like its `requestMs` once a site runs several requests at once.
      const ms = Date.now() - this.#began + this.#settledMs;

      this.#session.clock.turn(false);
      this.#run.emit(
        siteDone(
          this.#site,
          ms,
          this.#session.requestsBy,
          this.#counts,
          this.#session.clock.spent(),
        ),
      );
    }
  }

  /** Where the site's time goes — see `site:done`'s `msBy`. */
  get clock(): SiteClock {
    return this.#session.clock;
  }

  /** The work itself, so {@link run} is only about letting go of things. */
  async #work(): Promise<void> {
    // Both groups at once, and before anything asks the source: a site's own code
    // expects its bag from the first request onwards, and what is stored about a
    // url decides what that request even looks like. Two small reads with nothing
    // to do with each other, so the site waits for the slower rather than both.
    const stored: Promise<TrackedMap<Validator>> = this.#revalidates
      ? this.#state.bag<Validator>(StateKey.VALIDATORS)
      : Promise.resolve(new TrackedMap<Validator>());
    const [siteState, validators] = await Promise.all([this.#state.bag(), stored]);

    this.#siteState = siteState;
    // Pruned as it is taken on: a validator about nothing but days before this
    // window is one nothing will be asked with.
    this.#validators = pruneValidators(validators, this.#resolved.window[0] ?? this.#run.startDay);

    // Fetching the channel list is a request to the same source as the rest, so
    // it goes through the same queue: a site's `rateLimit` spaces the first EPG
    // request after it, rather than the two landing back to back. Only a fetch
    // does — a list written out, settled before the grab, or still fresh in the
    // cache sends nothing, and takes no slot and counts as no request.
    this.#channels = await resolveChannels(this.#config, {
      // The same pair its requests and parses get: a channel list that has to
      // be fetched is the first place a site has anything to say.
      says: this.#says,
      http: this.#http,
      ...(this.#run.signal ? { signal: this.#run.signal } : {}),
      state: this.#state,
      refresh: this.#resolved.staleness.refetchAll,
      now: this.#run.now,
      timeZone: this.#run.timeZone,
      paced: (fetch) => this.#sending(fetch, { label: LABELS.channels }),
    });

    const stale = await this.#collectStale();
    const requests = planRequests({
      channels: this.#channels,
      window: this.#resolved.window,
      stale,
      batching: this.#resolved.batching,
    });

    // The one thing said before the work rather than after it, and the only
    // place a run's shape is known in advance: the channel list has arrived, the
    // cache has been swept, and what is left is exactly this many requests.
    const { dayZone } = this.#resolved;

    this.#run.emit({
      type: 'site:started',
      site: this.#site,
      channels: this.#channels.length,
      days: this.#resolved.window.length,
      ...(dayZone === this.#run.timeZone ? {} : { dayZone }),
      entries: stale.length,
      requests: requests.length,
    });

    for (const request of requests) {
      // Nothing awaits this, and a pipeline reports its own failures, so there is
      // no rejection to swallow: a cancelled run leaves each of these to return
      // without doing anything.
      // Which pipeline runs and which config it is handed are the same decision,
      // taken here and nowhere else — so neither can be got wrong, and neither
      // pipeline has to assert what it was given.
      void this.#pipelines.add(() =>
        this.#resolved.isStreaming
          ? this.#streamPipeline(this.#resolved.config, request)
          : this.#requestPipeline(this.#resolved.config, request),
      );
    }

    // Everything this site does happens inside one of those pipelines — the
    // fetch, the parse, the write, and any request a parse made of its own —
    // and none of them is ever abandoned, so this is the site being done.
    // A request a parse asked for and did not wait on is not waited on here
    // either: one that never settles would hold the run for ever. It is counted
    // when it is done — after this site's `site:done`, if it is still going.
    await this.#pipelines.onIdle();
  }

  /**
   * Which channel-days actually need fetching.
   *
   * The meta reads never leave the machine, so they go through `localWork` rather
   * than the request queue — a whole grid of them at once would be a file
   * descriptor storm — and a fresh one is accounted for here, exactly once,
   * however the requests are grouped afterwards.
   *
   * A channel's whole window is one piece of local work rather than one per day,
   * because the answer for a day is worth almost nothing on its own: a store that
   * can settle a window in one question — a database, or anything across a
   * network — then does, and one that cannot is asked day by day inside the same
   * slot.
   *
   * Which keeps the descriptors where they were, since the store asks in turn
   * rather than all at once: `localConcurrency` slots, one open file each. It does
   * change what a slot holds. A site with fewer channels than the bound now fills
   * fewer of them and reads its window in sequence — 14 reads of roughly 0.1ms
   * rather than 14 at a time — which is worth a millisecond and change per channel
   * against thousands of round trips saved for a store that has to make them.
   */
  async #collectStale(): Promise<Pair[]> {
    const { cache, emit, localWork, now } = this.#run;
    const site = this.#site;

    const checked = await Promise.all(
      this.#channels.map((channel) =>
        this.#local(localWork, async (): Promise<Pair[]> => {
          const keys = this.#resolved.window.map((day) => ({
            site,
            channelId: channel.xmltvId,
            day,
          }));
          const metas = await cache.getMetas(keys);

          return this.#resolved.window.flatMap((day, index) => {
            const cached = metas[index];

            if (
              isStale(
                day,
                cached,
                this.#resolved.staleness,
                now,
                this.#run.timeZone,
                this.#resolved.dayZone,
              )
            ) {
              // The meta goes with it: what a conditional request asks with, and
              // what it would keep. Read once here rather than again later.
              return [{ channel, day, ...(cached === undefined ? {} : { cached }) }];
            }

            this.#count('fromCache');

            if (emit.hears.has('entry:cached')) {
              emit({ type: 'entry:cached', site, channelId: channel.xmltvId, day });
            }

            return [];
          });
        }),
      ),
    );

    return checked.flat();
  }

  /**
   * What this request may ask the source, and what it is allowed to hear back.
   *
   * `mayKeep` is the guard on a conditional request, and every clause of it is a
   * way a 304 could do damage: with a channel-day of this request uncached, being
   * told "unchanged" would leave a hole in the guide; with one past `maxAgeDays`,
   * a source whose `Last-Modified` lies could freeze the guide indefinitely
   * rather than for a week; and under `--refresh` the whole point is to ask
   * outright.
   *
   * `since` is what to ask with when nothing is stored about the url: the oldest
   * `grabbedAt` of the channel-days this request covers, which is the moment
   * everything it would keep was known to be right.
   */
  #revalidationFor(request: Request): Revalidation {
    const cached = request.pairs.map((pair) => pair.cached);
    const oldest = cached.reduce<string | undefined>(
      (earliest, meta) =>
        meta !== undefined && (earliest === undefined || meta.grabbedAt < earliest)
          ? meta.grabbedAt
          : earliest,
      undefined,
    );
    const staleAt = this.#run.now.getTime() - this.#resolved.staleness.maxAgeDays * 86_400_000;
    const mayKeep =
      this.#revalidates &&
      !this.#resolved.staleness.refetchAll &&
      cached.every((meta) => meta !== undefined && Date.parse(meta.grabbedAt) >= staleAt);

    return {
      mayKeep,
      ...(oldest === undefined ? {} : { since: new Date(oldest).toUTCString() }),
      lastDay: request.days[request.days.length - 1] ?? this.#run.startDay,
      validators: this.#validators,
      touched: [],
    };
  }

  /** Everything a context is built from that this run happens to own. */
  #deps(signal?: AbortSignal): ContextDeps {
    return {
      http: this.#http,
      state: this.#siteState,
      says: this.#says,
      ...(signal ? { signal } : {}),
      timeZone: this.#run.timeZone,
      dayZone: this.#resolved.dayZone,
      memory: this.#memory,
    };
  }

  /**
   * A context's `paced` and `away`, by how it waits: what it holds is let go of
   * meanwhile, by `away` — a parse its `localWork` slot, where a request or a
   * pass holds none — and a `paced` call with no label is counted as
   * `fallback`. What it asks for goes ahead of the planned requests, so a
   * channel-day in hand is finished rather than joined by another.
   */
  #pacedThrough(away: Away, fallback: string): Pick<PacedDeps, 'paced' | 'away'> {
    return {
      paced: (task, options) => {
        // Asked before anything is let go of, so a label that is none throws here.
        const label = this.#session.labelOf(options, fallback);

        return away(() => this.#sending(task, { priority: 1, label }));
      },
      away,
    };
  }

  /**
   * How a request waits on something of its own — a request it asked for, or
   * another's ask of `remember`: holding nothing, as it is, but outside its
   * own revalidation, which is about the channel-days the request is for: a
   * 304 to what it waits on would say nothing of them.
   */
  readonly #waiting: Away = (wait) => (this.#revalidates ? unrevalidated(wait) : wait());

  /**
   * Put one channel-day in the cache, and account for it.
   *
   * Not queued: this is the inside of a `localWork` task, which is what makes a
   * parse and the write it is for one piece of work rather than two.
   */
  async #persist(
    channel: GrabberChannel,
    day: string,
    parsed: ParsedProgramme[],
    taskSignal?: AbortSignal,
  ): Promise<void> {
    // Cancelled while the parse was running. p-queue has let go of this task
    // already — it rejected what `add` returned the moment the signal fired — so
    // a write from here would land after the summary that should have accounted
    // for it, and be counted into a total nobody is going to read.
    taskSignal?.throwIfAborted();

    const id = `${channel.xmltvId}|${day}`;
    const prior = this.#writing.get(id);
    const mine = (prior ?? Promise.resolve()).then(() =>
      this.#writeEntry(channel, day, parsed, id),
    );
    // Its failure is the caller's to report, so what the *next* write waits on
    // is a promise that only ever settles.
    const settled = mine.then(
      () => {},
      () => {},
    );

    this.#writing.set(id, settled);
    void settled.then(() => {
      // Only if nobody chained behind us, so the map stays the size of what is
      // in flight rather than of the guide.
      if (this.#writing.get(id) === settled) {
        this.#writing.delete(id);
      }
    });

    return mine;
  }

  /** One channel-day's write, with this entry's turn already waited for. */
  async #writeEntry(
    channel: GrabberChannel,
    day: string,
    parsed: ParsedProgramme[],
    id: string,
  ): Promise<void> {
    const { cache, emit, grabbedAt } = this.#run;
    const site = this.#site;
    const key = { site, channelId: channel.xmltvId, day };
    const mine = keptProgrammes(parsed, channel.xmltvId, this.#run.timeZone, (message) =>
      this.#says.warn(`${channel.xmltvId} ${day}: ${message}`),
    );

    if (!this.#written.has(id)) {
      this.#written.add(id);
      await cache.write(key, mine, { grabbedAt });
      this.#count('fetched');

      if (mine.length === 0) {
        this.#count('empty');
      }

      if (emit.hears.has('entry:fetched')) {
        emit({
          type: 'entry:fetched',
          site,
          channelId: channel.xmltvId,
          day,
          programmes: mine.length,
        });
      }

      return;
    }

    // Said twice, so the entry is what both emissions add up to. Read back rather
    // than held: what came before may have been written thousands of channel-days
    // ago, and this is the rare case rather than the hot path.
    const before = (await cache.read(key)) ?? [];
    const programmes = [...before, ...mine].sort((a, b) => a.start.getTime() - b.start.getTime());

    await cache.write(key, programmes, { grabbedAt });

    // Counted as one channel-day however many times it is mentioned — and no
    // longer an empty one, if the first emission was all there was of it.
    if (before.length === 0 && programmes.length > 0) {
      this.#count('empty', -1);
    }

    if (emit.hears.has('entry:appended')) {
      emit({
        type: 'entry:appended',
        site,
        channelId: channel.xmltvId,
        day,
        added: mine.length,
        total: programmes.length,
      });
    }
  }

  /**
   * Parse one channel-day out of the payload and cache it.
   *
   * On a `localWork` slot: `parseDay` is the site's own code and the write is a
   * file, so a wide response must not put every one of its channel-days through
   * both at once. Ahead of the sweep in the queue, because a response already in
   * hand is held in memory until it is written, while a staleness check only
   * discovers more work to do.
   *
   * Except while the parse waits on a request of its own, which is neither —
   * see {@link LocalSlot}.
   */
  #store(
    config: SiteConfig<any, BatchingOption, any>,
    channel: GrabberChannel,
    day: string,
    payload: unknown,
  ): Promise<void> {
    const { localWork, signal } = this.#run;
    const slot = new LocalSlot(
      localWork,
      (queue, task, options) => this.#local(queue, task, options),
      1,
    );

    // A request of the parse's own — a call through `http`, or a `paced` one
    // — goes through the site's queue, like the request being parsed did:
    // ahead of the planned ones, so a channel-day in hand is finished rather
    // than joined by another, with its `localWork` slot lent meanwhile.
    const away: Away = (wait) => slot.away(wait);

    const caller: Caller = { label: LABELS.paced, priority: 1, away };

    return slot.hold(async () => {
      let parsed: ParsedProgramme[];

      try {
        parsed = await this.#session.calling(caller, () =>
          config.parseDay(
            parseContext(channel, day, payload, {
              ...this.#deps(signal),
              ...this.#pacedThrough(away, LABELS.paced),
            }),
          ),
        );
      } finally {
        // Back on its slot from every call of its own, however ky ended it,
        // before what follows on it: the write is local work as much.
        await this.#session.settle(caller);
      }

      await this.#persist(channel, day, parsed, signal);
    });
  }

  /** The same, for a channel-day a stream has already worked out. */
  #storeStreamed(
    channel: GrabberChannel,
    day: string,
    programmes: ParsedProgramme[],
  ): Promise<void> {
    return this.#local(
      this.#run.localWork,
      ({ signal: taskSignal }) => this.#persist(channel, day, programmes, taskSignal),
      { priority: 1 },
    );
  }

  /**
   * The run's `enqueue`, for this site's local work — each of its checks of
   * what is cached, its parses and their writes, and what a stream hands over
   * — timed as it waits for a slot and as it is under way: see `msBy`.
   *
   * One a cancel drops before its turn never says it stopped waiting, which
   * would cost every task a promise: the cancel tells the clock instead — see
   * `SiteClock.cancelled`.
   */
  #local<T>(
    queue: PQueue,
    task: (options: { signal?: AbortSignal | undefined }) => Promise<T>,
    options?: { priority?: number },
  ): Promise<T> {
    this.clock.queued();

    return this.#run.enqueue(
      queue,
      async (slot) => {
        this.clock.started();

        try {
          return await task(slot);
        } finally {
          this.clock.finished();
        }
      },
      options,
    );
  }

  /**
   * What a request covers, as the three events about it name it.
   *
   * The ids rather than the channels: an event is data a reporter or a JSON
   * consumer reads, and handing out the live `GrabberChannel`s would put a
   * site's own `data` — which may be anything at all — into the log.
   */
  static #span(request: Request): { channels: string[]; days: string[] } {
    return { channels: request.channels.map((channel) => channel.xmltvId), days: request.days };
  }

  /**
   * `promise`, or the reason `signal` aborts with, whichever comes first — and
   * nothing left listening to the signal once one has.
   */
  static #untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      // Run on off the books, as it does once the cancel has won the race
      // below: what it comes to is nobody's to hear.
      promise.catch(() => undefined);

      return Promise.reject(signal.reason);
    }

    return new Promise<T>((resolve, reject) => {
      const aborted = (): void => reject(signal.reason);

      signal.addEventListener('abort', aborted, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
    });
  }

  /** One channel-day's failure, reported and counted. */
  #fail(channel: GrabberChannel, day: string, error: unknown): void {
    this.#count('failed');
    this.#run.emit({
      type: 'entry:failed',
      site: this.#site,
      channelId: channel.xmltvId,
      day,
      error,
    });
  }

  /**
   * Keep these channel-days as they are: the source says nothing has changed.
   *
   * Counted in `unchanged` rather than `fetched`, and nothing is written — so
   * `grabbedAt` stands where it was, the entry ages as it was already ageing, and
   * the next run asks the same cheap question again.
   *
   * A channel-day with nothing cached cannot be kept, and saying otherwise would
   * leave a hole in the guide that nothing else would report. `mayKeep` is what
   * stops this package's own hooks ever asking in that position; a site that
   * throws `UnchangedError` on its own judgement can still land here, and is told
   * so as a failure.
   */
  #keep(pairs: Iterable<Pair>, error: unknown): void {
    const { emit } = this.#run;

    for (const { channel, day, cached } of pairs) {
      if (cached === undefined) {
        this.#fail(
          channel,
          day,
          new Error(`the source says this channel-day is unchanged, but nothing is cached for it`, {
            cause: error,
          }),
        );

        continue;
      }

      this.#count('unchanged');
      // One each rather than a count for the request: what a reader wants of a
      // kept channel-day is which one it was, and `site:done` already carries
      // how many there were.
      if (emit.hears.has('entry:unchanged')) {
        emit({ type: 'entry:unchanged', site: this.#site, channelId: channel.xmltvId, day });
      }
    }
  }

  /**
   * A whole request's worth of failure: every channel-day it was owed, and one
   * line about the request rather than one per channel-day it covered.
   *
   * The same for either shape — a request that never returned, and a stream that
   * stopped part way — since what went wrong is the one fetch in both cases.
   */
  #failRequest(request: Request, pairs: Iterable<Pair>, error: unknown): void {
    let entries = 0;

    for (const _pair of pairs) {
      this.#count('failed');
      entries++;
    }

    // One event for the request, carrying how many channel-days went with it —
    // and deliberately no `entry:failed` for each, which is the difference
    // between one line about a site that is down and thousands.
    this.#run.emit({
      type: 'request:failed',
      site: this.#site,
      ...SiteRun.#span(request),
      entries,
      error,
    });
  }

  /**
   * One planned request, start to finish: fetch it, then parse and write every
   * channel-day it covered.
   *
   * Cancelling is handled here rather than by the queue this runs in, which is
   * what lets the two outcomes differ: a request the cancel never let start is
   * simply not made, while one interrupted in flight leaves the channel-days it
   * was for short, and says so.
   */
  async #requestPipeline(
    config: SiteConfig<any, BatchingOption, any>,
    request: Request,
  ): Promise<void> {
    const { signal } = this.#run;

    if (signal?.aborted) {
      return;
    }

    const asking = this.#revalidationFor(request);
    let payload: unknown;
    /** Its channels and days, as its events say them: made once, where one is wanted. */
    let span: { channels: string[]; days: string[] } | undefined;

    try {
      // Said as it begins: it holds no slot of the site's queue, and each call
      // it makes through `http` waits for its own — see `SiteSession.http`.
      // What it is handed is the run's signal: a cancel drops a call still
      // waiting for its turn, and stopping the work is ours to do — see below.
      //
      // The ambient stores go around the site's call and nothing else, which is
      // what keeps a request made later from inside `parseDay` out of them.
      if (this.#run.emit.hears.has('request:started')) {
        this.#run.emit({
          type: 'request:started',
          site: this.#site,
          ...(span ??= SiteRun.#span(request)),
        });
      }

      const began = Date.now();

      // Its calls through `http` known as a planned request's, and asked
      // conditionally only where the site asks at all: no revalidation store
      // for a site that never does, whose hooks are not even installed.
      const fetch = (): Promise<unknown> =>
        // Its own, so its calls after the first go ahead of other requests'
        // first: one under way is finished before another is begun.
        this.#session.calling(
          { label: this.#resolved.requestLabel, priority: 0, onward: 1, away: holdingNothing },
          () =>
            config.request(
              requestContext(request, this.#resolved.batching, {
                ...this.#deps(signal),
                ...this.#pacedThrough(this.#waiting, LABELS.paced),
              }),
            ),
        );
      const asked = this.#revalidates ? revalidation.run(asking, fetch) : fetch();

      // A cancel ends it at once: its own work, which may not be listening,
      // runs on off the books.
      payload = await (signal === undefined ? asked : SiteRun.#untilAborted(asked, signal));

      if (this.#run.emit.hears.has('request:done')) {
        this.#run.emit({
          type: 'request:done',
          site: this.#site,
          ...(span ??= SiteRun.#span(request)),
          ms: Date.now() - began,
        });
      }

      // The run's own, and a different question: was this cancelled while it was
      // in flight? The run's signal drops a call still waiting for its turn, not
      // the work under way, so stopping is ours to do — and what it stops here is a
      // response already paid for, which is news.
      signal?.throwIfAborted();
    } catch (error) {
      if (isUnchanged(error)) {
        // Nothing has changed, so every channel-day this request was for keeps
        // the entry it has: no parse, no write, and `grabbedAt` unmoved.
        this.#keep(request.pairs, error);

        return;
      }

      // The request did not finish, so what it remembered on the way is not to be
      // asked with next time — see `forget`.
      forget(asking);
      // A failed request fails every channel-day it was covering.
      this.#failRequest(request, request.pairs, error);

      return;
    }

    // Parsing and caching are per channel-day, so one bad slice does not sink the
    // rest of the response.
    await Promise.all(
      request.pairs.map(async ({ channel, day }) => {
        try {
          await this.#store(config, channel, day, payload);
        } catch (error) {
          // What is cached for it is an earlier answer's still — see `forget`.
          forget(asking);
          this.#fail(channel, day, error);
        }
      }),
    );
  }

  /**
   * The whole window in one pass: run the site's stream, and write each
   * channel-day it says it found.
   *
   * The pass *is* the request — one long-lived response, from which
   * channel-days fall out as they become complete — and holds no slot of the
   * site's queue while it runs: each call it makes waits for its own.
   */
  async #streamPipeline(config: StreamSiteConfig<any>, request: Request): Promise<void> {
    const { emit, localWork, signal } = this.#run;

    if (signal?.aborted) {
      return;
    }

    // What is still owed, by channel-day. An emission takes its pair out; what is
    // left when the stream ends is what the source never mentioned.
    const owed = new Map(
      request.pairs.map((pair) => [`${pair.channel.xmltvId}|${pair.day}`, pair]),
    );
    // Writes in flight. Each records its own failure, so none of these ever
    // rejects and the whole lot can be waited for at the end.
    const writes: Promise<void>[] = [];
    /** Channel-days the pass said were unchanged, kept once it ends cleanly. */
    const keeping: Pair[] = [];
    /** Channel-days the pass yielded an error for, which nothing after it unsays. */
    const failed = new Set<string>();
    /**
     * Channel-days the pass has handed over to be written — as it hands them,
     * not as the write gets its turn of the local queue, which may be after the
     * next emission has come.
     */
    const wrote = new Set<string>();
    const asking = this.#revalidationFor(request);
    let ignored = 0;
    /** What ended the pass, held in an object since it may throw `undefined`. */
    let failure: { error: unknown } | undefined;
    /** Its channels and days, as its events say them: made once, where one is wanted. */
    let span: { channels: string[]; days: string[] } | undefined;

    /**
     * One channel-day failed by itself: what is cached for it is an earlier
     * answer's still — see `forget`.
     */
    const fail = (channel: GrabberChannel, day: string, error: unknown): void => {
      forget(asking);
      this.#fail(channel, day, error);
    };

    const write = (pair: Pair, programmes: ParsedProgramme[]): void => {
      wrote.add(`${pair.channel.xmltvId}|${pair.day}`);
      writes.push(
        this.#storeStreamed(pair.channel, pair.day, programmes).catch((error: unknown) => {
          fail(pair.channel, pair.day, error);
        }),
      );
    };

    try {
      // A pass takes no queue slot of its own, as a request takes none. It runs
      // for as long as its document does, and a slot held for that would
      // deadlock its own calls against it — each wants the very slot the pass
      // would be sitting in, and at the default concurrency of 1 there is no
      // second one. So a slot keeps meaning what it always meant: one call to
      // the source.
      if (emit.hears.has('request:started')) {
        emit({ type: 'request:started', site: this.#site, ...(span ??= SiteRun.#span(request)) });
      }

      const began = Date.now();
      // Its document read, and split as it arrives: the source's, where its
      // writes, or a fetch of its own, are not what the site is doing.
      this.clock.reading(true);

      try {
        // A call of the pass's own through `http` goes ahead of the planned
        // ones, as one through `paced` does; a pass holds nothing to lend.
        await this.#session.calling(
          { label: this.#resolved.requestLabel, priority: 1, away: holdingNothing },
          () =>
            revalidation.run(asking, async () => {
              for await (const emission of config.stream(
                streamContext(request, {
                  ...this.#deps(signal),
                  // As a parse's is, and ahead of the planned ones for the same
                  // reason: a pass under way is finished rather than joined.
                  // A pass holds no slot while it runs, so it waits as it is.
                  ...this.#pacedThrough(holdingNothing, this.#resolved.requestLabel),
                }),
              )) {
                // Between emissions, which is as often as this has anything to
                // say: a cancelled run stops here rather than writing the rest of
                // a document nobody is waiting for.
                signal?.throwIfAborted();

                const { channel, day } = emission;
                const id = `${channel?.xmltvId}|${day}`;
                const pair = owed.get(id);

                if (pair !== undefined) {
                  owed.delete(id);

                  if (emission.error !== undefined) {
                    // Failed alone, as a parse that throws fails its channel-day:
                    // what is cached for it stays, and the pass goes on.
                    failed.add(id);
                    fail(pair.channel, pair.day, emission.error);
                  } else if (emission.unchanged === true) {
                    // Nothing to write: the pass says what is cached still
                    // stands. Held until the stream ends, since a pass that then
                    // fails has not vouched for anything.
                    keeping.push(pair);
                  } else {
                    write(pair, emission.programmes);
                  }
                } else if (failed.has(id)) {
                  // Failed already, which nothing said after it undoes.
                  ignored++;
                } else if (emission.error !== undefined) {
                  const kept = keeping.findIndex(
                    (each) => `${each.channel.xmltvId}|${each.day}` === id,
                  );

                  if (kept !== -1 || wrote.has(id)) {
                    // An error after it was kept or written: failed all the
                    // same, in the count and the log. One kept is kept no longer;
                    // what was written stays, as it does when a stream throws
                    // after writing it.
                    if (kept !== -1) keeping.splice(kept, 1);

                    failed.add(id);
                    fail(channel, day, emission.error);
                  } else {
                    ignored++;
                  }
                } else if (wrote.has(id) && emission.unchanged !== true) {
                  // Said again: added to what the earlier emission wrote, rather
                  // than put in its place. A document not grouped by channel.
                  write({ channel, day }, emission.programmes);
                } else {
                  // A channel-day nobody asked about — one already fresh in the
                  // cache, a channel outside the list, or an emission that makes
                  // no sense. Counted, and reported once at the end.
                  ignored++;
                }

                // Backpressure, and the only thing holding the parser back:
                // writing is queued rather than awaited, so the split runs on while
                // entries land, but no further ahead than `localConcurrency` of
                // them.
                await localWork.onSizeLessThan(localWork.concurrency);
              }
            }),
        );
      } finally {
        this.clock.reading(false);
      }

      if (emit.hears.has('request:done')) {
        emit({
          type: 'request:done',
          site: this.#site,
          ...(span ??= SiteRun.#span(request)),
          ms: Date.now() - began,
        });
      }
    } catch (error) {
      failure = { error };
    }

    // Every write that was started, before deciding what was missed: one of them
    // may be the last mention of a channel-day still in `owed`.
    await Promise.all(writes);

    if (ignored > 0) {
      emit({ type: 'stream:ignored', site: this.#site, count: ignored });
    }

    if (failure !== undefined && isUnchanged(failure.error)) {
      // The whole document is unchanged — a 304 on the one request a pass makes.
      // Everything it was for keeps what it has, including anything it had
      // already said was unchanged before the answer came back.
      this.#keep([...keeping, ...owed.values()], failure.error);

      return;
    }

    if (failure !== undefined) {
      // The stream did not finish, so what it never reached is short — not empty.
      // Anything else would cache "nothing on" for a document that was cut off
      // half way. What it remembered on the way is dropped for the same reason.
      forget(asking);
      this.#failRequest(request, owed.values(), failure.error);
      // What it did vouch for before it broke is still cached and still counted:
      // those entries were not touched, and saying they were lost would be wrong.
      this.#keep(keeping, failure.error);

      return;
    }

    this.#keep(keeping, undefined);

    if (owed.size === 0) {
      return;
    }

    // A clean end with channel-days unmentioned: the source has been through its
    // whole answer and had nothing to say about them, which is what a `parseDay`
    // returning `[]` means too. Cached empty, so the staleness policy decides when
    // to ask again rather than every run asking.
    emit({ type: 'stream:gaps', site: this.#site, count: owed.size });

    for (const pair of owed.values()) {
      write(pair, []);
    }

    await Promise.all(writes);
  }
}
