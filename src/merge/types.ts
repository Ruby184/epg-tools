import type { XmltvDate } from '../xmltv/date.js';
import type { SerializeOptions } from '../xmltv/serialize.js';
import type { XmltvChannel, XmltvDocumentMeta, XmltvProgramme } from '../xmltv/types.js';
import type { CacheStore } from '../cache/types.js';
import type { AnySiteConfig, CoverageRule, GrabberChannel } from '../grabber/types.js';
import type { Reporter, Says } from '../core/events.js';

/**
 * How the sources of one channel are **combined**, where several cover it.
 *
 * Who the sources are is {@link ChannelCoverage}'s question, and the two are
 * separate on purpose: one decides what a run fetches, this one decides what
 * the guide makes of it.
 *
 * - `merge-programmes`: one `<channel>` element with metadata merged from
 *   all covering sites (display names unioned by `(lang, value)`, icons by
 *   `src`); programmes are combined per {@link ProgrammeStrategy}. Site
 *   order = priority.
 * - `first-wins`: one `<channel>` element; only the first (highest priority)
 *   covering site contributes programmes. The others are still grabbed, so
 *   switching to a strategy that uses them costs no refetch — and `cover`
 *   is how to stop fetching them.
 * - `keep-all`: no deduplication at all; everything is emitted as-is.
 */
export type ChannelStrategy = 'merge-programmes' | 'first-wins' | 'keep-all';

/**
 * Who **grabs** a channel that more than one site offers.
 *
 * - `all` (the default): everybody who has it. What the guide then does with
 *   them is {@link ChannelStrategy}'s question.
 * - `first`: the site highest in the config, and the others are **not
 *   grabbed** — their lists lose the channel before the run starts, so what
 *   the merge was going to discard is never fetched. For a lineup assembled
 *   from several providers in preference order, that is one request per
 *   channel instead of one per provider.
 * - a {@link CoverageRule}: the same decision made per channel rather than
 *   once for all of them — "this provider, except where it has no picture",
 *   "that one only for what nobody above it has".
 */
export type ChannelCoverage = 'all' | 'first' | CoverageRule;

/**
 * How programmes of one channel from multiple sites are combined
 * (only relevant for `merge-programmes`).
 *
 * - `merge`: programmes with the same start time are merged into one —
 *   multi-language fields (title, desc, category, ...) are unioned within
 *   each language as {@link MergeUnion} says, scalar fields come from the
 *   highest-priority site.
 * - `concat`: all programmes are emitted, sorted by start time, without
 *   deduplication.
 * - `backfill`: the highest-priority site contributes everything it has, and a
 *   lower-priority one only what falls in a hole it left. Nothing is combined —
 *   where two sites both have a broadcast, the higher one's is the one kept,
 *   whole. For a good-but-partial primary and a broad-but-worse fallback.
 */
export type ProgrammeStrategy = 'merge' | 'concat' | 'backfill';

/**
 * Whether two programmes describe the same broadcast — the whole of what
 * `merge` decides, for a source pair no rule quite fits.
 *
 * Called with the higher-priority programme first. It must agree with itself:
 * a pair it accepts in one order it has to accept in the other, or which
 * element wins depends on which site was read first.
 */
export type ProgrammeMatcher = (a: XmltvProgramme, b: XmltvProgramme) => boolean;

/**
 * A matcher of your own, with the window it needs to be asked about.
 *
 * The window is what keeps a merge linear. The candidates for a programme are
 * found by walking the list from the first start within `windowMs` of it, so a
 * matcher that declares one is asked about a handful; a bare
 * {@link ProgrammeMatcher} is asked about *everything*, because a function
 * that never said how far it looks might look anywhere — and on a channel with
 * a fortnight of listings that is every pair, which is where a custom matcher
 * stops being quick.
 *
 * ```ts
 * match: {
 *   windowMs: 600_000,
 *   matches: (a, b) => idOf(a) === idOf(b),
 * }
 * ```
 */
export interface WindowedMatcher {
  /** How far apart two starts may be and still be worth asking about. */
  windowMs: number;
  matches: ProgrammeMatcher;
}

