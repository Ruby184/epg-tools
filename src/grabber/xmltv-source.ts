/**
 * A published guide as a source: point at an `xmltv.xml.gz` and grab it.
 *
 * No site config to write, because there is nothing to work out — the format is
 * the one this package already parses, and the only questions are where the
 * document is and which channels of it you want. What it does with that:
 *
 * - **streams** it through the parser rather than reading it in, so a 90 MiB
 *   guide costs what one channel of it costs;
 * - **splits** it by channel-day and writes each one as it becomes complete,
 *   which is what makes those entries mergeable with any other site's;
 * - **discovers** its channels from the head of the document, so a guide is a
 *   source with nothing written down at all;
 * - **asks whether it changed** on later runs, so an unchanged guide is a `304`
 *   rather than a download.
 *
 * Only the first of those is written here. Finding the document, fetching it
 * once for both passes and asking whether it changed are this file's business;
 * reading the bytes, reckoning the days and cutting the document into
 * channel-days live in `xmltv-document.ts`, which knows nothing about where a
 * document came from — which is what lets a playlist's guide and a program's
 * stdout be read the same way.
 */

import type { CompressionFormat } from '../core/output.js';
import { parseXmltvStream } from '../xmltv/main.js';
import type { XmltvChannel, XmltvParseOptions } from '../xmltv/types.js';
import {
  asGrabberChannel,
  documentBytes,
  splitXmltvDocument,
  xmltvChannelInfo,
  type XmltvDayZone,
} from './xmltv-document.js';
import { unrevalidated } from './revalidate.js';
import type {
  ChannelsSource,
  GrabberChannel,
  StreamContext,
  StreamedChannelDay,
  StreamSiteConfig,
} from './types.js';

/**
 * Where the document is: a url, or a call that works it out when first asked.
 *
 * The second form is for a source that has to be read to find out — an M3U
 * playlist naming its guide in `x-tvg-url`, which is what
 * {@link defineM3uSite} is built on. It is handed the site's own HTTP client so
 * that lookup goes out with the site's headers, proxy and retry, and its answer
 * is kept for ten minutes, which the channel pass and the grab share.
 */
export type XmltvUrlSource =
  | string
  | ((ctx: { http: StreamContext['http']; signal?: AbortSignal }) => string | Promise<string>);

export interface XmltvSiteOptions<TData = XmltvChannel> extends Omit<
  StreamSiteConfig<TData>,
  'stream' | 'channels'
> {
  /** Where the document is, or how to find out. */
  url: XmltvUrlSource;
  /**
   * The channels to take from it, mapping `siteId` (the document's `<channel
   * id>`) to the id you want in the output.
   *
   * Left out, every channel the document declares is taken as itself — its
   * `<channel>` element kept in `data` and written back out unchanged, display
   * names, icons, urls and all. Which is the whole of what makes a published
   * guide a source with nothing written down.
   */
  channels?: ChannelsSource<TData>;
  /** Which day a programme belongs to. Defaults to `source`. */
  dayZone?: XmltvDayZone;
  /**
   * What the document is compressed with.
   *
   * Sniffed by default, which is the only thing that works: `Content-Encoding`
   * says what the origin claimed rather than what the bytes are now — `fetch`
   * decodes gzip, `br` and `zstd` before this ever sees them and leaves the
   * header on — and a `.gz` name is no better, since a server may serve one
   * `Content-Encoding: gzip` and hand over plain XML.
   *
   * Brotli is the exception: it has no magic number, so a brotli document must
   * be named here (or by a `.br` url, or an `application/x-brotli` type).
   */
  compression?: CompressionFormat | false;
  /**
   * Passed to the parser: `timezones` for named zones, `tolerateMissingId`.
   * Not `channels`: which channels are kept is what `channels` above says.
   */
  parse?: Omit<XmltvParseOptions, 'channels'>;
  /**
   * Whether the document groups each channel's programmes together.
   *
   * `grouped` (the default) writes a channel-day as soon as the document moves
   * on to another channel, so what is held is one channel's worth. A document
   * that turns out to be ordered by time instead is noticed and held from there
   * on — correct either way, and said in the log.
   *
   * `any` starts held, for a source known to be time-ordered: no warning, no
   * second write, and the whole document in memory while it parses.
   */
  order?: 'grouped' | 'any';
}

