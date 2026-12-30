import type { KyInstance, Options as KyOptions } from 'ky';
import type { ChannelBuilder, ProgrammeBuilder, ProgrammeOptions } from '../xmltv/builder.js';
import type { DateInput, XmltvDate } from '../xmltv/date.js';
import type { LineupConfig } from '../tv-grab/lineups.js';
import type { XmltvChannel, XmltvProgramme } from '../xmltv/types.js';
import type { CacheEntryMeta, CacheStore, StalenessPolicy } from '../cache/types.js';
import type { GrabCounts, Reporter, Says } from '../core/events.js';
import type { SiteConnection } from './connection.js';
import type { XmltvDayZone } from './xmltv-document.js';

/**
 * A channel to grab: maps an output XMLTV id to a site-specific id.
 *
 * `TData` is whatever the site keeps alongside it — see {@link data}.
 */
/**
 * One site's offer of a channel, as a coverage rule sees it.
 *
 * The site by name rather than by config: a rule decides between sites, and the
 * name is what a config spells and a report prints.
 */
export interface ChannelOffer<TData = unknown> {
  site: string;
  /** What that site says the channel is — its logo, its `data`, all of it. */
  channel: GrabberChannel<TData>;
}

/** What a {@link CoverageRule} is asked about. */
export interface CoverageContext extends Says {
  /** The id every offer here is for. */
  xmltvId: string;
  /** Every site offering it, in site order, which is priority order. */
  offers: readonly ChannelOffer[];
  now: Date;
}

/**
 * Who grabs a channel that more than one site offers.
 *
 * The general form of `cover: 'first'`, which says the site highest in the
 * config takes a contested channel whatever the rest know. That is the right
 * answer until it is not — a provider with better pictures for half a lineup, a
 * source that only carries a region's channels, one that is slow enough to be
 * worth asking only for what nobody above it has.
 *
 * ```ts
 * // Everyone, except that the slow one only fills gaps.
 * cover: ({ offers }) => offers.filter((offer) => offer.site !== 'slow.example' || offers.length === 1),
 * ```
 *
 * Asked once per channel, and only where there is something to decide — a
 * channel one site offers is not a question. The answer is which offers to
 * keep, by object or by site name; `undefined` keeps them all, and an empty
 * answer means nobody grabs it at all.
 *
 * It is asked **before the grab**, against the channel lists the sites
 * resolved, so a channel left to one site costs the others nothing. Which is
 * also its limit: it knows what a site says about a channel, not what that
 * site's listings turn out to contain. "Whoever has programme images for it" is
 * a question only the merge can answer, and only after both were fetched.
 *
 * The order it answers in is not a priority: that stays the order of `sites`.
 * Choosing one offer is how a lower site wins a channel. What it keeps is then
 * combined by {@link ChannelStrategy}, which is the other half of the question
 * and none of this one's.
 */
export type CoverageRule = (
  context: CoverageContext,
) =>
  | readonly (ChannelOffer | string)[]
  | undefined
  | Promise<readonly (ChannelOffer | string)[] | undefined>;

export interface GrabberChannel<TData = unknown> {
  /** Channel id used in the generated XMLTV output. */
  xmltvId: string;
  /** Channel id understood by the source site. */
  siteId: string;
  name?: string;
  /**
   * The language this channel broadcasts in. Used as the default `lang` for
   * every text element the scoped {@link ParseContext.programme} builds, so a
   * site says it once here instead of on every title and description.
   */
  lang?: string;
  logo?: string;
  /**
   * The number this channel appears on. Used by the `lineups` capability, which
   * writes it as a lineup entry's `<preset>`; ignored by the guide.
   */
  preset?: string;
  /**
   * Anything else the site knows about this channel, kept as it came and
   * handed back to `channelInfo` and `parseDay` — display names in three
   * languages, icon dimensions, an LCN, a per-channel token. The grabber never
   * looks inside it; its type is inferred from what `channels` returns, so both
   * callbacks see the real shape rather than `unknown`.
   */
  data?: TData;
}

/**
 * What one {@link SiteConfig.request} call covers — the axis, or axes, a single
 * request is batched along:
 *
 * - `none` (the default) — one channel and one day per request.
 * - `channels` — one day, many channels (`?ids=a,b,c&date=…`).
 * - `days` — one channel, many days (`?id=a&from=…&to=…`).
 * - `both` — many channels over many days in one request.
 *
 * Caching stays per channel-day whichever it is, so a run only ever requests
 * the channel-days that are missing or stale, and `parseDay` is always called
 * once per channel-day over the shared response.
 */
export type BatchMode = 'none' | 'channels' | 'days' | 'both';

/** One channel-day a request is expected to come back with. */
export interface ChannelDay<TData = unknown> {
  channel: GrabberChannel<TData>;
  /** The day as `YYYY-MM-DD`. */
  day: string;
  /** The same day as UTC midnight. */
  date: Date;
  /**
   * What the cache already holds for this channel-day, or `undefined` when it
   * holds nothing.
   *
   * A stale channel-day is not the same as a missing one: it may be there and
   * simply old enough to ask about again. `grabbedAt` is what a source can be
   * asked "has it changed since?" with, and `programmeCount` says what would be
   * kept if the answer is no.
   *
   * Every channel-day here is one this request is *for*, so a cached one is a
   * candidate for `conditionalGet` rather than something to skip — the run has
   * already left out what is still fresh.
   */
  cached?: CacheEntryMeta;
}

/**
 * What a site remembers between runs, as a site sees it: a `Map` of its own,
 * read once at the start of the run and written back at the end if it changed.
 *
 * For what a site would otherwise fetch again to get back to where it was — a
 * token, a cursor, a page count, an id it has already dealt with. One per site
 * for the whole run rather than per channel-day, so anything put here by one
 * request is there for every later request and every `parseDay`. Whatever goes
 * in must survive `JSON.stringify`, this being a cache file, and a store that
 * remembers nothing (`NoCacheDriver`) leaves it empty at the start of every run.
 */
export type SiteState = Map<string, unknown>;

/**
 * Which clocks a site's times are on — the same two on every context it is
 * handed, and the same zone twice for every site that keeps the run's calendar.
 */