/**
 * When two programmes from different sources count as the same broadcast.
 *
 * Sources rarely agree to the second — one publishes the schedule on a
 * five-minute grid while another carries the real start — so matching on the
 * instant alone leaves a guide with two elements per programme, which is the
 * one thing merging exists to prevent.
 */
export interface ProgrammeMatch {
  /**
   * How far apart two starts may be and still be one broadcast, in
   * milliseconds. Defaults to `300_000` (five minutes); `0` matches the
   * instant exactly.
   *
   * A window this wide is safe because of what it is paired with: a shifted
   * pair must also agree on its title, and — when both sides say when they end
   * — be closer together than the shorter of the two runs. Programmes that
   * follow one another are separated by exactly the earlier one's duration, so
   * that last rule is what keeps two same-titled three-minute clips apart no
   * matter how wide this is.
   */
  startToleranceMs?: number;
  /**
   * When titles have to agree for a match:
   *
   * - `when-shifted` (the default) — only for starts that differ. Two sources
   *   naming the same instant are describing the same broadcast whatever they
   *   call it, which is how a Slovak title and an English one end up on one
   *   element.
   * - `always` — even on an identical start, for a channel where two sources
   *   disagree about what is on rather than about what it is called.
   * - `never` — the instant and the duration decide alone.
   */
  titles?: 'when-shifted' | 'always' | 'never';
  /**
   * How a title is reduced before two are compared.
   *
   * The default strips accents, case and repeated spaces, which catches the
   * ways one source writes what another writes differently. It does not catch
   * what a *provider* adds: `Správy` against `Správy TV`, `Film: Casablanca`
   * against `Casablanca`. A source pair that differs that way needs a rule
   * only you can write, and this is the cheap place to put it — a function
   * over one title, rather than a whole matcher that then has to rediscover
   * the tolerance and the duration rule.
   *
   * ```ts
   * match: { normalizeTitle: (title) => title.replace(/^film: /i, '').trim() }
   * ```
   *
   * Called with each title as it comes; the result is compared with `===`, so
   * lower-case it if case is not to matter. {@link normalizeTitle} is the
   * default and is exported, for a rule that wants to run before it.
   */
  normalizeTitle?: (title: string) => string;
}

/** What a guide-wide {@link MergeOptions.transform} is told about a programme. */
export interface TransformContext extends Says {
  /** The output channel it belongs to. */
  xmltvId: string;
  /**
   * The guide's zone, an IANA name — see `EpgConfig.timeZone`. The offset to
   * write a time in for the guide to read locally.
   */
  timeZone: string;
  /**
   * The programme that follows it on this channel, if the guide has one — the
   * same one `fillStop` and `clipOverlaps` used. Read-only: change it when its
   * own turn comes.
   */
  next?: XmltvProgramme;
}

/**
 * A last say over each programme on its way into the guide: return it, a
 * different one, or nothing at all to leave it out.
 *
 * Returning a *new* object is the safe form — the one handed in may be a cache
 * store's own, and a memory-backed store hands out the same object every read.
 */
export type ProgrammeTransform = (
  programme: XmltvProgramme,
  context: TransformContext,
) => XmltvProgramme | undefined | null;

/**
 * How long a programme with no `stop` may be made to run when the next one's
 * start is used as its end.
 *
 * Six hours by default: long enough for any film, short enough that the gap
 * where a channel stops broadcasting for the night does not become a single
 * nine-hour programme.
 */
export interface FillStopOptions {
  maxMs?: number;
}

/**
 * What to put where a channel's schedule says nothing.
 *
 * The one rule here that **invents**: everything else takes what a source gave
 * and reshapes it, while this adds programmes no source reported. That is why
 * it is off by default, and why a guide it has touched is not a record of what
 * any source said.
 */
