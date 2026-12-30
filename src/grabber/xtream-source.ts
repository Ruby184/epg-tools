/**
 * An Xtream Codes panel as a source.
 *
 * The panel software most commercial IPTV resellers run. The company behind it
 * was raided in 2019 and the API outlived it: every successor implements
 * `player_api.php`, and it is what a player means by "Xtream login" — a host, a
 * username and a password rather than a url with the credentials baked in.
 *
 * Two calls, against the site's own client so its retry, proxy, rate limit,
 * backoff and abort signal all apply:
 *
 * ```
 * player_api.php?action=get_live_streams
 * player_api.php?action=get_simple_data_table&stream_id=N
 * ```
 *
 * **The same panels also publish `xmltv.php`**, a whole-guide XMLTV dump that
 * `defineXmltvSite` already reads — and one request for everything beats nine
 * hundred when everything is what you want. This exists for when it is not: a
 * site is handed only the channel-days that are actually stale, so a run here
 * costs one request per channel that needs one, where the dump is
 * all-or-nothing every time.
 *
 * ## What arrives, and what is handed on
 *
 * The wire format is undocumented, reconstructed from its clients, and
 * inconsistent enough that the community documentation is wrong in at least one
 * way that would ship unreadable titles. So nothing downstream sees it: a
 * stream becomes an {@link XtreamChannel} and a listing an
 * {@link XtreamProgramme} — decoded, typed, camel-cased — and those are what
 * the extension hooks are given. The field names follow the maintained client's
 * own normalized shape, so moving between the two surprises nobody.
 */

import { GrabberError } from '../core/error.js';
import { XmltvDate } from '../xmltv/date.js';
import { xmltvZoneOffset } from '../xmltv/zone.js';
import type { ChannelBuilder, ProgrammeBuilder } from '../xmltv/builder.js';
import { kyWith } from './channels.js';
import { dayOf, type XmltvDayZone } from './xmltv-document.js';
import { defineSiteConfig } from './types.js';
import type { ChannelElement, GrabberChannel, SiteConfig } from './types.js';

/**
 * One channel of a panel, normalized.
 *
 * Follows the shape the maintained client settles on, with one difference:
 * `addedAt` is epoch seconds rather than a `Date`, because this is a channel's
 * `data` and a channel's `data` goes through JSON when `cacheChannels` is on —
 * where a `Date` would come back a string.
 */
export interface XtreamChannel {
  /** The panel's stream id, as a string. What the schedule call takes. */
  id: string;
  name: string;
  /** Where it sits in the panel's own ordering. */
  number?: number;
  logo?: string;
  /** The panel's `epg_channel_id`, when it gave one worth having. */
  epgId?: string;
  /** Whether the panel keeps a catchup archive. */
  tvArchive: boolean;
  /** How many days of one, where it says. */
  tvArchiveDuration?: number;
  /** When the panel added the channel, in epoch seconds. */
  addedAt?: number;
  categoryIds: string[];
  /** The first category's name, where the panel's category list gave one. */
  category?: string;
}

/** One programme of a panel, normalized: decoded, dated, and without the noise. */
export interface XtreamProgramme {
  /** The panel's own id for the listing. */
  id?: string;
  /** The panel's id for the channel's schedule. */
  epgId?: string;
  title: string;
  description?: string;
  /** The language the panel says the title and description are in. */
  language?: string;
  /** Carrying the offset the panel wrote it in — see {@link offsetOf}. */
  start: XmltvDate;
  stop?: XmltvDate;
  /** Whether this one can still be watched back. */
  hasArchive: boolean;
}

export interface XtreamSiteOptions extends Omit<
  SiteConfig<XtreamProgramme[], 'days', XtreamChannel>,
  'request' | 'parseDay' | 'batching' | 'channels'