interface SiteZones {
  /**
   * The run's zone, an IANA name: the guide's clock — see `EpgConfig.timeZone`.
   * The offset to write an instant in for the guide to read locally:
   * `XmltvDate.from(new Date(item.start)).inZone(timeZone)`.
   */
  timeZone: string;
  /**
   * The zone this site's days are on: {@link timeZone}, unless the site's
   * `dayZone` names another calendar — `UTC` for a source keyed by UTC date. A
   * day's midnight is `XmltvDate.zoned(day, dayZone)`.
   */
  dayZone: string;
}

/** How long a remembered value is kept, and which failures are an answer. */
export interface RememberOptions {
  /**
   * When it is forgotten: an `XmltvDate`, a `Date`, or epoch milliseconds. For
   * a programme's details, a while after it ends — once its day has left the
   * window nothing asks for them again.
   */
  until: XmltvDate | Date | number;
  /**
   * A failure that is an answer — a 404 for a programme with no details — kept
   * as `null`, so the next run does not ask again. Any other is thrown and kept
   * by nobody, and the next run does ask.
   */
  miss?: (error: unknown) => boolean;
}

/**
 * What a site kept under `key` on an earlier run, or `task`'s answer, kept for
 * the next — see {@link ParseContext.remember}.
 *
 * `null` is in the answer exactly when the ask says some failure is one — has
 * a `miss`, or options typed as possibly having one. A "none" kept for an ask
 * with a `miss` is never handed to one without: it asks for itself.
 */
export interface Remember {
  <T>(
    key: string,
    options: RememberOptions & { miss?: undefined },
    task: () => T | Promise<T>,
  ): Promise<T>;
  <T>(key: string, options: RememberOptions, task: () => T | Promise<T>): Promise<T | null>;
}

/**
 * What every context carries, whichever shape the rest of it takes: the
 * channel-days it is for, the site's client, its state, and the run's signal.
 */
export interface BaseRequestContext<TData = unknown> extends Says, SiteZones {
  /**
   * Exactly the channel-days this request is being made for — every one of
   * them stale, in channel order and then day order.
   *
   * Whatever the mode, this is what the request is *for*, while the channels
   * and days beside it are what it *covers*. The two differ only under `both`:
   * asking for a rectangle can catch a channel-day that was already fresh, so
   * use this where the source takes an explicit list of pairs and the rectangle
   * would over-fetch. A fresh channel-day in the response is neither parsed nor
   * rewritten either way.
   */
  channelDays: ChannelDay<TData>[];
  /**
   * ky instance created from the config's `ky` options.
   *
   * Every call through it waits for a turn of the site's queue — its
   * `concurrency`, its `rateLimit`, a `429` anywhere holding it — and is
   * counted in `site:done`'s `requestsBy` once, its retries folded in, under
   * the site's {@link BaseSiteConfig.requestLabel}. A call names a label of
   * its own as `paced` does, in ky's `context`:
   * `http.get(url, { context: { label: 'detail' } })` — save inside a `paced`
   * task, whose calls are its one request, counted under its label; a label
   * that is no label is refused there all the same. A call given a `fetch` of
   * its own is the site's own business: neither paced nor counted, though a
   * `429` it is answered with holds the site.
   *
   * ky's hooks can take a call out of the site's hands. A `beforeRetry` that
   * gives a retry a `timeout` or a `fetch` of its own leaves that retry to ky:
   * timed by it, wait for its turn included, or sent unpaced. A call whose
   * hooks are replaced with `replaceOption` is counted attempt by attempt, a
   * failing status not among its failures, and one whose `beforeRetry`
   * throws is not counted as failed.
   */
  http: KyInstance;
  /**
   * Abort signal from GrabOptions, already applied to {@link http} — anything
   * requested through it aborts on its own. Here for work that does not go
   * through it: another client, or a check between two pages of your own.
   */
  signal?: AbortSignal;
  /** What this site remembers between runs — see {@link SiteState}. */
  state: SiteState;
  /** Something kept between runs, with a time to forget it — see {@link ParseContext.remember}. */
  remember: Remember;
  /**
   * Make a request of the request's own — one a batch left out, a page after
   * the first — as one turn of the site's queue, as {@link ParseContext.paced}
   * does for a parse, and never asked conditionally as the request's own calls
   * are: a `304` to it would say nothing of the channel-days the request is
   * for — see {@link BaseSiteConfig.conditionalGet}.
   *
   * ```ts
   * async request({ channels, day, http, paced }) {
   *   const batch = await http.get('epg', { searchParams: { day } }).json<Batch>();
   *   const missing = channels.filter((channel) => !(channel.siteId in batch));
   *   const found = await Promise.all(missing.map((channel) =>
   *     paced(({ signal }) => http.get(`epg/${channel.siteId}`, { signal }).json(), {
   *       label: 'channel',
   *     })));
   *
   *   missing.forEach((channel, index) => (batch[channel.siteId] = found[index]));
   *
   *   return batch;
   * }
   * ```
   *
   * What it asks for goes ahead of the planned requests, and is counted under
   * its own `label`, or `'paced'`. It is also how a request paces a fetch that
   * does not go through {@link http} — its own client, plain `fetch` — which
   * nothing else does.
   */
  paced: PacedRequest;
}

/**
 * Context for the function form of {@link SiteConfig.channels} — a channel list
 * that is fetched rather than written out.
 */