export interface FillGapsOptions {
  /** How long one block runs. Default 30 minutes. */
  blockMs?: number;
  /**
   * Leave a gap shorter than this alone. Default one minute.
   *
   * Not dressing: sources that publish a nominal duration against real starts
   * leave gaps of seconds all day, and without a floor a channel picks up
   * hundreds of forty-second placeholders that no consumer ever wanted.
   */
  minMs?: number;
  /**
   * Leave a gap longer than this alone, as genuinely off air. Unset by default,
   * which fills everything — the same judgement `fillStop`'s six-hour cap makes,
   * offered here rather than assumed.
   */
  maxMs?: number;
  /**
   * Fill from the window's start to the first programme, and from the last to
   * the window's end. On by default when filling at all: a source that begins
   * at 06:00 leaves the same hole every morning, and a channel with nothing at
   * all is edges and nothing else.
   */
  edges?: boolean;
  /**
   * What a block says. `'No information'` by default, with no `lang` — the
   * guide cannot know the channel's language, and the wrong one is worse than
   * none.
   */
  title?: string | ((context: FillGapsContext) => string);
  /**
   * The last word on a block: return it, a different one, or nothing to leave
   * the block out. Where a `category`, a `desc` or an icon would go.
   *
   * A block does not pass through `merge.transform` — that runs before the gaps
   * are known, and a transform written for real programmes should not have to
   * recognize a placeholder.
   */
  programme?: (
    block: XmltvProgramme,
    context: FillGapsContext,
  ) => XmltvProgramme | undefined | null;
}

/** Where one block sits, for {@link FillGapsOptions.title} and `programme`. */
export interface FillGapsContext {
  xmltvId: string;
  /** The whole gap this block is one of, in the offset the block is written in. */
  gapStart: XmltvDate;
  gapEnd: XmltvDate;
  /** Which block this is within that gap, from 0. */
  index: number;
}

/**
 * How one field's texts are told apart as a programme is written — within a
 * language, the higher-priority source's text kept, and nothing rewritten:
 *
 * - `'exact'` — the texts as the sources gave them; only an identical text from
 *   two sources merged into one is ever one, as before.
 * - `'caseless'` — the same but for case, spacing, hyphens and underscores,
 *   as a profile compares a category to a genre: "Film" and "film", "Sci-Fi"
 *   and "Sci Fi".
 * - `'match'` — the same by the match's `normalizeTitle`, which by default
 *   folds case and accents and collapses spacing — "DJ Mixes premiere" and
 *   "Dj Mixes Premiere" — and which a config can loosen further: "Priatelia
 *   I." and "Priatelia" with one that drops a numeral.
 * - `'contained'` — a text another one contains as whole words, compared but
 *   for case, spacing and a trailing "…", says nothing new and is dropped; the
 *   one containing it takes its place, so a fuller description from a
 *   lower-priority source stands where the teaser it completes stood. A teaser
 *   cut off with "…" may end part way through a word; "Krimi" beside
 *   "Krimiseriál o …" is not the same thing said again.
 * - `{ contained: fn }` — the same, after `fn`: for a source that ends its
 *   descriptions with a suffix of its own to take off first.
 * - `'country'` — `country` only: one country, however it is written —
 *   "Germany" and "DE", "USA" and "United States" — read with `countryCode`
 *   in the text's own `lang` and in English. Within a language, as the rest
 *   are, so a source's translations stay; an output profile's `countries`
 *   writes one country once. A text it cannot read is compared as
 *   `'caseless'` compares one.
 * - a function — the same when it answers the same for both.
 */
export type TextUnion =
  | 'exact'
  | 'caseless'
  | 'match'
  | 'contained'
  | 'country'
  | { contained: (value: string) => string }
  | ((value: string) => string);

/**
 * Which of each language-tagged field's texts the guide writes. A field left
 * out has its default.
 *
 * Applied as each programme is written rather than as two are merged, so
 * matching still sees every title: one a later source's matches is not gone
 * because an earlier merge kept another spelling.
 *
 * ```ts
 * merge: { union: { desc: { contained: (value) => value.replace(/\s*\(skryté titulky\)$/, '') } } }
 * ```
 */
