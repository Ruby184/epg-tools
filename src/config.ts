import type {
  CacheDriver,
  CacheDriverName,
  CacheManagerOptions,
  StalenessPolicy,
} from './cache/types.js';
import {
  createConfigContext,
  defaultsReader,
  envReader,
  type ConfigContext,
  type ConfigReader,
  type StageDefaults,
} from './core/answers.js';
import { resolveTimeZone } from './core/days.js';
import { resolveMatch } from './merge/programme.js';
import { resolveUnion } from './merge/union.js';
import type { CompressionFormat, CompressionOptions } from './core/output.js';
import type { MissingAllowance } from './grabber/missing.js';
import type { EpgServeConfig } from './serve/config.js';
import type { AnySiteConfig } from './grabber/types.js';
import type { DerivedChannels, GuideMeta, MergeOptions } from './merge/types.js';
import type { SerializeOptions } from './xmltv/serialize.js';
import type { Reporter } from './core/events.js';
import type { EpgEventSink, ReporterFactory, ReporterName } from './core/reporters.js';

/**
 * What builds the driver a run keeps its cache in.
 *
 * Given the directory the config settled on and the run's signal — a driver that
 * keeps files needs the first, one that opens a database needs somewhere to put
 * it, one that talks to something else can ignore both. Whatever else a driver
 * of yours takes is in scope where you write the function, which is why there is
 * no options bag here: a config file is TypeScript.
 *
 * It may await, for a connection to open or a schema to make sure of, and the
 * run does so before asking the cache for anything.
 */
export type CacheDriverFactory = (options: {
  dir: string;
  signal?: AbortSignal | undefined;
}) => CacheDriver | Promise<CacheDriver>;

export interface EpgCacheConfig {
  /** Cache directory. Defaults to `.epg-cache` in the working directory. */
  dir?: string;
  /**
   * Where and how cached days are kept. Defaults to `'ndjson'`.
   *
   * A name for a driver this package ships — `'ndjson'` and `'xmltv'` are both
   * files under {@link dir}, one per channel-day — or a
   * {@link CacheDriverFactory} returning one of your own, which is how a cache
   * ends up anywhere else: a database, a bucket, a key-value store two machines
   * share. See [the cache API](../docs/api.md#epg-toolscache).
   */
  driver?: CacheDriverName | CacheDriverFactory;
  staleness?: Partial<StalenessPolicy>;
  /**
   * Remove cached days older than yesterday after a grab — in a `build`, once
   * its guide is written. Defaults to true.
   *
   * Yesterday stays, for what is still on as today begins.
   */
  prune?: boolean;
  /**
   * One more reason a cached entry is void, beyond the ones every cache has.
   *
   * The stored shape is already checked, so this is for what that cannot
   * describe: a release whose grabbing changed rather than its storing, a site
   * whose channel ids were renamed, a cache to be emptied gradually. Return
   * `true` and the entry goes, so the day reads as never grabbed.
   */
  invalidate?: CacheManagerOptions['invalidate'];
}