export interface ChannelsContext extends Says, SiteZones {
  /**
   * The site's ky instance, the very one its requests use: same prefix,
   * headers, retry, proxy and abort signal.
   */
  http: KyInstance;
  /** As on a request context: already applied to {@link http}. */
  signal?: AbortSignal;
  /**
   * What this site remembers between runs — see {@link SiteState}, and the same
   * `Map` every request and every `parseDay` of this run is handed.
   *
   * Fetching a channel list is where a site learns things that are not about
   * one channel: the token the listing was fetched with, an account's region,
   * a page count, the lookup the ids in the list have to be read through. Put
   * them here and every request that follows has them, rather than each
   * channel carrying its own copy in `data` — which is the place for what is
   * genuinely per channel.
   *
   * Two things follow from where this sits. A list served from
   * {@link BaseSiteConfig.cacheChannels} does not call `channels` at all, so
   * whatever it would have put here is not put here — what a *previous* run
   * stored is still in the bag, but a value that has to exist must be written
   * where it is needed rather than assumed. And a caller with no cache store —
   * `--list-channels` and friends — hands over an empty `Map` that is thrown
   * away afterwards, exactly as `NoCacheDriver` does for a request.
   */
  state: SiteState;
  /**
   * The list this site stored last time, however old it is.
   *
   * For a source that can tell cheaply that nothing has changed — a lineup
   * whose `modified` stamp has not moved, a document that answers `304`, an
   * account that publishes a version. **Return it as it is** and the work that
   * would have rebuilt the same list is not done; what comes back is stored
   * again, so its freshness is renewed as though it had been fetched.
   *
   * Absent in three cases, each meaning "there is nothing to keep": no list
   * stored yet, no state to store one in, or a run told to `--refresh`, where
   * the whole point is to ask the source again. A site that does not look at
   * this simply fetches, which is what every site did before it existed.
   *
   * It is the site's own list, so its `data` is the site's own shape — but it
   * was written by a *previous* run, possibly an older version of the config or
   * of this package. A site that changes how it builds a channel should compare
   * something of its own before handing it back.
   */
  cached?: {
    /** The list, exactly as it was stored. */
    channels: readonly GrabberChannel[];
    /** When it was stored — for a source that asks "changed since?". */
    at: Date;
    /** What the run that stored it said about the list — see {@link ChannelsAnswer}. */
    metadata?: unknown;
  };
}

/**
 * What a site's own {@link BaseSiteConfig.transform} is told about a programme,
 * and where it can say something — the same `log` and `warn` its `request` and
 * `parseDay` have, going to the same place under the same site's name.
 *
 * It runs as the cache is read rather than as it is written, so this is where a
 * site notices what only the whole of a channel-day shows.
 */
export interface SiteTransformContext<TData = unknown> extends Says, SiteZones {
  channel: GrabberChannel<TData>;
  /** The day as `YYYY-MM-DD`. */
  day: string;
  /** The same day as UTC midnight. */
  date: Date;
  /** A time of day on {@link day}, as on a parse — see {@link ParseContext.at}. */
  at(time: string, day?: string): XmltvDate;
}

/**
 * A channel list with what describes the list itself.
 *
 * For what is true of the *list* rather than of any one channel, and would
 * otherwise cost a request to learn again: what a Schedules Direct account calls
 * each of its lineups, and how each is received. It is stored in the same cache
 * entry as the channels — so the two cannot come apart, as they could if this
 * went in the site's own state, which is an entry of its own to be lost, copied
 * or pruned — and handed back to the next run as {@link ChannelsContext.cached}.
 *
 * Through `JSON.stringify`, like everything else cached.
 */
export interface ChannelsAnswer<TData = unknown> {
  channels: GrabberChannel<TData>[];
  metadata?: unknown;
}

/**
 * Where a site's channels come from: a list, or a function fetching one with
 * the site's own HTTP client.
 *
 * The function may answer with the list alone, or with a {@link ChannelsAnswer}
 * — the list and what describes it.
 */
export type ChannelsSource<TData = unknown> =
  | GrabberChannel<TData>[]
  | ((
      ctx: ChannelsContext,
    ) =>
      | GrabberChannel<TData>[]
      | ChannelsAnswer<TData>
      | Promise<GrabberChannel<TData>[] | ChannelsAnswer<TData>>);

/** The channel a request covers, under a mode of `none` or `days`. */
interface OneChannel<TData> {
  channel: GrabberChannel<TData>;
}

/** The channels a request covers, under a mode of `channels` or `both`. */
interface ManyChannels<TData> {
  /**
   * The channels to fetch in this request — only those with a stale cached
   * entry (the grabber filters fresh ones out first), capped at
   * `batching.channelsPerRequest`.
   */
  channels: GrabberChannel<TData>[];
}

/** The day a request covers, under a mode of `none` or `channels`. */
interface OneDay {
  /** UTC midnight of the day being grabbed. */
  date: Date;
  /** The day as `YYYY-MM-DD`. */
  day: string;
  /** A time of day on {@link day}, or on the day given — see {@link ParseContext.at}. */
  at(time: string, day?: string): XmltvDate;
}

/** The days a request covers, under a mode of `days` or `both`. */
interface ManyDays {
  /**
   * The days to fetch in this request as `YYYY-MM-DD`, ascending — only those
   * with a stale cached entry, capped at `batching.daysPerRequest`. Days
   * already fresh in the cache are left out, so this is not necessarily a
   * contiguous run.
   */
  days: string[];
  /** The same days as UTC midnights, in the same order. */
  dates: Date[];
  /**
   * First day of this request as UTC midnight, i.e. `dates[0]`. With
   * {@link to}, what a range API wants (`?from=…&to=…`) — mind that the range
   * can span days left out of {@link days} as fresh.
   */
  from: Date;
  /** Last day of this request as UTC midnight, i.e. the final {@link dates} entry. */
  to: Date;
  /**
   * A time of day on one of the days, given as `YYYY-MM-DD` — see
   * {@link ParseContext.at}. With several days in hand there is none to assume.
   */
  at(time: string, day: string): XmltvDate;
}

/** Request context for the `none` mode — one channel, one day. */
export interface RequestContext<TData = unknown>
  extends BaseRequestContext<TData>, OneChannel<TData>, OneDay {}
/** Request context for the `channels` mode — one day, many channels. */
export interface ChannelsRequestContext<TData = unknown>
  extends BaseRequestContext<TData>, ManyChannels<TData>, OneDay {}
/** Request context for the `days` mode — one channel, many days. */
export interface DaysRequestContext<TData = unknown>
  extends BaseRequestContext<TData>, OneChannel<TData>, ManyDays {}
/** Request context for the `both` mode — many channels, many days. */
export interface ChannelsDaysRequestContext<TData = unknown>
  extends BaseRequestContext<TData>, ManyChannels<TData>, ManyDays {}

/** The request context a given {@link BatchMode} is called with. */
export type RequestContextFor<TBatch extends BatchMode, TData = unknown> = TBatch extends 'none'
  ? RequestContext<TData>
  : TBatch extends 'channels'
    ? ChannelsRequestContext<TData>
    : TBatch extends 'days'
      ? DaysRequestContext<TData>
      : ChannelsDaysRequestContext<TData>;