export interface MergeUnion {
  /** `'match'` unless said. */
  title?: TextUnion;
  /** `'match'` unless said. */
  subTitle?: TextUnion;
  /** `'contained'` unless said. */
  desc?: TextUnion;
  /** `'caseless'` unless said. */
  category?: TextUnion;
  /** `'caseless'` unless said. */
  keyword?: TextUnion;
  /** `'country'` unless said. */
  country?: TextUnion;
}

export interface MergeOptions {
  channelStrategy?: ChannelStrategy;
  /**
   * Who grabs a channel several sites offer — see {@link ChannelCoverage}.
   *
   * Read by the grab as much as by the merge, since it decides what is fetched:
   * `epg grab`, `epg build` and `epg serve` all answer it the same way, or a
   * run would fetch what the guide then leaves out.
   */
  cover?: ChannelCoverage;
  programmeStrategy?: ProgrammeStrategy;
  /**
   * How two programmes are recognized as the same broadcast under
   * `programmeStrategy: 'merge'` — see {@link ProgrammeMatch}, or a
   * {@link ProgrammeMatcher} of your own for a source pair the options cannot
   * describe.
   */
  match?: ProgrammeMatch | ProgrammeMatcher | WindowedMatcher;
  /**
   * Which of a programme's texts say the same thing, field by field — see
   * {@link MergeUnion}. By default a title by the match's `normalizeTitle`, a
   * description another contains, and a category, keyword or country but for
   * case, spacing, hyphens and underscores. `'exact'` on a field, or on its
   * own for every field, is the old behaviour.
   */
  union?: MergeUnion | 'exact';
  /**
   * Give a programme with no `stop` the next one's start, capped at
   * {@link FillStopOptions.maxMs} (six hours). On by default.
   *
   * A programme without an end is what a consumer can do least with — a
   * zero-length event in tvheadend, nothing at all in some players — and the
   * guide knows the answer, since it has the programme that follows.
   */
  fillStop?: boolean | FillStopOptions;
  /**
   * Pull back a `stop` that reaches past the next programme's start. On by
   * default.
   *
   * Sources overrun for dull reasons — a nominal duration, a late schedule
   * change published only for the programme that followed — and a consumer
   * shown two programmes at once has to guess which is on.
   */
  clipOverlaps?: boolean;
  /**
   * Leave out programmes that start outside the guide's own window, the one
   * still on as it begins included. Off by default: a source that hands back a
   * few hours past the last day is giving you something, not making a mistake.
   */
  clampToWindow?: boolean;
  /**
   * Drop a programme that wholly contains two or more others on its channel. On
   * by default.
   *
   * Some sources publish a magazine block *and* its parts — `Breakfast`
   * 06:00–09:00 beside the `News` and the `Weather` inside it. `clipOverlaps`
   * cannot reach the case, and deliberately: it pulls back a `stop` that
   * overruns the next start, and a container shares its start with the first
   * thing it contains, so there is nothing to pull back that would not leave a
   * programme of no length. The result is a guide with genuine overlaps in it,
   * which `epg validate` calls an error and a consumer has to guess its way
   * through.
   *
   * Two, not one: a single contained programme is as likely to be a real
   * overlap for `clipOverlaps` to pull back, and dropping on it would throw away
   * a programme over a source's rounding. Two is a container.
   *
   * The parts are kept and the container goes, because the parts are the finer
   * answer to "what is on at 06:30". `tv_remove_some_overlapping` is the same
   * rule in the Perl suite.
   */
  dropContainers?: boolean;
  /**
   * Put a placeholder where the schedule says nothing. Off by default.
   *
   * Off because it is the only rule here that invents: `fillStop` and
   * `clipOverlaps` reshape what a source gave, and this adds programmes none of
   * them reported. Turning it on is a statement about your consumer rather than
   * about your sources — see {@link FillGapsOptions}.
   */
  fillGaps?: boolean | FillGapsOptions;
  /**
   * The last word on every programme, after the rules above have had theirs —
   * a category map, a title cleanup, dropping what a source pads its schedule
   * with. See {@link ProgrammeTransform}.
   *
   * A programme dropped here leaves the gap it occupied: the rules ran before
   * it went. Dropping is `clampToWindow`'s job, or a site's own `transform`,
   * which runs early enough for the rules to close up after it.
   */
  transform?: ProgrammeTransform;
}

