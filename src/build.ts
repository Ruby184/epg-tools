import path from 'node:path';
import {
  CacheManager,
  FsNdjsonCacheDriver,
  FsXmltvCacheDriver,
  MemoryCacheDriver,
} from './cache/main.js';
import type { CacheDriver, CacheManagerOptions, CacheStore } from './cache/main.js';
import { resolveSessions } from './grabber/channels.js';
import { grabWith } from './grabber/grab.js';
import { covered, coverageOf } from './grabber/main.js';
import { earliestDay, siteName } from './grabber/site.js';
import { openSession, type SiteSession } from './grabber/session.js';
import { threadCount } from './grabber/thread.js';
import type { AnySiteConfig, GrabberChannel, GrabSummary } from './grabber/types.js';
import { generateGuide, writeGuide } from './merge/main.js';
import { channelSelection, configured, unmatched, unmatchedMessage } from './merge/select.js';
import type { BuildGuideOptions, DerivedChannel } from './merge/types.js';
import { outputOptions } from './xmltv/serialize.js';
import { addDays, dayIn, localTimeZone, resolveTimeZone } from './core/days.js';
import { GrabberError } from './core/error.js';
import type { Emit, Reporter, Says } from './core/events.js';
import { emitter, keepingThrows, reportingTo } from './core/events.js';
import {
  resolveConfigSource,
  type ConfigSource,
  type EpgCacheConfig,
  type EpgConfig,
} from './config.js';

export interface RunOptions {
  now?: Date;
  /**
   * Cancel the run.
   *
   * A grab stops asking for anything more and resolves with the partial summary
   * rather than rejecting: what reached the cache is in it, and only what was
   * actually interrupted counts as failed. A merge stops between channel-days
   * and rejects with the abort reason, so the guide it was part-way through
   * writing is discarded rather than replacing a complete one — the output is
   * written beside the file it is for and renamed only when the document is
   * finished.
   */
  signal?: AbortSignal;
  /**
   * The cache to use, rather than the one the config describes.
   *
   * For a caller that has one already — a test, a long-lived process running
   * several builds, anything that would rather open a database once than once
   * per run. It is the caller's: nothing here closes what it did not open.
   */
  cache?: CacheStore;
  /**
   * Shift the window by this many days relative to `now` (may be negative).
   * Defaults to 0 — i.e. the window starts today. `now` itself is untouched,
   * so staleness and the `grabbedAt` stamp keep using the real current time.
   */
  offset?: number;
  /**
   * The time zone whose calendar says which day is today, in place of the
   * config's `timeZone` — see there.
   */
  timeZone?: string;
  /**
   * Where this run's events go — see {@link Reporter}.
   *
   * A function told what happened as it happens, which is what both halves of a
   * run and every site in it report through. `textReporter` and `jsonReporter`
   * are the ones this package ships.
   */
  reporter?: Reporter;
  /**
   * The module the config came from — a path or a URL whose default export is
   * it — which a config with `threads: true` needs: each site's worker imports
   * it to find that site. The `epg` command fills it in with the file it
   * loaded. A module of its own, never the program calling this, which every
   * worker would otherwise run again.
   */
  configModule?: string | URL;
}

/**
 * The cache the config describes. Takes a resolved {@link EpgConfig} rather
 * than a {@link ConfigSource}: it is the one entry point that returns
 * synchronously, and resolving may have to await.
 */
export async function createCacheStore(
  config: EpgConfig,
  signal?: AbortSignal,
  says?: Pick<CacheManagerOptions, 'warn'>,
): Promise<CacheManager> {
  const options = { dir: config.cache?.dir ?? path.join(process.cwd(), '.epg-cache'), signal };
  const driver = config.cache?.driver;

  return new CacheManager({
    driver: await driverFor(options, driver),
    ...(config.cache?.invalidate ? { invalidate: config.cache.invalidate } : {}),
    ...(says?.warn ? { warn: says.warn } : {}),
  });
}

/**
 * A name is one of ours; anything else is a factory, and it is handed the same
 * two things a driver of ours gets — where the cache lives and when to give up —
 * since whatever else it needs is in scope where it was written.
 */