/**
 * One channel-day per request — the default, and what `batching` means when
 * left out entirely. Neither request-size cap applies: there is nothing to cap.
 */
export interface NoBatching {
  mode: 'none';
  channelsPerRequest?: never;
  daysPerRequest?: never;
}

/** One day, many channels per request. */
export interface ChannelsBatching {
  mode: 'channels';
  /**
   * Max channels per request. Omit (or 0) to put every stale channel of a day
   * in one request; set a cap for APIs with URL-length or parameter limits.
   */
  channelsPerRequest?: number;
  daysPerRequest?: never;
}

/** One channel, many days per request. */
export interface DaysBatching {
  mode: 'days';
  channelsPerRequest?: never;
  /**
   * Max days per request. Omit (or 0) to ask for a channel's whole stale
   * window at once; set a cap for APIs that only serve a few days a call.
   */
  daysPerRequest?: number;
}

/** Many channels over many days per request. */
export interface ChannelsDaysBatching {
  mode: 'both';
  /** Max channels per request. Omit (or 0) for no cap along that axis. */
  channelsPerRequest?: number;
  /** Max days per request. Omit (or 0) for no cap along that axis. */
  daysPerRequest?: number;
}

/**
 * A mode with its request-size caps. Each mode accepts only the caps it has a
 * use for, so a number that would be silently ignored is a type error instead.
 */
export type Batching = NoBatching | ChannelsBatching | DaysBatching | ChannelsDaysBatching;

/**
 * How a site batches: the bare {@link BatchMode} when the caps are all "as
 * many as it takes", or a {@link Batching} object to cap a request's size.
 */
export type BatchingOption = BatchMode | Batching;

/** The mode a {@link BatchingOption} selects. */
export type ModeOf<TBatching extends BatchingOption> = TBatching extends BatchMode
  ? TBatching
  : TBatching extends { mode: infer TMode extends BatchMode }
    ? TMode
    : never;

/**
 * How a site retreats when the source tells it to.
 *
 * A `429` is news about the site, not about one request: every other request
 * in flight or waiting is just as unwelcome. So the site's whole request queue
 * stops for as long as `Retry-After` asks — nothing is dropped, the queue keeps
 * its tasks and hands them out again afterwards — and only then does the usual
 * per-request retry get its turn.
 */
export interface SiteBackoff {
  /** Statuses that mean stop. Defaults to 429 and 503, the two that carry `Retry-After`. */
  statuses?: number[];
  /** How long to hold when there is no `Retry-After` to go by. Defaults to 5000. */
  fallbackMs?: number;
  /** Cap on a single hold, however long `Retry-After` asks for. Defaults to 60000. */
  maxMs?: number;
  /**
   * Halve the site's concurrency on a slow-down and give it back one clean
   * response at a time. Defaults to true, and does nothing at the default
   * concurrency of 1 — there is nothing to halve.
   */
  adapt?: boolean;
}

/**
 * Run a task as one turn of the site's own queue — what {@link ParseContext.paced}
 * hands a parse that needs a second request.
 *
 * The callback is the request, not its result: the queue has to own the *making*
 * of it for the site's `concurrency`, `rateLimit` and backoff to mean anything.
 * Calls through the site's `http` inside it are made under its turn, and
 * counted as one request.
 *
 * Await only its own calls inside it. A task waiting on something that needs
 * a turn of the queue — a token another request is fetching — holds its own
 * turn meanwhile, and at the site's `concurrency` may wait on it for ever. A
 * `remember` asked inside one is asked for itself, rather than waited on, for
 * that reason.
 */
export type PacedRequest = <T>(
  task: (options: { signal?: AbortSignal | undefined }) => Promise<T>,
  options?: PacedOptions,
) => Promise<T>;

/** What a {@link PacedRequest} is told about the request beside it. */
export interface PacedOptions {
  /**
   * What the request is for, as `site:done`'s `requestsBy` counts it —
   * `'detail'`, `'episodes'`. When not given, `'paced'` from a request or a
   * parse, and from a stream its site's `requestLabel` — `'stream'` without
   * one. A name
   * of the site's, not a URL's: one label per kind of request, not per
   * channel — a word with a letter in it, or words joined by `.`, `_`, `/` or
   * `-`, and never `channels`. One that is not throws where `paced` is
   * called, rather than rejecting the request: a mistake in the site's code
   * is not a `404` to be caught.
   */
  label?: string;
}

/**
 * What a parse is handed. `log` and `warn` come from {@link Says}, and a
 * parse is where a site most often has something to say — a field the source
 * has started leaving out, a programme it had to skip.
 */