/**
 * A channel that is another channel, shifted — a `+1`.
 *
 * The same schedule an hour later is not a second source to grab, it is
 * arithmetic on one already in the cache. So a derived channel costs no
 * requests: the guide reads its source's cached days again and moves every
 * programme along.
 *
 * `epg channels` is where these usually come from. Given a playlist wanting
 * `Sky One +1`, it declines to map it onto `skyone.uk` — an hour-wrong schedule
 * is worse than none — and reports instead that it *looks like* a shift of it.
 * This is how that report gets answered.
 */
export interface DerivedChannel {
  /**
   * The new channel's id, as the guide will publish it.
   *
   * Must be a channel nothing else produces: colliding with a real channel, or
   * with another derivation, is a declaration that cannot be honoured and fails
   * the run rather than emitting the id twice.
   */
  xmltvId: string;
  /**
   * The `xmltvId` this one shifts — a channel any site covers, or another
   * derived channel. A chain is resolved to its root with the offsets summed.
   */
  from: string;
  /**
   * How far along, in minutes. `60` is a `+1` channel; a negative value shifts
   * earlier, and `0` is the same channel under a second id.
   *
   * Minutes because that is what {@link timeshiftOf} reads out of a name, and
   * whole minutes because a broadcast schedule has no finer idea of an offset.
   * Under a day: a full day's shift is the same schedule again, and going that
   * far spends the margin the merge keeps for sources whose day runs 06:00 to
   * 06:00 — see the guide's own note on what it holds back.
   */
  offset: number;
  /**
   * What to call it. Defaults to the source's display name with the shift
   * appended — `Sky One` becomes `Sky One +1` — which is the name a playlist
   * uses, so the channel matches by name as well as by id.
   *
   * Only when the shift in all is a whole number of hours, and not `0`. Otherwise
   * the source's name is inherited unchanged and the merge warns, since two
   * channels with one display name is how a consumer maps the wrong one.
   */
  name?: string;
  /** An icon of its own. Defaults to the source's. */
  logo?: string;
  /** The `lang` of {@link name}. Defaults to the source's first display name's. */
  lang?: string;
  /**
   * The last word on the `<channel>` element, given the one this would have
   * emitted — id, display name and icon already settled, and the source's
   * channel-level extensions already dropped.
   */
  channelInfo?: (element: XmltvChannel) => XmltvChannel;
}

/**
 * What a function in the configuration is told about the run asking it.
 *
 * The channels the sites resolved to, as `merge.cover` leaves them and before
 * anything is derived from them, and the run's own `now`. With the same `log`
 * and `warn` a `merge.transform` is given, and going to the same place: a
 * declaration that decides *not* to shift something — a channel whose `+1` the
 * provider dropped — is worth a line, and it is the only line anyone will get
 * about it.
 */
export interface GuideContext extends Says {
  channels: readonly GrabberChannel[];
  now: Date;
  /** The guide's zone, an IANA name — see `EpgConfig.timeZone`. */
  timeZone: string;
}

/**
 * Where derived channels come from: a list, or a function of the channels there
 * turned out to be.
 *
 * The function form is for a lineup that is not written down — one a site
 * fetches, or one a provider sync rewrites between grabs. A static list cannot
 * follow it: `serveGuide` resolves its configuration once, so a `+1` declared
 * by hand goes stale the moment a channel is added. Asked per run, against the
 * lists that run resolved, it does not.
 *
 * ```ts
 * derived: ({ channels }) =>
 *   channels
 *     .filter((channel) => (channel.data as { timeshift?: boolean } | undefined)?.timeshift)
 *     .map((channel) => ({ xmltvId: `${channel.xmltvId}.plus1`, from: channel.xmltvId, offset: 60 })),
 * ```
 */
export type DerivedChannels =
  | DerivedChannel[]
  | ((context: GuideContext) => DerivedChannel[] | Promise<DerivedChannel[]>);