> {
  /** The panel, e.g. `http://host:8080`. */
  url: string;
  username: string;
  password: string;
  /** Which day a programme belongs to. Defaults to `source` — see below. */
  dayZone?: XmltvDayZone;
  /**
   * Ask for the category names as well as the ids. On by default.
   *
   * One extra call for the whole run, which turns `category_id="5"` into
   * `<category>Sports</category>`. Off for a panel that refuses it.
   */
  categories?: boolean;
  /**
   * What to keep from a programme that the DTD has no place for.
   *
   * {@link xtreamProgrammeExtras} by default. `false` keeps none of it. A
   * function of your own replaces it, and is handed the normalized programme —
   * which is the thing a site `transform` cannot see, since by then the panel's
   * fields are gone and only the `<programme>` is left.
   *
   * ```ts
   * programmeExtras: (element, programme) => {
   *   xtreamProgrammeExtras(element, programme);
   *   element.extraAttribute('mine', programme.epgId ?? '');
   * }
   * ```
   */
  programmeExtras?: false | ((element: ProgrammeBuilder, programme: XtreamProgramme) => void);
  /** The same for a channel — {@link xtreamChannelExtras} by default. */
  channelExtras?: false | ((element: ChannelBuilder, channel: XtreamChannel) => void);
}

/**
 * What the panel says about the account and itself.
 *
 * `player_api.php` with no `action` at all. Two things here are worth the extra
 * call: whether the credentials were accepted, which it says outright where
 * everything else only implies it, and the panel's own timezone, which is the
 * fallback when a listing carries no wall clock to derive an offset from.
 *
 * **Never persisted.** `user_info` echoes the password straight back, so this
 * must not reach `SiteState`, which is written to disk.
 */
interface WireProfile {
  user_info?: {
    auth?: number;
    status?: string;
    /** Epoch seconds, as a string. `null` where the account does not expire. */
    exp_date?: string | null;
    message?: string;
  };
  server_info?: {
    timezone?: string;
  };
}

/** One stream of `get_live_streams`, as it arrives. */
interface WireStream {
  num?: number;
  name?: string;
  stream_id?: number;
  stream_icon?: string;
  epg_channel_id?: string | null;
  category_id?: string;
  category_ids?: unknown;
  added?: string | number;
  tv_archive?: number;
  tv_archive_duration?: number | string;
  /** Embeds the credentials on most panels, and so never read. */
  direct_source?: string;
}

/** One listing of `get_simple_data_table`, as it arrives. */
interface WireListing {
  id?: string;
  epg_id?: string;
  /** Base64 on every panel worth the name — see {@link decode}. */
  title?: string;
  /** Base64, the same. */
  description?: string;
  lang?: string;
  /** Wall clock with no zone, read only to work the offset out. */
  start?: string;
  /** Epoch seconds, **as a string**. */
  start_timestamp?: string | number;
  stop_timestamp?: string | number;
  has_archive?: number;
  /** True only at the moment of asking, and so never kept. */
  now_playing?: number;
}

/** The furthest any real UTC offset goes, either way. */
const MAX_OFFSET_MINUTES = 840;

/**
 * A panel's answer, as a list.
 *
 * *"Things that should be arrays are sometimes objects with numbered keys"* is
 * how the maintained client's own README puts it, and it is right. A panel that
 * answers `{"0":{…},"1":{…}}` is not broken enough to refuse.
 */
function asList<T>(value: unknown): T[] {
  if (Array.isArray(value)) {
    return value as T[];
  }

  return typeof value === 'object' && value !== null ? (Object.values(value) as T[]) : [];
}

/**
 * Base64 out of a panel, as text.
 *
 * **Not `atob`**, which the clients use and which yields latin1 — so every
 * non-ASCII title comes back mangled, which in a package that unions
 * language-tagged fields is most of the point of having them.
 *
 * Some panels do not encode at all, and decoding what was never encoded gives
 * mojibake rather than an error. So a value that does not survive the round
 * trip is taken as having been plain all along.
 */