export interface ParseContext<TRaw, TData = unknown> extends Says, SiteZones {
  /** The channel this call is parsing, as the site declared it. */
  channel: GrabberChannel<TData>;
  /** The day as UTC midnight, a `Date` of this call's own. */
  date: Date;
  /** The same day as `YYYY-MM-DD`. */
  day: string;
  /**
   * A time of day on {@link day} — or on another, given as `YYYY-MM-DD` — as
   * the instant it is: read on {@link dayZone}'s clock, the calendar the day is
   * on, and written in {@link timeZone}'s offset, the guide's.
   *
   * ```ts
   * parseDay({ payload, programme, at }) {
   *   return payload.items.map((item) => programme(at(item.time), item.title));
   * }
   * ```
   *
   * `20:00`, `6:05` or `20:00:30`, and precise to the second only where the
   * time gives one. Hours past 23 run on into the days after, as listings that
   * carry a night on past midnight write it: `25:30` is half past one the next
   * morning. Anything else throws `XmltvDateError`.
   */
  at(time: string, day?: string): XmltvDate;
  /**
   * What the site kept under `key` on an earlier run, or `task`'s answer, kept
   * for the next — a programme's details, fetched once rather than every time
   * its day is fetched again.
   *
   * ```ts
   * const details = await remember(
   *   `detail:${item.id}|${item.start}`,
   *   {
   *     until: new Date(item.stop).getTime() + 86_400_000,
   *     miss: (error) => error instanceof HTTPError && error.response.status === 404,
   *   },
   *   async () => trim(await paced(({ signal }) => http.get(`detail/${item.id}`, { signal }).json())),
   * );
   * ```
   *
   * Kept until `until`, and only an answer is kept: a failure `miss` does not
   * match is thrown, and the next run asks again. Two asks of one key at once
   * are one task, each reading what it came to with its own `miss`, and each
   * handed a copy. What is kept must be plain — it is stored as JSON — so keep only what
   * the parse uses: the site's memory is one group, written whole when it
   * changes.
   */
  remember: Remember;
  /**
   * What {@link SiteConfig.request} handed back, whole and unchanged. A request
   * covering several channel-days is parsed once for each of them, and every
   * one of those calls sees this same value — pick out the part that belongs to
   * `channel` and `day`.
   */
  payload: TRaw;
  /**
   * A programme builder for this channel-day, with the parts a parse should not
   * have to repeat already filled in: the channel is this context's channel,
   * and text elements default to its `lang`.
   *
   * ```ts
   * parseDay({ payload, programme }) {
   *   return payload.items.map((item) => programme(item.start, item.title)
   *     .stop(item.end)
   *     .desc(item.summary)
   *     .category(item.genre));
   * }
   * ```
   *
   * Return the builders as they are — `parseDay` takes either those or plain
   * {@link XmltvProgramme} objects, in any mix — or call `.build()` yourself if
   * you would rather hand back the object.
   *
   * `start` is a {@link DateInput}: a `Date`, unix **seconds**, or an XMLTV
   * datetime string. An ISO timestamp out of a JSON API is none of those, so
   * it goes in as `new Date(item.start)`.
   */
  programme(start: DateInput, title: string, options?: ProgrammeOptions): ProgrammeBuilder;
  /**
   * The site's ky instance, the very one {@link SiteConfig.request} was handed:
   * same prefix, headers, retry, proxy and abort signal.
   *
   * A parse that needs a second request — a detail page per programme, a
   * synopsis behind its own endpoint — asks for it here instead of building a
   * client of its own. Every call through it waits for a turn of the site's
   * queue, ahead of the planned requests, and is counted under `'paced'`, or
   * the label in its ky `context` — see {@link BaseRequestContext.http}. The
   * parse lets its slot of local work go while it waits.
   */
  http: KyInstance;
  /**
   * As on a request context: already applied to {@link http}, and here for work
   * that does not go through it.
   */
  signal?: AbortSignal;
  /**
   * Make a request through the site's request queue, as one turn of it: the
   * site's `concurrency` counts it, its `rateLimit` spaces it, and a `429`
   * anywhere holds it with everything else.
   *
   * A call through {@link http} is paced already. This is for a turn of
   * several calls — a token and the call it unlocks, counted as one — and for
   * a fetch that does not go through `http`, which nothing else paces:
   *
   * ```ts
   * async parseDay({ payload, programme, http, paced }) {
   *   return Promise.all(payload.items.map(async (item) => {
   *     const detail = await paced(
   *       ({ signal }) => http.get(`detail/${item.id}`, { signal }).json<Detail>(),
   *       { label: 'detail' },
   *     );
   *
   *     return programme(new Date(item.start), item.title).desc(detail.synopsis);
   *   }));
   * }
   * ```
   *
   * Called with a signal of the queued task's own, following the run's, for
   * anything inside that does not go through {@link http}.
   */
  paced: PacedRequest;
  /**
   * What this site remembers between runs — see {@link SiteState}. The same
   * `Map` every request and every parse of this site is handed.
   */
  state: SiteState;
}

/**
 * What a parse may hand back per programme: the object, or a builder for it
 * that the grabber will build.
 */
export type ParsedProgramme = XmltvProgramme | ProgrammeBuilder;

/**
 * A `<channel>` builder for the channel being described, starting where the
 * default element would: the id, a display name (the channel's `name`, or its
 * id) and its `logo` as an icon, with text elements defaulting to its `lang`.
 *
 * Pass a display name to use instead of the default one; further calls to
 * `.displayName()` add to it rather than replacing it, which is how a channel
 * carries a second language or a call sign.
 */
export type ChannelElement = (displayName?: string) => ChannelBuilder;

/**
 * What is true of a site whichever way it fetches: who it is, what channels it
 * covers, how politely to ask it, and what it has to say about its own
 * programmes on the way back out.
 *
 * The two ways part company below — {@link SiteConfig} fetches a request at a
 * time and parses each channel-day out of it, {@link StreamSiteConfig} streams a
 * whole document and says what it found as it goes — and everything either of
 * them has in common is here.
 */