/**
 * The root `<tv>` element's attributes, or a function asked for them.
 *
 * The function form is told what {@link DerivedChannels} is, and is for the
 * same reason: a `source-info-name` that counts the channels that turned up,
 * or a `source-info-url` that depends on which ones did, cannot be written
 * down ahead of a run that decides them.
 *
 * ```ts
 * meta: ({ channels }) => ({
 *   sourceInfoName: `${channels.length} channels`,
 *   date: XmltvDate.from(new Date()),
 * }),
 * ```
 */
export type GuideMeta =
  | XmltvDocumentMeta
  | ((context: GuideContext) => XmltvDocumentMeta | Promise<XmltvDocumentMeta>);

export interface BuildGuideOptions {
  /** Site configs in priority order (first = highest). */
  sites: AnySiteConfig[];
  cache: CacheStore;
  /** Days to include, starting at {@link startDay}. Defaults to 7. */
  days?: number;
  /**
   * How many sites resolve their channel lists in parallel. Defaults to all —
   * pass the run's `siteConcurrency` to hold a merge to the same bound the grab
   * itself uses. Only sites whose `channels` is a function make a request here.
   */
  siteConcurrency?: number;
  /**
   * How many channel-days are read from the cache ahead of the writer.
   * Defaults to 16.
   *
   * A merge otherwise reads one channel-day, writes it, reads the next — and
   * since writing is quick and reading is not, a large guide spends its time on
   * round trips taken one at a time. Reading ahead overlaps them; the window is
   * what bounds the memory, so this is also how many programme lists may be
   * alive at once (a channel-day is one read per covering site, and a
   * {@link DerivedChannel} reads its source's again). `1` is the old
   * strictly-serial behaviour.
   */
  readAhead?: number;
  /**
   * Cancel the merge. Checked as each channel-day comes out of the cache, and
   * carried into the channel-list requests a site's `channels` function makes.
   *
   * The generator rejects with the abort reason rather than stopping quietly:
   * half a document is not a guide, and whoever is writing it needs to know not
   * to keep it — which is what makes `writeGuide` discard the file it was
   * building instead of moving it into place.
   */
  signal?: AbortSignal;
  now?: Date;
  /**
   * First day of the guide window as `YYYY-MM-DD`. Defaults to `now`'s day.
   * Pass the same value used for the grab so both cover the same days.
   */
  startDay?: string;
  /**
   * The time zone whose calendar the window's days are on: which day is today
   * when `startDay` is not given, and where each day starts and ends when the
   * guide is clamped to them. The process's own when left out. See
   * `EpgConfig.timeZone`.
   */
  timeZone?: string;
  merge?: MergeOptions;
  /**
   * Channels that are other channels shifted — see {@link DerivedChannel}. They
   * cost no requests: each reads its source's cached days again.
   *
   * A function instead of a list is asked once per run, with the channels the
   * sites resolved to, as `merge.cover` leaves them — see {@link DerivedChannels}.
   */
  derived?: DerivedChannels;
  /**
   * Keep only these channels, by `xmltvId` — see `EpgConfig.channels`.
   *
   * Applied where the channel lists are resolved, so a site is never asked for
   * a day of a channel this leaves out. Anything named here that no site
   * produces is reported once, as a `merge:warning`.
   */
  channels?: readonly string[];
  /**
   * The root `<tv>` element's attributes, or a function asked for them.
   *
   * The function form is told the same thing `derived` is — see
   * {@link GuideMeta}.
   */
  meta?: GuideMeta;
  /**
   * Where this merge's events go — see {@link Reporter}.
   */
  reporter?: Reporter;
  /**
   * Pretty-print the guide with this indentation (a number of spaces or a
   * string like `'\t'`). Omit for compact output — the default.
   */
  indent?: string | number;
  /**
   * Which provider extensions the guide carries — all of them by default,
   * `false` for none (a DTD-valid document), a list of names, or a filter. See
   * {@link SerializeOptions.extensions}.
   */
  extensions?: SerializeOptions['extensions'];
  /**
   * Shape the guide for one consumer — see {@link SerializeOptions.profile}.
   * Applies as the document is written, so the cache is untouched.
   */
  profile?: SerializeOptions['profile'];
}