async function driverFor(
  options: { dir: string; signal?: AbortSignal | undefined },
  driver: EpgCacheConfig['driver'] = 'ndjson',
): Promise<CacheDriver> {
  if (typeof driver === 'function') {
    return driver(options);
  }

  switch (driver) {
    case 'ndjson':
      return new FsNdjsonCacheDriver(options);
    case 'xmltv':
      return new FsXmltvCacheDriver(options);
    case 'memory':
      return new MemoryCacheDriver();
    case 'sqlite': {
      // Imported here and nowhere else: `node:sqlite` does not exist on every
      // runtime this package supports, so naming it is what loads it — and what
      // fails, on a Node that has never heard of it. Which is worth saying in
      // terms of the choice that led here rather than leaving Node to say "No
      // such built-in module" about something the config never mentioned.
      let sqlite: typeof import('./cache/sqlite-driver.js');

      try {
        sqlite = await import('./cache/sqlite-driver.js');
      } catch (error) {
        throw new GrabberError(
          `The sqlite cache driver needs Node 24 or newer (22.5 with --experimental-sqlite): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      // Outside the catch: a place the database could never be made is a
      // mistake in the config, not in the runtime, and says so itself.
      return new sqlite.SqliteCacheDriver(options);
    }
    default: {
      // Unreachable from TypeScript, which is what the `never` says: every name
      // has a case above, and adding one to `CacheDriverName` without a case
      // here fails to compile. A config written in JavaScript can still ask for
      // a driver that does not exist, and is told so rather than quietly given
      // the default — a cache in the wrong shape is a run's worth of requests.
      const named: never = driver;

      throw new GrabberError(`Unknown cache driver: ${String(named)}`);
    }
  }
}

/**
 * The cache for a run, and what to do with it when the run is over.
 *
 * A driver may hold something open — a database handle, a connection — and a
 * cache made for one run is that run's to close. One handed in through
 * {@link RunOptions.cache} is not: the caller opened it and may well use it
 * again.
 */
async function cacheFor(
  config: EpgConfig,
  options: RunOptions,
): Promise<{ cache: CacheStore; release: () => Promise<void> }> {
  if (options.cache !== undefined) {
    return { cache: options.cache, release: async () => {} };
  }

  // An entry removed for programmes that would not read is its site's to
  // say, whether a grab came across it or a merge.
  const emit = emitter(options);
  const cache = await createCacheStore(config, options.signal, {
    warn: (message, key) => emit({ type: 'site:warning', site: key.site, message }),
  });

  return { cache, release: () => cache.close() };
}

/**
 * Run `work` with the run's cache, and let go of it after.
 *
 * The `finally` is the point: a grab that threw, or one cancelled half way, has
 * the same handle to give back as one that finished.
 */
async function withCache<T>(
  config: EpgConfig,
  options: RunOptions,
  work: (cache: CacheStore) => Promise<T>,
): Promise<T> {
  const { cache, release } = await cacheFor(config, options);

  try {
    return await work(cache);
  } finally {
    await release();
  }
}

/**
 * Whether `cover` can take a channel away from a site.
 *
 * Read off the config rather than passed around: the grab has to know it as
 * much as the merge does, and they have to read it the same way or a run
 * fetches what the guide then leaves out. It also says whether the channel
 * lists are worth resolving early — a coverage that takes nothing away gives a
 * run nothing to compare them for.
 */
const narrowed = (config: EpgConfig): boolean => coverageOf(config.merge?.cover) !== undefined;

/** Where a `cover` rule's own words go, which is where a merge's do. */
const saysOf = (emit: Emit): Says => ({
  log: (message, data) => emit({ type: 'merge:note', message, ...(data ? { data } : {}) }),
  warn: (message, data) => emit({ type: 'merge:warning', message, ...(data ? { data } : {}) }),
});

/** What {@link settled} leaves a run to grab, and a build to merge. */
interface Settled {
  /** Every site whose list resolved, narrowed by `cover` and by the selection. */
  sites: AnySiteConfig[];
  /**
   * The sites whose list could not be resolved, and why — for the grab and not
   * the merge: the grab says so and counts each as a site that answered
   * nothing, as it does for a list that fails in its own hands.
   */
  failures: { site: string; error: unknown }[];
  /** What `derived` declared about these lists, as the selection left it. */
  derived: DerivedChannel[] | undefined;
  /** What it was told of: the channels `cover` left, before the selection. */
  channels: GrabberChannel[];
  /**
   * The sessions the lists were fetched through, for the grab to carry on with
   * — and to let go of once it is done.
   */
  sessions: Map<string, SiteSession>;
}

/**
 * The channel lists a run goes by, settled before any site is asked for a day:
 * resolved once, `cover`'s choices made, `derived` asked about what they left,
 * and the selection applied — which is the order a merge has them in, so that
 * a build writes the guide a grab and then a merge would.
 *
 * Before the grab, which is the point of each: a channel the selection leaves
 * out is never fetched, and one `cover` leaves to another site is never asked
 * of this one. And once, for a build — a site that fetches its channels would
 * otherwise be asked by both halves, and a list that changed in between would
 * leave the guide describing channels the grab never went for.
 */
async function settled(
  config: EpgConfig,
  cache: CacheStore,
  options: RunOptions,
  now: Date,
  emit: Emit,
): Promise<Settled> {
  const sessions = new Map<string, SiteSession>();

  try {
    return await settling(config, cache, options, now, emit, sessions);
  } catch (error) {
    // Handed to no grab, which is what lets go of them otherwise: a hold's
    // timer is not unref'd, and each listens to the run's signal.
    for (const session of sessions.values()) {
      session.pacing.dispose();
    }

    throw error;
  }
}

/** {@link settled}, opening the sessions its lists are fetched through into `sessions`. */
async function settling(
  config: EpgConfig,
  cache: CacheStore,
  options: RunOptions,
  now: Date,
  emit: Emit,
  sessions: Map<string, SiteSession>,
): Promise<Settled> {
  const failures: Settled['failures'] = [];
  const timeZone = zoneOf(config, options);
  // A site its config named nothing is refused for it here, before anything
  // is asked of its source: what it fetched would be kept under no name, for
  // no grab or merge to read. Said by the grab, as a site whose list failed.
  const named = config.sites.filter((site) => {
    try {
      siteName(site);

      return true;
    } catch (error) {
      failures.push({ site: site.site, error });

      return false;
    }
  });

  // For a site whose list is fetched, and only those: the fetch goes through the
  // queue its requests will, and the grab carries on with the same one. A site
  // the grab will refuse is settled too: the merge writes what it has cached,
  // which takes its list.
  for (const site of named) {
    if (typeof site.channels !== 'function') {
      continue;
    }

    try {
      sessions.set(
        site.site,
        openSession(site, cache, { ...(options.signal ? { signal: options.signal } : {}), emit }),
      );
    } catch {
      // Settings no queue can be built from: the grab says what is wrong with
      // the site, as it would have without this.
    }
  }

  const sites = await resolveSessions(
    named,
    {
      ...(config.siteConcurrency !== undefined ? { concurrency: config.siteConcurrency } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      // What a site says while fetching its list, which happens here rather than
      // inside the grab — so without this it would be said nowhere.
      emit,
      store: cache,
      // `--refresh` means ask the source, and a channel list is something the
      // source says.
      ...(config.cache?.staleness?.refetchAll === true ? { refresh: true } : {}),
      now,
      timeZone,
      // One source down is not every source down: the rest are settled and
      // grabbed, and this one is counted.
      failed: (site, error) => {
        failures.push({ site: site.site, error });

        return undefined;
      },
    },
    sessions,
  );

  const left = narrowed(config)
    ? await covered(sites, config.merge?.cover, { now, ...saysOf(emit) })
    : sites;
  const channels = left.flatMap((site) => site.channels as GrabberChannel[]);

  // After the lists, because a `derived` function is a function *of* them, and
  // after `cover`: a channel that two sites offer is there once, where one of
  // them is to grab it. The selection then narrows what was resolved, which is
  // the same answer as narrowing on the way out of each site: what a site
  // stores is its whole list either way.
  const declarations = await configured(config.derived, {
    channels,
    now,
    timeZone,
    ...saysOf(emit),
  });
  // Only the two fields a selection reads, so a `derived` that is still a
  // function never reaches it.
  const selection = channelSelection({
    ...(config.channels ? { channels: config.channels } : {}),
    ...(declarations ? { derived: declarations } : {}),
  });
  const selected = (site: AnySiteConfig): GrabberChannel[] =>
    (site.channels as GrabberChannel[]).filter(
      (channel) => selection === undefined || selection.select.has(channel.xmltvId),
    );
  const kept = left.map((site) => ({ ...site, channels: selected(site) }));

  // Said once per site that lost channels to another, with how many of those
  // that were selected.
  for (const [at, site] of sites.entries()) {
    const lost = selected(site).length - kept[at]!.channels.length;

    if (lost > 0) {
      emit({
        type: 'site:note',
        site: site.site,
        message: `${String(lost)} channel(s) left to another site by \`cover\``,
      });
    }
  }

  // Here, before the grab: a mistyped id should cost a sentence, not every
  // request of a run that was always going to come up short.
  const missing = unmatched(
    selection,
    kept.flatMap((site) => site.channels.map((channel) => channel.xmltvId)),
  );

  if (missing.length > 0) {
    emit({
      type: 'merge:warning',
      message: unmatchedMessage(missing, selection?.select.size ?? 0),
    });
  }

  return { sites: kept, failures, derived: selection?.derived ?? declarations, channels, sessions };
}