export interface EpgConfig {
  /** Site configs in priority order (first = highest priority on conflicts). */
  sites: AnySiteConfig[];
  /** Number of days to grab and include in the guide. Defaults to 7. */
  days?: number;
  /**
   * The time zone whose calendar decides which day is today — an IANA name such
   * as `'Europe/Bratislava'`. The process's own when left out: what `TZ` says,
   * and UTC where nothing does.
   *
   * Today is where the window starts, which days are always fetched again, and
   * where the guide is clamped to: the window's days run from midnight to
   * midnight on this zone's clock. A grab at half past midnight in Bratislava is
   * still the day before in UTC, and a run going by UTC would refetch the day
   * that has just ended and stop a day short. It is the sources that say which
   * day a programme is filed under — see each one's `dayZone` — so this does
   * not move a programme from one day to another; it says which days the run is
   * about. A site's own code is handed it as `timeZone`, the guide's clock.
   *
   * `--timezone` overrides it.
   */
  timeZone?: string;
  /**
   * Where the guide is written: a path, replaced atomically once complete, or
   * a Unix socket to stream it into — which is how tvheadend's *External
   * XMLTV* module takes one.
   */
  output: string;
  /**
   * Compress the guide.
   *
   * An {@link output} whose name says which — `.gz`, `.br`, `.zst` — already
   * asks for it, so this is for what a name cannot say: a format for a socket,
   * `false` to write a plain document to a compressed-sounding path anyway, and
   * `{ level }` to choose how hard to try, on that format's own scale.
   *
   * See [the output reference](../docs/configuration.md#compressing-the-guide)
   * for what each costs and saves on a real guide.
   */
  compress?: CompressionFormat | false | CompressionOptions;
  cache?: EpgCacheConfig;
  /** How many sites grab in parallel. Defaults to all. */
  siteConcurrency?: number;
  /**
   * How much cache work and parsing runs at once across every site, bounding
   * open files rather than pacing any source. Defaults to 16.
   */
  localConcurrency?: number;
  /**
   * Run the sites in worker threads, so one site's parsing cannot hold up
   * another's: `true` for a pool of one thread per core, a number for at most
   * that many. Every site still runs at once; with more sites than threads,
   * some share one. Off by default: a thread costs some 25 MiB and a second to
   * start, and the config module is read again by every one. See "Sites in
   * threads of their own" in the configuration guide. `--threads[=n]` and
   * `--no-threads` override it.
   */
  threads?: boolean | number;
  merge?: MergeOptions;
  /**
   * Channels that are other channels shifted — a `+1` and its like. They cost
   * no requests: each reads its source's cached days again and moves every
   * programme along. See `DerivedChannel`.
   *
   * `epg channels` is what usually sends you here: shown a playlist wanting
   * `Sky One +1`, it refuses to map it onto `skyone.uk` and says it looks like
   * a shift of it instead.
   *
   * A **function** is asked once per run, with the channels the sites resolved
   * to, as `merge.cover` leaves them — for a lineup that is not written down
   * here. A list cannot follow one that changes: `epg serve` reads this
   * configuration once and goes on serving under it, so a channel added between
   * grabs would never get its `+1`.
   */
  derived?: DerivedChannels;
  /**
   * Keep only these channels, by `xmltvId`. Every one of them, by default.
   *
   * Narrows the whole run rather than only the guide: a channel left out is
   * never fetched and never cached. Which is the point — subsetting a source
   * that offers 900 channels when a household watches 60 should cost 60
   * channels' worth of requests.
   *
   * Matched by id and nothing else. A name that merely looks right is a
   * suggestion, and `epg channels --against <file>` is what turns one into an
   * id you can put here; guessing on your behalf is how a guide ends up
   * confidently describing the wrong channel.
   *
   * A `derived` channel may be named here without its source: what it shifts is
   * kept for it, since a shift with nothing to shift is nothing at all.
   *
   * `--channels` overrides it, and takes a file — a playlist, a
   * `*.channels.xml`, a guide, or a plain list of ids — as well as ids.
   */
  channels?: readonly string[];
  /**
   * Attributes for the root `<tv>` element, or a function asked for them once
   * the channel lists are known — see {@link GuideMeta}.
   */
  meta?: GuideMeta;
  /**
   * Pretty-print the generated guide with this indentation (a number of
   * spaces or a string like `'\t'`). Omit for compact output — the default.
   */
  indent?: string | number;
  /**
   * Which provider extensions the guide carries. Defaults to all of them.
   *
   * `false` leaves every one out, which is what makes the guide valid against
   * the DTD — one grab, two documents from the same cache: the full one for a
   * consumer that reads extensions, a plain one for everything else. A list
   * keeps only the names it names, and a function decides one at a time. See
   * [the output reference](../docs/configuration.md#provider-extensions).
   *
   * `--extensions` and `--no-extensions` override it, as a flag overrides a
   * config field everywhere else here — but only the first two forms, since a
   * command line cannot pass a function.
   */
  extensions?: SerializeOptions['extensions'];
  /**
   * Resolve every relative url the guide writes against this one — an
   * `<icon src>`, an `<image>`, a `<url>`.
   *
   * For a guide whose pictures are served alongside it: a channel list that
   * says `/logos/one.png` goes out saying `https://pi.local/logos/one.png`, so
   * a consumer with nothing but the document can fetch them. A url that already
   * names where it is is left alone, and a base that is not absolute is refused
   * rather than quietly resolving nothing.
   *
   * `serve.baseUrl` overrides it, and can answer per request — a box reachable
   * at two names cannot write one base here and be right for both.
   */
  baseUrl?: string | URL;
  /**
   * Shape the guide for the consumer that will read it: which `<episode-num>`
   * systems go out and in what order, what a `<category>` is called, how many
   * `<icon>`s a programme needs, which optional elements are left out.
   *
   * A name this package ships (`'tvheadend'`, `'jellyfin'`) or a profile of
   * your own; spread a shipped one to start from it. Off by default, and it
   * shapes only the guide — the cache keeps what each source actually said, so
   * changing profile costs no refetch. See
   * [output profiles](../docs/configuration.md#output-profiles).
   *
   * `--profile` overrides it, but only by name: a command line cannot pass a
   * profile object, the same limit `extensions` has.
   */
  profile?: SerializeOptions['profile'];
  /**
   * Where `epg serve` listens, and what it serves — see
   * [serving the guide](../docs/configuration.md#serving-the-guide).
   *
   * Loopback and port 8080 by default. The flags override each field.
   */
  serve?: EpgServeConfig;
  /**
   * How much of the guide may be missing and the run still exit **0**: a number
   * of channel-days, or a share of the ones it accounted for (`'5%'`). Defaults
   * to none — anything missing is a failure.
   *
   * For a nightly build, where one flaky channel out of two thousand is weather
   * and a fortnight of holes is news. A site that answered *nothing* is outside
   * this whatever it says: there is no grid to weigh it against, so it is
   * always a run to look at.
   *
   * `--allow-missing` overrides it.
   */
  allowMissing?: MissingAllowance;
  /**
   * How a run reports what it is doing. Defaults to `'progress'`, which is
   * itself a text reporter anywhere there is no cursor to move.
   *
   * A name for a reporter this package ships — `'text'`, `'json'`,
   * `'progress'` — or a {@link ReporterFactory} returning one of your own,
   * handed the streams the command was given and the level it was asked for.
   * The same shape as {@link EpgCacheConfig.driver}, and for the same reason: a
   * name covers the usual answers and a function covers the rest.
   *
   * `--reporter` overrides it, as a flag overrides a config field everywhere
   * else here — but only among the names, since a command line cannot pass a
   * function. See [reporting a run](../docs/api.md#reporting-what-a-run-is-doing).
   */
  reporter?: ReporterName | ReporterFactory;
  /**
   * An emitter of your own, told everything, whatever `--reporter` says.
   *
   * Apart from {@link reporter} because the two answer different questions.
   * That one is how a run talks to whoever started it, which is an operator's
   * preference and so a flag can overrule it. This is what the *program* does
   * with what happens — a readiness ping, a reload, a metric — which nobody
   * running `--reporter json` meant to turn off.
   *
   * ```ts
   * const events = new EventEmitter<EpgEventMap>();
   *
   * events.on('serve:reloaded', () => void reloadMyOwnThings());
   *
   * export default defineConfig({ sites, output, events });
   * ```
   *
   * Or a reporter of your own, told as a run's is — what an emitter that
   * hears more than its listeners do is given as, since nothing else here can
   * say so of it:
   *
   * ```ts
   * export default defineConfig({
   *   sites,
   *   output,
   *   events: emitterReporter(bridge, { wants: () => true }),
   * });
   * ```
   *
   * Honoured wherever a run is started from this config — `epg serve` and
   * `epg grab`, and `build`, `runGrab`, `runMerge` and `createGuideHandler`
   * just the same. A library caller's own `reporter` is kept beside it rather
   * than replaced.
   */
  events?: EpgEventSink | Reporter;
}