/**
 * `look`, with what it found kept for ten minutes.
 *
 * A run asks twice, for its channels and for its guide, and a `tv_grab_*`
 * program looks for new channels before that: one reading of a playlist does
 * for them all, even where another site holds the guide up for a while. No
 * longer than that, since a server does every grab in one process, and the next
 * one is to look again. A failure is *not* kept, so a lookup that fell over on
 * a dropped connection is tried again by the next pass.
 */
export function keptBriefly<TContext, T>(
  look: (ctx: TContext) => Promise<T>,
): (ctx: TContext) => Promise<T> {
  let found: Promise<T> | undefined;
  let askedAt = 0;

  return (ctx) => {
    if (found === undefined || Date.now() - askedAt >= 10 * 60_000) {
      askedAt = Date.now();
      found = look(ctx).catch((error: unknown) => {
        found = undefined;

        throw error;
      });
    }

    return found;
  };
}

/**
 * A published XMLTV guide as a site.
 *
 * ```ts
 * export default defineConfig({
 *   sites: [defineXmltvSite({ site: 'iptv-org', url: 'https://example.test/guide.xml.gz' })],
 *   output: 'guide.xml',
 * });
 * ```
 */
export function defineXmltvSite<TData = XmltvChannel>(
  options: XmltvSiteOptions<TData>,
): StreamSiteConfig<TData> {
  const {
    url,
    channels,
    dayZone = 'source',
    compression,
    parse,
    order = 'grouped',
    ...site
  } = options;

  /**
   * Where the document is.
   *
   * Kept because both passes ask, and a lookup can be a whole request of its
   * own — reading an M3U playlist to find its `x-tvg-url`, say. Asked outright,
   * whatever the guide itself is asked with: a 304 to it would be taken for the
   * guide's, and says nothing of that.
   */
  const locate = keptBriefly((ctx: { http: StreamContext['http']; signal?: AbortSignal }) =>
    unrevalidated(async () => (typeof url === 'function' ? url(ctx) : url)),
  );

  /** One request for the document, the same way for both passes. */
  const fetchDocument = async (
    http: StreamContext['http'],
    signal?: AbortSignal,
  ): Promise<{ response: Response; at: string }> => {
    const at = await locate({ http, ...(signal ? { signal } : {}) });

    return {
      response: await http.get(at, {
        // A guide is a long download; ky's ten seconds is for an API call.
        timeout: false,
        ...(signal ? { signal } : {}),
      }),
      at,
    };
  };

  return {
    // Both on by default, and both about the same thing: a published guide is
    // one file that changes once a day at most, and asking for it again is the
    // expensive thing this site does.
    cacheChannels: true,
    conditionalGet: true,
    ...site,
    // The calendar its days are filed on, which a run on another covers.
    dayZone,
    channels:
      channels ??
      (async ({ http, signal }): Promise<GrabberChannel<TData>[]> => {
        // The DTD puts every `<channel>` before the first `<programme>`, so the
        // head of the document is the whole channel list — and stopping there
        // stops the download. Measured on a 200,000-programme guide: 200
        // channels in hand after one 16 KiB chunk.
        const stop = new AbortController();
        const found: GrabberChannel<XmltvChannel>[] = [];

        try {
          const { response, at } = await fetchDocument(
            http,
            signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
          );

          for await (const event of parseXmltvStream(documentBytes(response, at, compression), {
            ...parse,
            ...(signal ? { signal } : {}),
          })) {
            if (event.type === 'channel') {
              found.push(asGrabberChannel(event.value));
            } else if (event.type === 'programme') {
              break;
            }
          }
        } finally {
          stop.abort();
        }

        return found as GrabberChannel<TData>[];
      }),
    channelInfo: site.channelInfo ?? xmltvChannelInfo,
    async *stream(ctx): AsyncGenerator<StreamedChannelDay<TData>> {
      const { channelDays, http, signal, warn, timeZone } = ctx;

      // Through the queue, so the site's `rateLimit` spaces this against
      // whatever else it is doing and a slow-down holds it — and only the fetch,
      // since the body goes on arriving while the document is parsed and a slot
      // held for all of that would be a slot held for the whole run.
      const { response, at } = await ctx.paced(({ signal: taskSignal }) =>
        fetchDocument(http, taskSignal ?? signal),
      );

      yield* splitXmltvDocument<TData>(documentBytes(response, at, compression), {
        channelDays,
        warn,
        ...(signal ? { signal } : {}),
        dayZone,
        timeZone,
        ...(order === undefined ? {} : { order }),
        ...(parse === undefined ? {} : { parse }),
      });
    },
  };
}