export interface BaseSiteConfig<TData = unknown> {
  /** Unique site identifier, e.g. `webtv.sk`. Used as cache namespace. */
  site: string;
  /**
   * What the site's own requests are counted as in `site:done`'s
   * `requestsBy`: a `request`'s calls through `http`, `'request'` unless
   * given — and a stream's, which has no planned requests, its calls through
   * `http` or `paced` that give no label of their own, `'stream'` unless
   * given.
   *
   * A site that makes requests of more than one kind names each, so its
   * summary says which kind cost what: `requestLabel: 'listings'` beside a
   * parse's `paced(task, { label: 'detail' })`. A word with a letter in it,
   * or words joined by `.`, `_`, `/` or `-`, and never `channels`: a site
   * with one that is not is refused, and fetches nothing but its channel
   * list, where the run settles every list first — a `build`, whose guide
   * still writes what the site has cached, or a grab with a selection or a
   * `cover` to apply.
   */
  requestLabel?: string;
  /**
   * The channels to grab. A function is called with the site's HTTP client, so
   * a list that has to be fetched costs no extra setup — and it is called only
   * when channels are actually needed, never by `--capabilities` and friends.
   */
  channels: ChannelsSource<TData>;
  /**
   * Keep a fetched channel list in the cache, so the next command reads it
   * instead of asking the source again.
   *
   * For the function form of {@link channels} only — a list written out in the
   * config is already there. Worth turning on when fetching it is not free: a
   * paginated API, a list of thousands, or a request that has to be paid for in
   * some other way. `epg grab` and then `epg merge` are two processes and each
   * resolves the list, so caching it also stops the two disagreeing about which
   * channels the run was for.
   *
   * `true` keeps it for a day; `{ maxAgeDays }` for as long as you like. Off by
   * default, since a list that is cheap to fetch is better fetched — a channel
   * added to a source then turns up on the next run rather than a day later.
   * `--refresh` fetches it whatever this says.
   *
   * It goes through JSON, which is one reason a channel's `data` must be plain
   * values — anything else is refused before it is stored.
   */
  cacheChannels?: boolean | { maxAgeDays?: number };
  /** Override the number of days to grab for this site. */
  days?: number;
  /**
   * Which calendar this site's channel-days are on: `'source'`, the default,
   * and `'run'` for the run's own; `'utc'`; or an IANA zone such as
   * `'America/New_York'` — the one to name for a source on a fixed clock, so
   * its contexts' `at` reads its times there whatever zone the run is in.
   * The XMLTV, Xtream and command adapters also file by it: `'source'` by
   * each programme's own offset, `'run'` by the run's zone.
   *
   * What lets a run cover its window with a site whose days are not its own. A
   * source keyed by UTC date, in a run on Bratislava's calendar, is fetched over
   * the UTC days that cover the run's days and merged into them — rather than
   * the window's first hours being left in a UTC day nobody asked for. The
   * XMLTV, Xtream and command adapters pass theirs through; Schedules Direct's
   * days are always UTC.
   *
   * A zone on the run's own clock is the run's calendar, whatever it is
   * called — `Europe/Bratislava` in a run on `Europe/Prague` — and a name that
   * is not a zone fails this site alone.
   */
  dayZone?: XmltvDayZone;
  /**
   * Max concurrent requests for this site: calls through its `http`, each
   * until it is answered — its body is read outside it — and `paced` turns,
   * each for all it does. A download big enough to count belongs in `paced`.
   * Defaults to 1.
   */
  concurrency?: number;
  /**
   * How often this site may be asked — what the source says it allows. "20
   * requests a minute" is `{ requests: 20, perMs: 60_000 }`, and plain spacing
   * between single requests is `{ requests: 1, perMs: 250 }`. Unset, requests
   * go out as fast as `concurrency` allows.
   *
   * Each attempt of a call through the site's `http` is one request here, a
   * retry included, and a `paced` turn one, whatever it sends. A fetch made
   * any other way is paced only inside `paced`.
   *
   * The window slides unless you set `strict: false`. A fixed window is
   * cheaper, but with more than one request per window it lets a burst straddle
   * the boundary — the full allowance at the end of one window and again at the
   * start of the next, which is twice the rate over the interval the source is
   * actually counting.
   */
  rateLimit?: { requests: number; perMs: number; strict?: boolean };
  /**
   * What to do when the source says slow down — see {@link SiteBackoff}. On by
   * default; `false` turns it off and leaves the reaction to `ky`'s own retry.
   *
   * Read off what the source answered, as it answered it — before the site's
   * own `afterResponse` hooks, which have no say in it: the queue is held
   * while the answer still holds its turn, before the next call can take it.
   */
  backoff?: false | SiteBackoff;
  /**
   * Base options for this site's own ky instance (`prefix`, `headers`,
   * `hooks`, `retry`, `timeout`, …). Each site gets its own, so nothing here
   * reaches another site — including a `dispatcher`, which is one way a site
   * goes through a proxy and the rest do not. {@link connection} is the other,
   * and the one that does not need undici's types to be written down.
   *
   * A ky **instance** is accepted in place of the options, for a project that
   * already has one — its auth hooks, its retry policy, its `prefix`. It is
   * extended rather than replaced, so what this site needs on top (the run's
   * abort signal, conditional requests, a proxy) is added to what the instance
   * already carries instead of taking its place.
   *
   * Its `timeout` is each attempt's, from when the site's queue gives it its
   * turn until it is answered, so a wait for a `rateLimit` window is not
   * counted against it; so is one given to a single call, `false` included.
   * A read of the body is given up once it has waited as long on the source
   * for any more of it. A `totalTimeout` is the call's whole budget, and
   * counts the wait for its turn.
   */
  ky?: KyOptions | KyInstance;
  /**
   * What this site's connections are made with — a proxy, TLS options — for
   * the things `fetch` cannot be told per request. See {@link SiteConnection}.
   *
   * Needs the optional peer dependency `undici`, pinned to the copy Node
   * bundles; anything else is refused with a message naming which to install.
   */
  connection?: SiteConnection;
  /** Per-site override of the staleness policy. */
  staleness?: Partial<StalenessPolicy>;
  /**
   * Ask the source whether anything has changed, and keep what is cached when it
   * says no.
   *
   * A site writes no code for this. Turning it on puts two hooks in the site's
   * own client: one sends `If-None-Match` or `If-Modified-Since` with a request,
   * the other turns a `304` into an {@link UnchangedError} — which reaches out of
   * `request` or `stream` without either of them mentioning it, and tells the run
   * to keep every channel-day that request was for. They are counted in
   * `unchanged` rather than `fetched`, and nothing is rewritten.
   *
   * What it asks with, in order: an `ETag` the source gave last time, then a
   * `Last-Modified`, then — with neither stored — the `grabbedAt` of the entries
   * themselves, which is a fair thing to ask "has it changed since?" with and
   * needs nothing remembered at all.
   *
   * **Off by default, and worth understanding before turning on.** It makes any
   * 304 from any request inside `request` mean "nothing changed for these
   * channel-days", which is true of a source whose channel-day comes from one
   * request and wrong for one that pages through several. Send
   * `context: { revalidate: false }` with a request that should never be asked
   * conditionally — a page after the first, a lookup that is not the listings.
   *
   * A validator is never sent where a `304` could not be honoured: not when a
   * channel-day it covers has nothing cached, not when one is past
   * `maxAgeDays`, and not under `--refresh`.
   */
  conditionalGet?: boolean;
  /**
   * A last look at each of this site's programmes on the way *out* of the
   * cache: return it, a different one, or nothing at all to leave it out.
   *
   * For what is wrong with a particular source rather than with the guide — a
   * category vocabulary of its own, a title with the channel name stuck on the
   * front, the filler it pads an unpublished schedule with. `parseDay` could do
   * the same, but this runs when the cache is *read*, so changing it takes
   * effect on the next merge instead of after a refetch — and it applies to
   * everything already cached.
   *
   * It runs before this site's programmes meet another site's, so what it
   * returns is what merging sees, and before `fillStop` and `clipOverlaps`, so
   * a gap it leaves behind is closed up rather than left open.
   */
  transform?(
    programme: XmltvProgramme,
    context: SiteTransformContext<TData>,
  ): XmltvProgramme | undefined | null;
  /**
   * Customize the `<channel>` element. Defaults to id + name + logo.
   *
   * `element` is that default as a builder — see {@link ChannelElement} — so
   * describing a channel more fully is a matter of adding to it:
   *
   * ```ts
   * channelInfo({ data }, element) {
   *   return element()
   *     .displayName(data.callSign)
   *     .url(data.page)
   *     .extra({ name: 'lcn', value: String(data.lcn) });
   * }
   * ```
   *
   * Hand back the builder or a plain {@link XmltvChannel}, whichever suits.
   */
  channelInfo?(
    channel: GrabberChannel<TData>,
    element: ChannelElement,
  ): XmltvChannel | ChannelBuilder;
  /**
   * How this site's channels divide into reception platforms, where they do.
   *
   * Only a `tv_grab_*`'s `lineups` capability asks — see `lineupsFromSites` —
   * and without this a site is one `List` lineup of everything it carries,
   * which is right for a site that *is* one platform. A source that knows
   * better says so here: a Schedules Direct account holds lineups, and each of
   * them is a platform somebody chose to receive.
   *
   * Given the resolved channel list and what the run that fetched it said about
   * it ({@link ChannelsAnswer}), and nothing else:
   * whatever divides the channels is already on them —
   * {@link GrabberChannel.preset} is the number one sits at, `data` is whatever
   * the site kept — and what belongs to a platform rather than to a channel is
   * in the metadata, stored in the same cache entry as the list. So this costs
   * no request of its own, and answers the same from a cached list as from a
   * fetched one, which is the whole of why it is not asked to go and look.
   */
  lineups?(channels: GrabberChannel<TData>[], metadata: unknown): LineupConfig[];
}