/** Builds the config from whatever answered the questions. */
export type ConfigFactory = (ctx: ConfigContext) => EpgConfig | Promise<EpgConfig>;

export interface DefineConfigOptions<S extends readonly StageDefaults[]> {
  /**
   * The questions `--configure` asks. Carried on the result, so a grabber shim
   * needs one import and the two cannot drift apart, and used here as the last
   * source of answers — a field's `default` is declared once.
   */
  stages?: S;
  /** Prefix for the environment reader, e.g. `TV_GRAB_SK_EXAMPLE_`. */
  env?: string;
  /**
   * The sources, in the order they are asked, given whatever the caller
   * supplied — a grabber hands in a reader over the configuration file it
   * loaded, `epg build` hands in nothing.
   *
   * The default puts those first, then the environment, then stage defaults:
   * `--configure` was an explicit act on this machine, so it outranks a
   * variable that may have been inherited from anywhere. Write
   * `(supplied) => [envReader('X_'), ...supplied]` for a deployment where the
   * environment is the truth and a stale `.conf` is a hazard.
   */
  readers?: (supplied: readonly ConfigReader[]) => ConfigReader[];
}

/**
 * A configuration that still needs its answers: call it to get the `EpgConfig`.
 *
 * The argument is whatever sources the caller can contribute, which is why this
 * stays callable with nothing — `epg build` has none, and the environment
 * answers instead. A plain function of no arguments is one of these too, for a
 * configuration with nothing to answer.
 */