function decode(value: string | undefined): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    return '';
  }

  const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
  const padless = (text: string): string => text.replace(/=+$/, '');

  return padless(Buffer.from(decoded, 'utf8').toString('base64')) === padless(trimmed)
    ? decoded
    : trimmed;
}

/** Where a listing's time is none: the year 9999 stands for no end, and milliseconds given for seconds are long past it. */
const NO_TIME = Date.UTC(9999, 0, 1) / 1000;

/** Epoch seconds out of a panel, which sends them as a string. */
function seconds(value: unknown): number | undefined {
  const at = typeof value === 'string' ? Number(value.trim()) : value;

  // `''` and `'0'` both occur, and `XmltvDate.from` throws on what is no time or
  // one past the year 9999 — which would take a whole channel down over one bad
  // listing.
  return typeof at === 'number' && at > 0 && at < NO_TIME ? at : undefined;
}

/**
 * What offset the panel wrote a listing in, from the listing itself.
 *
 * It gives both a wall clock (`start`) and the same instant as epoch seconds
 * (`start_timestamp`), so the difference between them *is* the offset — and it
 * is right across a DST boundary, where a configured zone would only be right
 * if it named the same place the panel is in.
 *
 * `undefined` where the two agree on nothing sensible, which leaves the time to
 * the zone the panel names, or to the run's, rather than to a guess.
 */
function offsetOf(listing: WireListing, at: number): number | undefined {
  const wall = Date.parse(`${(listing.start ?? '').trim().replace(' ', 'T')}Z`);

  if (!Number.isFinite(wall)) {
    return undefined;
  }

  const offset = Math.round((wall - at * 1000) / 60_000);

  return Math.abs(offset) <= MAX_OFFSET_MINUTES ? offset : undefined;
}

/**
 * A wire listing as a programme, or nothing if it cannot be one.
 *
 * `zone` is the panel's own, used only where the listing gave no wall clock to
 * work its offset out from — the derived one is per listing and right across a
 * DST boundary, which a zone name is only where it names the same place.
 */
function normalize(listing: WireListing, zone: string | undefined): XtreamProgramme | undefined {
  const at = seconds(listing.start_timestamp);
  const title = decode(listing.title);

  // A listing with no start is not a listing, and one with no title cannot be
  // written: `<title>` is the one child the DTD requires.
  if (at === undefined || title === '') {
    return undefined;
  }

  const offset =
    offsetOf(listing, at) ?? (zone ? xmltvZoneOffset(zone, new Date(at * 1000)) : undefined);
  // Through a `Date`, which every number of seconds makes: `from` reads one of six
  // or eight digits as a calendar date.
  const written = (time: number): XmltvDate =>
    XmltvDate.from(new Date(time * 1000), offset === undefined ? undefined : { offset });
  const stopAt = seconds(listing.stop_timestamp);
  const description = decode(listing.description);
  const language = listing.lang?.trim();

  return {
    ...(listing.id ? { id: String(listing.id) } : {}),
    ...(listing.epg_id ? { epgId: String(listing.epg_id) } : {}),
    title,
    ...(description ? { description } : {}),
    ...(language ? { language } : {}),
    start: written(at),
    ...(stopAt === undefined ? {} : { stop: written(stopAt) }),
    hasArchive: listing.has_archive === 1,
  };
}

/**
 * What a programme carries that a `<programme>` has no field for.
 *
 * The panel's own ids are how anything downstream asks it a further question,
 * and `hasArchive` is whether it can still be watched back. Exported so a hook
 * of your own can keep these and add to them rather than choosing between.
 */
export function xtreamProgrammeExtras(element: ProgrammeBuilder, programme: XtreamProgramme): void {
  element.extraAttributes({
    ...(programme.id ? { xtreamId: programme.id } : {}),
    ...(programme.epgId ? { xtreamEpgId: programme.epgId } : {}),
    ...(programme.hasArchive ? { catchup: 'yes' } : {}),
  });
}