/**
 * A site: where to fetch from, how much of the grid one request covers, and how
 * to turn a response into programmes.
 */
export interface SiteConfig<
  TRaw = unknown,
  TBatching extends BatchingOption = 'none',
  TData = unknown,
> extends BaseSiteConfig<TData> {
  /**
   * How much of the channel × day grid one {@link request} call covers: a bare
   * {@link BatchMode}, or that mode with a cap on the request's size
   * (`{ mode: 'days', daysPerRequest: 7 }`). Defaults to `none`, one
   * channel-day per request.
   *
   * The mode shapes the request context and decides which caps are accepted;
   * `parseDay` stays per channel-day whatever it is.
   */
  batching?: TBatching;
  /**
   * Fetch this request's raw data. What one request covers — and so which
   * fields its context carries — is decided by {@link batching}.
   *
   * A failed request fails every channel-day it covered; one channel-day's
   * `parseDay` error only drops that channel-day.
   */
  request(ctx: RequestContextFor<ModeOf<TBatching>, TData>): Promise<TRaw>;
  /**
   * Parse one channel-day out of a response — called once per channel-day the
   * request covered, each with the same `payload`. `programme.channel` is
   * normalized to `xmltvId` afterwards.
   */
  parseDay(ctx: ParseContext<TRaw, TData>): ParsedProgramme[] | Promise<ParsedProgramme[]>;
}

/**
 * What a {@link StreamSiteConfig.stream} says it found: one channel-day, and
 * the programmes on it, word that what is cached still stands, or why it could
 * not be had.
 *
 * The channel is one of the context's own — the site looks up whatever its source
 * called the channel and hands back the {@link GrabberChannel} it belongs to, so
 * nothing has to be matched up by id afterwards.
 */
export type StreamedChannelDay<TData = unknown> =
  | {
      channel: GrabberChannel<TData>;
      /** The day as `YYYY-MM-DD`. */
      day: string;
      programmes: ParsedProgramme[];
      unchanged?: false;
      error?: undefined;
    }
  | {
      channel: GrabberChannel<TData>;
      day: string;
      programmes?: undefined;
      /**
       * Nothing has changed here: keep the cached entry as it is.
       *
       * For a pass that can tell — a document with a per-channel revision, a
       * source answering `304` for part of what was asked. The entry is left
       * alone, `grabbedAt` and all, and counted in `unchanged` rather than
       * `fetched`. A channel-day with nothing cached cannot be kept, and is
       * reported as a failure rather than quietly left out of the guide.
       */
      unchanged: true;
      error?: undefined;
    }
  | {
      channel: GrabberChannel<TData>;
      day: string;
      programmes?: undefined;
      unchanged?: undefined;
      /**
       * Why this channel-day could not be had — anything but `undefined`.
       *
       * It fails alone, as a `parseDay` that throws fails its channel-day: an
       * `entry:failed` with this as its error, counted in `failed`, and what is
       * cached for it left as it was. The rest of the pass goes on, where a
       * stream that throws fails everything it had not yet yielded.
       *
       * Yielded after the channel-day was said to be unchanged, it is kept no
       * longer; after it was written, it is failed all the same, though what was
       * written stays, as when a stream throws after writing it. Nothing yielded
       * for it after the error is written.
       */
      error: NonNullable<unknown> | null;
    };

/**
 * What a stream is given: everything a `both`-batched request gets — every
 * channel and day it is being asked about at once, somewhere to say what it
 * noticed on the way through, and {@link StreamContext.paced}.
 */
export interface StreamContext<TData = unknown> extends ChannelsDaysRequestContext<TData> {
  /**
   * Make a request through the site's queue, so a pass is as polite as the grab
   * around it: the site's `concurrency` counts it, its `rateLimit` spaces it,
   * and a `429` anywhere holds it with everything else.
   *
   * A pass is one task of the run, not one request, and holds no turn of the
   * queue: each call it makes through {@link BaseRequestContext.http} waits
   * for its own. This is for a turn of several calls, and for a fetch that
   * does not go through `http`:
   *
   * ```ts
   * const page = await paced(({ signal }) => fetch(`${base}/schedules`, { signal }));
   * ```
   *
   * Called with a signal of the queued task's own, following the run's, for
   * anything inside that does not go through {@link BaseRequestContext.http}.
   */
  paced: PacedRequest;
}