export interface ResolvableConfig<S extends readonly StageDefaults[] = readonly StageDefaults[]> {
  (...supplied: ConfigReader[]): EpgConfig | Promise<EpgConfig>;
  /** The stages it was defined with, for the grabber to configure with. */
  readonly stages?: S;
}

/**
 * A configuration, or something that produces one — what every entry point
 * takes, so which of the two you are holding is never a caller's problem.
 *
 * The callable form is the one to prefer in a `tv_grab_*` shim: it is not
 * called for `--capabilities`, `--description` or `--version`, which must
 * answer without loading a config or touching the network — `tv_find_grabbers`
 * gives a grabber 15 seconds to respond.
 */
export type ConfigSource = EpgConfig | ResolvableConfig;

/** A config as a run reads it: what was said, with what was left to the machine settled. */
export type ResolvedConfig = EpgConfig & { timeZone: string };

/**
 * Resolve either shape, offering whatever sources the caller has: the grabber
 * hands in a reader over the configuration file it loaded, `epg build` hands in
 * nothing and the environment answers instead.
 *
 * Also where `timeZone` is checked and settled, since every way into a run
 * passes here: a zone that is not one is refused before anything is asked of a
 * source, and one left out is the process's own from here on — so whatever
 * reads the config afterwards reads one answer.
 */
export async function resolveConfigSource(
  source: ConfigSource,
  ...supplied: ConfigReader[]
): Promise<ResolvedConfig> {
  const config = typeof source === 'function' ? await source(...supplied) : source;

  // `merge.union` here as the zone is, rather than where the merge reads it: a
  // misspelt field found by `epg build` would be found after the whole grab.
  // Settled with the config's own match, and carried settled for the merge.
  const merge =
    config.merge === undefined || config.merge === null
      ? undefined
      : {
          ...config.merge,
          union: resolveUnion(config.merge.union, resolveMatch(config.merge.match).normalizeTitle),
        };

  return {
    ...config,
    ...(merge === undefined ? {} : { merge }),
    timeZone: resolveTimeZone(config.timeZone),
  };
}

/** Identity helper for type inference in `epg.config.ts` files. */
export function defineConfig(config: EpgConfig): EpgConfig;
/**
 * The same, for a configuration whose values are answered elsewhere — an
 * account name from `--configure`, a key from the environment. One export then
 * serves both `epg build` and a `tv_grab_*` shim, with the sources deciding
 * which of them is in charge.
 */
export function defineConfig<S extends readonly StageDefaults[]>(
  factory: ConfigFactory,
  options?: DefineConfigOptions<S>,
): ResolvableConfig<S>;
export function defineConfig<S extends readonly StageDefaults[]>(
  config: EpgConfig | ConfigFactory,
  options: DefineConfigOptions<S> = {},
): EpgConfig | ResolvableConfig<S> {
  if (typeof config !== 'function') {
    return config;
  }

  const stages = options.stages ?? ([] as unknown as S);

  const compose =
    options.readers ??
    ((supplied: readonly ConfigReader[]): ConfigReader[] => [
      ...supplied,
      ...(options.env === undefined ? [] : [envReader(options.env)]),
      defaultsReader(stages),
    ]);

  const resolve = async (...supplied: ConfigReader[]): Promise<EpgConfig> =>
    config(createConfigContext(compose(supplied)));

  return Object.assign(resolve, options.stages === undefined ? {} : { stages });
}