/**
 * The zone a run's days are reckoned in: the caller's, checked here before
 * anything is fetched, else the config's, checked as it was loaded.
 */
function zoneOf(config: EpgConfig, options: RunOptions): string {
  return options.timeZone === undefined
    ? (config.timeZone ?? localTimeZone())
    : resolveTimeZone(options.timeZone);
}

/** First day of the window implied by `now` + `offset`, on the run's calendar. */
function startDayOf(options: RunOptions, now: Date, timeZone: string): string {
  const today = dayIn(now, timeZone);
  return options.offset ? addDays(today, options.offset) : today;
}

/** Shared option assembly for the two merge entry points. */
function guideOptions(
  config: EpgConfig,
  options: RunOptions,
  now: Date,
  cache: CacheStore,
): BuildGuideOptions {
  const timeZone = zoneOf(config, options);

  return {
    sites: config.sites,
    cache,
    startDay: startDayOf(options, now, timeZone),
    now,
    timeZone,
    ...(config.days !== undefined ? { days: config.days } : {}),
    ...(config.siteConcurrency !== undefined ? { siteConcurrency: config.siteConcurrency } : {}),
    // The same bound the grab gives its own local work, for the same resource:
    // how many cache entries are open at once, and how many programme lists
    // are alive while one is being written.
    ...(config.localConcurrency !== undefined ? { readAhead: config.localConcurrency } : {}),
    ...(config.merge ? { merge: config.merge } : {}),
    ...(config.derived ? { derived: config.derived } : {}),
    ...(config.channels ? { channels: config.channels } : {}),
    ...(config.meta ? { meta: config.meta } : {}),
    ...outputOptions(config),
    ...reported(options),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

/**
 * The sink, passed on as it was.
 *
 * Not resolved to an `Emit` here: each half builds its own from the same
 * function, so a run's two halves report through one reporter without either
 * knowing about the other.
 */
function reported(options: RunOptions): Pick<RunOptions, 'reporter'> {
  return options.reporter ? { reporter: options.reporter } : {};
}

/**
 * The grab half of a run, over sites ready to grab.
 *
 * Handed options that already report where the config says, rather than a
 * config to work that out from: `build` adds the config's `events` once, for
 * both halves, and a grab that added them again would say everything twice.
 */
async function grabInto(
  config: EpgConfig,
  settling: Pick<Settled, 'sites' | 'failures' | 'sessions'>,
  cache: CacheStore,
  options: RunOptions,
  now: Date,
): Promise<GrabSummary> {
  const timeZone = zoneOf(config, options);
  const startDay = startDayOf(options, now, timeZone);

  return grabWith(
    settling.sites,
    {
      cache,
      startDay,
      ...(config.days !== undefined ? { days: config.days } : {}),
      ...(config.siteConcurrency !== undefined ? { siteConcurrency: config.siteConcurrency } : {}),
      ...(config.localConcurrency !== undefined
        ? { localConcurrency: config.localConcurrency }
        : {}),
      ...(config.cache?.staleness ? { staleness: config.cache.staleness } : {}),
      now,
      timeZone,
      ...reported(options),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(config.threads === undefined ? {} : { threads: config.threads }),
      ...(options.configModule === undefined ? {} : { configModule: options.configModule }),
      ...(settling.failures.length > 0 ? { failedSites: settling.failures } : {}),
    },
    settling.sessions,
  ).finally(() => {
    // What a site in a thread, or one that never ran, left holding: a hold's
    // timer is deliberately not unref'd.
    for (const session of settling.sessions.values()) {
      session.pacing.dispose();
    }
  });
}

/** What follows a grab: the days no run needs any more, out of the cache. */
async function pruneOldDays(
  config: EpgConfig,
  cache: CacheStore,
  options: RunOptions,
  now: Date,
): Promise<void> {
  // Nothing more is asked of the cache once the run is off: pruning a window
  // the grab never finished filling would take days it might still have
  // wanted.
  if (config.cache?.prune === false || options.signal?.aborted === true) {
    return;
  }

  // Never prune inside the window we just grabbed: a negative offset puts
  // the window start before today, and those days must survive — as must the
  // day before it, which the guide reads for what is still on as it begins.
  const timeZone = zoneOf(config, options);
  const startDay = startDayOf(options, now, timeZone);
  const today = dayIn(now, timeZone);
  const before = earliestDay(config.sites, startDay < today ? startDay : today, timeZone);
  const removed = await cache.prune({ before });

  if (removed > 0) {
    emitter(options)({ type: 'prune:done', removed, before });
  }
}

/** Grab all sites into the cache (only stale/missing channel-days are fetched). */
export async function runGrab(source: ConfigSource, given: RunOptions = {}): Promise<GrabSummary> {
  const config = await resolveConfigSource(source);
  // From the first thing said — the cache's own warnings included — what a
  // reporter throws is kept, and thrown once the run is done: see `grab`.
  const kept = keepingThrows(reportingTo(given, config.events));
  const options = kept.options;

  // Before a channel list is fetched: a run that cannot start its threads, or
  // was given a zone that is not one, says so first, rather than after every
  // site has been asked for one.
  threadCount(config.threads, options.configModule);
  zoneOf(config, options);
  const now = options.now ?? new Date();

  return kept.settle(
    withCache(config, options, async (cache) => {
      // Settled here only when there is something to narrow — a selection, or
      // a `cover` that takes channels away. Every site resolves its own list
      // anyway, so this is the same work done early enough to act on, and a
      // `cacheChannels` site answers from the cache both times.
      const settling =
        config.channels === undefined && !narrowed(config)
          ? { sites: config.sites, failures: [], sessions: new Map() }
          : await settled(config, cache, options, now, emitter(options));
      const summary = await grabInto(config, settling, cache, options, now);

      await pruneOldDays(config, cache, options, now);

      return summary;
    }),
  );
}

/** Generate the merged XMLTV guide from the cache, without grabbing. */
export async function runMerge(source: ConfigSource, given: RunOptions = {}): Promise<void> {
  const config = await resolveConfigSource(source);
  // As `runGrab` keeps them: what a reporter throws at the merge is thrown once
  // the guide is written, rather than leaving it half made.
  const kept = keepingThrows(reportingTo(given, config.events));
  const options = kept.options;

  await kept.settle(
    withCache(config, options, async (cache) =>
      writeGuide({
        ...guideOptions(config, options, options.now ?? new Date(), cache),
        output: config.output,
        ...(config.compress !== undefined ? { compress: config.compress } : {}),
      }),
    ),
  );
}

/**
 * The merged guide as a stream of XML chunks, without writing a file — for
 * piping to stdout or an HTTP response with constant memory.
 */
export async function* guideStream(
  source: ConfigSource,
  given: RunOptions = {},
): AsyncGenerator<string> {
  const config = await resolveConfigSource(source);
  // As `runMerge` keeps them: what a reporter throws is thrown once the whole
  // guide has been handed over.
  const kept = keepingThrows(reportingTo(given, config.events));
  const options = kept.options;
  const { cache, release } = await cacheFor(config, options);
  let failed: { error: unknown } | undefined;

  try {
    yield* generateGuide(guideOptions(config, options, options.now ?? new Date(), cache));
  } catch (error) {
    failed = { error };
  } finally {
    // Whether the caller read the guide to its end or walked away half way
    // through it: a generator's `finally` runs either way, and a driver holding
    // a handle open is waiting for exactly this — as is what a reporter threw,
    // which is thrown to whoever stopped reading as well, whatever letting go
    // of the cache came to.
    try {
      await release();
    } catch (error) {
      failed ??= { error };
    }

    await kept.settle(failed === undefined ? Promise.resolve() : Promise.reject(failed.error));
  }
}

/**
 * Grab into the cache, then generate the merged guide.
 *
 * A cancelled run stops after the grab: the summary says what reached the
 * cache, and no guide is written. Half a window is not what the guide in place
 * should be replaced with, and the next run continues from what this one
 * cached.
 */
export async function build(source: ConfigSource, given: RunOptions = {}): Promise<GrabSummary> {
  return buildWith(source, given, (guide, config) =>
    writeGuide({
      ...guide,
      output: config.output,
      ...(config.compress !== undefined ? { compress: config.compress } : {}),
    }),
  );
}

/**
 * {@link build}, its guide written by `write` rather than where the config says —
 * which is all a `tv_grab_*` program does differently.
 */
export async function buildWith(
  source: ConfigSource,
  given: RunOptions,
  write: (guide: BuildGuideOptions, config: EpgConfig) => Promise<void>,
): Promise<GrabSummary> {
  // Resolved once and passed on: a factory may read the environment or fetch,
  // and the grab and the merge that follows it must agree on one answer.
  const config = await resolveConfigSource(source);
  // As `runGrab` keeps them, for the merge as well: what a reporter throws at
  // it is thrown once the guide is written.
  const kept = keepingThrows(reportingTo(given, config.events));
  const options = kept.options;
  const now = options.now ?? new Date();

  // As `runGrab` does, and for the same reason: before the lists below.
  threadCount(config.threads, options.configModule);
  zoneOf(config, options);

  // One cache for both halves, rather than each of them asking the config for
  // its own: a driver that opens a database opens it once, and one that keeps
  // entries in memory is still holding them when the merge comes to read.
  //
  // Opened before the channel lists are resolved, rather than after, because
  // that is where a site's cached list lives — a `cacheChannels` site then makes
  // no request for a list this cache already has.
  return kept.settle(
    withCache(config, options, async (cache) => {
      // Settled once for both halves, which have to agree about what exists.
      const settling = await settled(config, cache, options, now, emitter(options));
      // Without what the lists already went through, and without `events`, which
      // `options` already reports to: a half handed any of them would act on it a
      // second time — the same warning about the same missing channels, a `cover`
      // asked about its own answer, every event twice.
      const { channels: _applied, derived: _asked, events: _reported, ...rest } = config;
      const { meta } = config;
      const resolved: EpgConfig = {
        ...rest,
        ...(config.merge ? { merge: { ...config.merge, cover: 'all' } } : {}),
        ...(settling.derived ? { derived: settling.derived } : {}),
        // Asked by the merge, and told what `derived` was: the channels before the
        // selection, which `sites` no longer has.
        ...(typeof meta === 'function'
          ? { meta: (context) => meta({ ...context, channels: settling.channels }) }
          : {}),
        sites: settling.sites,
      };
      const summary = await grabInto(resolved, settling, cache, options, now);

      // Before the merge, should a reporter have thrown at the grab: a guide
      // is not written by a run that is going to reject.
      kept.rethrow();

      // Before the guide is written, which reads none of those days: one that
      // cannot be written would otherwise keep them all, a day more with each
      // run. A day that cannot be removed fails the run, but only once the guide
      // is written. By every site's calendar, that of one whose list failed this
      // time among them.
      try {
        await pruneOldDays(config, cache, options, now);
      } finally {
        if (options.signal?.aborted !== true) {
          await write(guideOptions(resolved, options, now, cache), config);
        }
      }

      return summary;
    }),
  );
}