/** The same for a channel: its category, its catchup window, when it appeared. */
export function xtreamChannelExtras(element: ChannelBuilder, channel: XtreamChannel): void {
  element.extraAttributes({
    ...(channel.tvArchive ? { catchup: 'yes' } : {}),
    ...(channel.tvArchiveDuration === undefined
      ? {}
      : { catchupDays: String(channel.tvArchiveDuration) }),
    ...(channel.addedAt === undefined ? {} : { added: String(channel.addedAt) }),
  });

  if (channel.category) {
    element.extra({ name: 'category', value: channel.category });
  }
}

/**
 * Where the panel's own timezone is kept — see {@link XtreamSiteOptions.dayZone}.
 *
 * The site's state rather than each channel's `data`, because it is one fact
 * about the panel and not a hundred copies of one about its channels. It is
 * learnt where everything else about the account is, when the channel list is
 * fetched, and read back by every request of every later run — including the
 * runs that take their channel list from `cacheChannels` and so never ask the
 * panel about itself again.
 *
 * A fallback, so its absence costs a listing that carries its own wall clock
 * nothing: a command holding no state at all — `epg try` without a cache — just
 * reads the offsets the panel wrote.
 */
const TIMEZONE = 'timezone';

/**
 * The panel's timezone, if it named one a `Intl` has heard of.
 *
 * A panel is as likely to answer `""`, `"UTC"` or something misspelt, and an
 * unknown zone throws where it is used rather than where it was read — which
 * would be a channel failing for a reason nothing names.
 *
 * Takes `unknown` because it guards both readings: what the panel answered, and
 * what comes back out of the state — a cache file, so a place a value can arrive
 * from having been hand edited or written by a version that knew different.
 */
function zoneOf(named: unknown): string | undefined {
  const zone = typeof named === 'string' ? named.trim() : '';

  if (!zone) {
    return undefined;
  }

  try {
    xmltvZoneOffset(zone, new Date());

    return zone;
  } catch {
    return undefined;
  }
}

/** How near an expiry has to be before a run says anything about it. */
const EXPIRY_WARNING_DAYS = 7;

/** Strip a query string, so a url in an error message carries no credentials. */
function withoutQuery(text: string): string {
  return text.replace(/\?\S*/g, '?…');
}

/**
 * An Xtream Codes panel as a site.
 *
 * ```ts
 * defineXtreamSite({
 *   site: 'panel.example',
 *   url: 'http://host:8080',
 *   username: process.env.PANEL_USER!,
 *   password: process.env.PANEL_PASS!,
 * })
 * ```
 *
 * Everything the panel says is kept: what the DTD has a place for goes there,
 * and what it does not becomes a provider extension, which `--no-extensions`
 * strips for a guide that has to validate. Two things are dropped rather than
 * kept — `now_playing`, true only at the instant of asking and a lie by the
 * time the guide is read, and `direct_source`, which carries the credentials.
 */