/**
 * A site that answers its whole window in one pass: it streams, and says what it
 * found as it goes.
 *
 * For a source that publishes the lot in one document rather than a request per
 * channel-day — a `xmltv.xml.gz`, a dump behind one endpoint. Splitting that with
 * {@link SiteConfig.request} would mean holding all of it in memory before the
 * first entry could be written, since `parseDay` is only called once the request
 * has returned; a stream writes each channel-day as it becomes complete and
 * keeps whatever is still open.
 *
 * What the grab does with what it yields:
 *
 * - a channel-day it was **asked** for is written, counted and logged, exactly as
 *   a parsed one is;
 * - one it was **not** asked for — a channel-day already fresh in the cache, or a
 *   channel nobody asked about — is ignored;
 * - one yielded **again** has its programmes added to what the earlier emission
 *   wrote, so a document that turns out not to be grouped by channel costs a
 *   second write rather than the programmes it already reported;
 * - one yielded with an **error** fails alone, as a channel-day whose
 *   `parseDay` throws does, and the rest of the pass goes on;
 * - one **never** yielded, once the stream ends cleanly, is written empty — the
 *   source has been through its whole answer and had nothing to say about it,
 *   which is what `parseDay` returning `[]` means too.
 *
 * That last one is why a stream that could not finish must **throw**: ending
 * quietly is read as "that was the whole answer", and every channel-day it never
 * reached would be cached as having nothing on. Throwing fails exactly those and
 * writes nothing.
 */
export interface StreamSiteConfig<TData = unknown> extends BaseSiteConfig<TData> {
  /**
   * Fetch and split this site's whole window, yielding each channel-day as it is
   * complete.
   *
   * Called once per run — with every stale channel-day the site has, in
   * `channelDays` — and nothing waits for it to finish before the first of its
   * channel-days is written.
   */
  stream(ctx: StreamContext<TData>): AsyncIterable<StreamedChannelDay<TData>>;
}

/**
 * A site config whichever shape it is — what a list of sites holds, since each
 * site picks its own way of fetching and they need not agree.
 */
export type AnySiteConfig = SiteConfig<any, BatchingOption, any> | StreamSiteConfig<any>;

/**
 * Identity helper for type inference in config files. The batching is inferred
 * from the `batching` property — which types `request`'s context and which
 * request-size caps are accepted — and a channel's `data` from what `channels`
 * returns.
 */
export function defineSiteConfig<TRaw, TBatching extends BatchingOption = 'none', TData = unknown>(
  config: SiteConfig<TRaw, TBatching, TData>,
): SiteConfig<TRaw, TBatching, TData> {
  return config;
}

/**
 * The same, for a site that streams — a channel's `data` inferred from what
 * `channels` returns, so `stream` sees the real shape.
 */
export function defineStreamSiteConfig<TData = unknown>(
  config: StreamSiteConfig<TData>,
): StreamSiteConfig<TData> {
  return config;
}

export interface GrabOptions {
  cache: CacheStore;
  /** Default number of days to grab per site. Defaults to 7. */
  days?: number;
  /**
   * First day of the grab window as `YYYY-MM-DD`. Defaults to `now`'s day.
   *
   * Kept separate from {@link now} on purpose: `now` is the reference for
   * staleness and the `grabbedAt` stamp, so shifting the window must not
   * shift it (an XMLTV grabber's `--offset` needs exactly this split).
   */
  startDay?: string;
  /**
   * The time zone whose calendar says which day is today — for the window's
   * first day when `startDay` is not given, and for the days staleness always
   * fetches again — and what a site's contexts carry as `timeZone`. The
   * process's own when left out. See `EpgConfig.timeZone`.
   */
  timeZone?: string;
  /** How many sites run in parallel. Defaults to all. */
  siteConcurrency?: number;
  /**
   * How much work that never leaves the machine runs at once, across every
   * site: the staleness sweep, and parsing a channel-day out of a response and
   * writing it to the cache. Defaults to 16.
   *
   * Separate from a site's `concurrency` on purpose — that one paces requests to
   * be kind to the source, while this bounds open files and how many parsed
   * programme lists are alive at once. Worth raising only alongside
   * `UV_THREADPOOL_SIZE`, which is what actually runs Node's file operations.
   */
  localConcurrency?: number;
  staleness?: Partial<StalenessPolicy>;
  /** "Now" reference, for tests. Defaults to `new Date()`. */
  now?: Date;
  /**
   * Where this run's events go — see {@link Reporter}.
   *
   * A function told what happened as it happens. `textReporter` and
   * `jsonReporter` are the ones this package ships; anything of your own is a
   * function of one argument.
   */
  reporter?: Reporter;
  /**
   * Cancel the run. Anything still queued — requests, staleness checks, cache
   * writes — is dropped rather than started, and whatever is already in flight
   * aborts on the same signal, which every site's HTTP client carries.
   *
   * The grab then resolves with the partial summary instead of rejecting: the
   * channel-days that made it are in the cache and count as `fetched`, and only
   * what was actually interrupted is in `failed`. A cancelled run is not a
   * pile of one failure per channel-day it never got to.
   */
  signal?: AbortSignal;
  /**
   * Run the sites in worker threads, so one site's parsing cannot hold up
   * another's: `true` for a pool of one thread per core, a number for at most
   * that many, `false` or `0` for none. Every site still runs at once — with
   * more sites than threads, some share one. Needs {@link configModule}: a
   * worker is handed the module rather than the site, and finds its site there
   * by name.
   */
  threads?: boolean | number;
  /**
   * The module these sites came from — a path or a URL whose default export is
   * the config — for {@link threads}. A module of its own: a worker imports it,
   * and importing the program that called this would run that program again.
   */
  configModule?: string | URL;
  /**
   * Sites whose channel list failed before the grab began — for a caller that
   * settled the lists first, as `build` does, with `resolveSites` and its
   * `failed`. Reported and counted as a list that failed in the grab's own
   * hands: `site:failed` with the error, `site:done` with nothing done, and one
   * more in `sitesFailed`. Nothing is asked of them.
   */
  failedSites?: ReadonlyArray<{ site: string; error: unknown }>;
}

/**
 * What a run answers with: the five counts, and nothing that grows with the
 * size of the guide.
 *
 * The shape is {@link GrabCounts}, which is also what a `*:done` event carries —
 * one declaration, so a site's total and the run's cannot describe themselves
 * differently. What each of them means is documented there.
 */
export interface GrabSummary extends GrabCounts {}