export function defineXtreamSite(
  options: XtreamSiteOptions,
): SiteConfig<XtreamProgramme[], 'days', XtreamChannel> {
  const {
    url,
    username,
    password,
    dayZone = 'source',
    categories = true,
    programmeExtras = xtreamProgrammeExtras,
    channelExtras = xtreamChannelExtras,
    ...site
  } = options;

  return defineSiteConfig<XtreamProgramme[], 'days', XtreamChannel>({
    ...site,
    // The calendar its days are filed on, which a run on another covers.
    dayZone,
    ky: kyWith(site.ky, (existing) => ({
      ...existing,
      prefix: url,
      // Merged rather than replaced by ky, so every call carries these without
      // a call site having to remember them.
      // Spread only where the caller gave an object; ky also accepts a string
      // or a `URLSearchParams`, neither of which spreads into one.
      searchParams: {
        ...(typeof existing?.searchParams === 'object' && !Array.isArray(existing.searchParams)
          ? (existing.searchParams as Record<string, string>)
          : {}),
        username,
        password,
      },
      hooks: {
        ...existing?.hooks,
        // The credentials are query parameters because that is the only place
        // this API takes them — which means ky's own error message would carry
        // the password into `request:failed`, into the text reporter's stderr,
        // and into the JSON reporter's `stack` and `cause`. Rewritten here so
        // it covers retries and anything added later, rather than per call.
        beforeError: [
          ...(existing?.hooks?.beforeError ?? []),
          ({ error }) => {
            error.message = withoutQuery(error.message);

            return error;
          },
        ],
      },
    })),
    batching: 'days',

    async channels({ http, warn, state }) {
      // First, and on its own: there is no sense asking a panel for channels it
      // has already refused you, and a panel that rate-limits or bans has one
      // fewer reason to.
      const about = await http.get('player_api.php').json<WireProfile>();
      const account = about.user_info;

      // What the panel says outright, rather than what an empty list implies.
      // `auth: 0` is a refusal; a status that is not active tells apart an
      // expired subscription from a banned one from a panel with nothing on it.
      if (account?.auth === 0 || (account?.status && account.status.toLowerCase() !== 'active')) {
        throw new GrabberError(
          `${site.site}: the panel refused the account — ${account.status ?? `auth ${String(account.auth)}`}${account.message ? `: ${account.message}` : ''}`,
        );
      }

      const expires = seconds(account?.exp_date);

      // The failure that otherwise looks like the guide mysteriously emptying.
      if (expires !== undefined) {
        const left = expires * 1000 - Date.now();
        // Rounded up, so an account with a few hours short of two days left is
        // said to have two rather than one: the point is to be believed, and a
        // number that undercounts by a day is the one nobody acts on.
        const days = Math.ceil(Math.abs(left) / 86_400_000);

        if (left < 0) {
          warn(`the account expired ${String(days)} ${days === 1 ? 'day' : 'days'} ago`);
        } else if (days <= EXPIRY_WARNING_DAYS) {
          warn(`the account expires in ${String(days)} ${days === 1 ? 'day' : 'days'}`);
        }
      }

      const [streams, named] = await Promise.all([
        http.get('player_api.php', { searchParams: { action: 'get_live_streams' } }).json(),
        categories
          ? http.get('player_api.php', { searchParams: { action: 'get_live_categories' } }).json()
          : Promise.resolve([]),
      ]);

      const list = asList<WireStream>(streams);
      const names = new Map(
        asList<{ category_id?: string; category_name?: string }>(named).map((category) => [
          String(category.category_id),
          category.category_name ?? '',
        ]),
      );

      const zone = zoneOf(about.server_info?.timezone);

      if (zone !== undefined) {
        state.set(TIMEZONE, zone);
      }

      const channels: GrabberChannel<XtreamChannel>[] = [];
      const seen = new Set<string>();
      let duplicates = 0;

      for (const stream of list) {
        const streamId = stream.stream_id;

        if (typeof streamId !== 'number') {
          continue;
        }

        // A panel leaves this `''`, `'0'` or absent about as often as it fills
        // it in, and the stream id is the only other thing identifying it.
        const declared = stream.epg_channel_id?.trim();
        const epgId = declared && declared !== '0' ? declared : undefined;
        const xmltvId = epgId ?? String(streamId);

        // SD, HD and FHD variants of one channel routinely share an
        // `epg_channel_id`. The cache is keyed by `(site, channel, day)`, so a
        // second one does not replace the first — it *appends*, and the guide
        // ends up with every programme twice.
        if (seen.has(xmltvId)) {
          duplicates++;
          continue;
        }

        seen.add(xmltvId);

        const categoryIds = asList<unknown>(stream.category_ids ?? []).map(String);
        const ids = categoryIds.length > 0 ? categoryIds : [String(stream.category_id ?? '')];
        const category = names.get(ids[0] ?? '');
        const archive = stream.tv_archive === 1;
        const duration = archive ? seconds(stream.tv_archive_duration) : undefined;
        const addedAt = seconds(stream.added);
        const name = stream.name ?? xmltvId;

        channels.push({
          xmltvId,
          siteId: String(streamId),
          name,
          ...(stream.stream_icon ? { logo: stream.stream_icon } : {}),
          ...(typeof stream.num === 'number' ? { preset: String(stream.num) } : {}),
          data: {
            id: String(streamId),
            name,
            ...(typeof stream.num === 'number' ? { number: stream.num } : {}),
            ...(stream.stream_icon ? { logo: stream.stream_icon } : {}),
            ...(epgId ? { epgId } : {}),
            tvArchive: archive,
            ...(duration === undefined ? {} : { tvArchiveDuration: duration }),
            ...(addedAt === undefined ? {} : { addedAt }),
            categoryIds: ids.filter((id) => id !== ''),
            ...(category ? { category } : {}),
          },
        });
      }

      // Asked *after* the mapping rather than of the raw payload, because the
      // shapes a panel refuses credentials with are not all empty: `[]`, `{}`,
      // and `{"user_info":{"auth":0}}` — all at HTTP 200, so nothing threw and
      // the last of them even survives `asList`. What they have in common is
      // that no channel came out. Left alone this reads as "the panel has no
      // channels" and publishes an empty guide; thrown, the site is counted
      // failed and said out loud, which is the truth.
      if (channels.length === 0) {
        throw new GrabberError(
          `${site.site}: the panel listed no channels — check the username and password, which it answers 200 to when they are wrong`,
        );
      }

      // Counted rather than named one at a time: a panel with a dozen quality
      // variants of everything would otherwise bury the run.
      if (duplicates > 0) {
        warn(
          `${duplicates} ${duplicates === 1 ? 'channel shares an epg id' : 'channels share an epg id'} with one already taken, and ${duplicates === 1 ? 'was' : 'were'} left out`,
        );
      }

      return channels;
    },

    async request({ channel, http, state }) {
      const payload = await http
        .get('player_api.php', {
          searchParams: { action: 'get_simple_data_table', stream_id: channel.siteId },
        })
        .json<{ epg_listings?: unknown }>();

      // Once for the response, not once per listing: it comes back out of a
      // cache file, so it is checked rather than trusted, and that check is an
      // `Intl` lookup.
      const zone = zoneOf(state.get(TIMEZONE));

      return asList<WireListing>(payload?.epg_listings)
        .map((listing) => normalize(listing, zone))
        .filter((listing): listing is XtreamProgramme => listing !== undefined);
    },

    parseDay({ payload, day, programme, timeZone }) {
      const programmes: ProgrammeBuilder[] = [];

      for (const item of payload) {
        // One call brings a channel's whole table and `parseDay` is asked for
        // one day of it at a time — filed by where it *starts*, so a programme
        // running through midnight stays in the entry already cached for it
        // rather than moving when the next day is refetched.
        if (dayOf(item.start, dayZone, timeZone) !== day) {
          continue;
        }

        const built = item.language
          ? programme(item.start, item.title, { lang: item.language })
          : programme(item.start, item.title);

        if (item.stop !== undefined) {
          built.stop(item.stop);
        }

        if (item.description !== undefined) {
          built.desc(item.description, item.language);
        }

        if (programmeExtras !== false) {
          programmeExtras(built, item);
        }

        programmes.push(built);
      }

      return programmes;
    },

    channelInfo(channel, element) {
      // The caller's own `channelInfo` is composed with rather than replaced:
      // it is handed an `element` whose builder already carries the panel's
      // extras, so it adds to them exactly as it would to the defaults.
      const withExtras: ChannelElement = (displayName) => {
        const built = element(displayName);

        if (channelExtras !== false && channel.data !== undefined) {
          channelExtras(built, channel.data);
        }

        return built;
      };

      return site.channelInfo ? site.channelInfo(channel, withExtras) : withExtras();
    },
  });
}
