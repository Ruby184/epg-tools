/**
 * `epg try` — one site, one channel, one day, with the working shown.
 *
 * What a site author actually needs while writing one: the request that went
 * out, the bytes that came back, and the programmes those bytes parsed to. A
 * grab shows none of it. `--verbose` says a request was made and how long it
 * took, and the framework genuinely does not know more than that — a site
 * builds its own url inside its own `request`, through the client it was given,
 * so nothing above it ever sees one.
 *
 * Which is why the client is what gets instrumented. Hooks on the site's own ky
 * instance are the only place a url exists, and they are composed the way
 * `revalidationHooks` composes: ours around the site's, never instead of them.
 * What a `POST` sent is shown too — for a site that asks its questions in a
 * body rather than a path, that *is* the request — scrubbed of anything that
 * looks like a password or a token on the way out.
 *
 * Nothing is written, and the only store opened keeps nothing: a site's state
 * is held over `NoCacheDriver`, so its channel list and the request after it
 * share one bag for the length of the command and none of it outlives the
 * command. Trying a site cannot poison the guide a run would build — and, just
 * as important, cannot make the next run think the day is already done. A site
 * that keeps its channel list between runs is asked for it afresh here, which
 * is what trying it means.
 */

import type { KyInstance, KyRequest, Options as KyOptions } from 'ky';
import type { Writable } from 'node:stream';
import { CacheManager } from '../cache/manager.js';
import { NoCacheDriver } from '../cache/no-cache-driver.js';
import { resolveConfigSource, type ConfigSource } from '../config.js';
import { dayIn } from '../core/days.js';
import { GrabberError } from '../core/error.js';
import { writeFlushed } from '../core/streams.js';
import { kyWith, resolveChannels, siteHttp } from '../grabber/channels.js';
import { parseContext, requestContext, streamContext } from '../grabber/context.js';
import { planRequests } from '../grabber/planner.js';
import { LABELS } from '../grabber/labels.js';
import { callLabel, pacedLabels, resolveSite } from '../grabber/site.js';
import { Memory } from '../grabber/remember.js';
import { SiteStateHandle } from '../grabber/state.js';
import type {
  AnySiteConfig,
  GrabberChannel,
  PacedOptions,
  ParsedProgramme,
} from '../grabber/types.js';
import { ProgrammeBuilder } from '../xmltv/builder.js';
import { serializeProgramme } from '../xmltv/serialize.js';
import type { XmltvProgramme } from '../xmltv/types.js';
import { count } from '../core/count.js';

/** How much of a payload is shown when nothing says otherwise. */
const PAYLOAD_PREVIEW = 2000;

export interface TryOptions {
  /**
   * The day, as `YYYY-MM-DD` on the site's own calendar. Defaults to the first
   * day a run would ask the site for: today, or — for a site keeping another
   * calendar — the day of that calendar the run's today begins on, until that
   * day is over there too.
   */
  day?: string;
  /** Show the payload whole, however long it is. */
  raw?: boolean;
  signal?: AbortSignal;
}

/**
 * Where a call's own record is kept while it is in the air.
 *
 * On `ky`'s `context`, which is the one thing a call carries through every hook
 * of its own and shares with nobody: the hook that records a request, the hook
 * that starts a retry and the hook that times the answer are handed the same
 * object, whatever the site's own hooks do in between.
 *
 * Named rather than a symbol, since `context` is typed as string-keyed and
 * reaching past that is a cast on every read — and the name is this package's
 * own, so a site keeping its own context there has nothing to collide with.
 */
const CALL = 'epg-tools:try:call';

/**
 * One call as it happened, however many times it had to be made.
 *
 * A retry is the same call to the same url with the same body, so it reads as
 * another line under the one heading rather than as another request — which is
 * also how somebody reading this tells "it answered slowly" from "it answered
 * `503` twice and then answered".
 */
interface Call {
  method: string;
  url: string;
  /** What was sent, where anything was — scrubbed, and cut short. */
  body?: string;
  /** One per time it went out, in order. */
  attempts: Attempt[];
}

/**
 * What `ky` hands a hook, of which only the call's own bag matters here.
 *
 * `context` as `ky` declares it: "arbitrary contextual data", string-keyed, and
 * an object on every call whether or not the caller passed one.
 */
interface KyContext {
  context: Record<string, unknown>;
}

/** One attempt at a call, which only the client can say. */
interface Attempt {
  status?: number;
  /** When it went out, so the answer can be timed against it. */
  at: number;
  ms: number;
  bytes?: number;
  type?: string;
}

/** The site named, or a message naming the ones there are. */
function siteNamed(sites: AnySiteConfig[], name: string): AnySiteConfig {
  const found = sites.find((site) => site.site === name);

  if (found !== undefined) {
    return found;
  }

  const known = sites.map((site) => site.site).join(', ');

  throw new GrabberError(
    `No site "${name}" in the config${known === '' ? '' : ` (it has: ${known})`}`,
  );
}

/**
 * The channel named, by either of its two ids.
 *
 * Both, because a site author holds both and should not have to remember which
 * one this command wants — `xmltvId` is what the guide calls it and `siteId` is
 * what the source does.
 */
function channelNamed(channels: GrabberChannel[], name: string): GrabberChannel {
  const found = channels.find((channel) => channel.xmltvId === name || channel.siteId === name);

  if (found !== undefined) {
    return found;
  }

  const known = channels
    .slice(0, 10)
    .map((channel) => channel.xmltvId)
    .join(', ');

  throw new GrabberError(
    `No channel "${name}" on this site (${channels.length} known${known === '' ? '' : `: ${known}${channels.length > 10 ? ', …' : ''}`})`,
  );
}

/**
 * Hooks that record what went out and what came back, around the site's own.
 *
 * Ours first on the way out and last on the way back, so a site's own hooks see
 * a request before we have described it and a response before we have measured
 * it — the same ordering `revalidationHooks` keeps, and for the same reason:
 * what is reported should be what the site actually sent and received.
 */
/** How much of a request body is worth showing. */
const BODY_SHOWN = 300;

/**
 * What a request carried, where it carried anything.
 *
 * A `POST` site's body *is* the question it asked — which station-days, which
 * programme ids — and a command whose purpose is "the request that went out"
 * was showing the url and nothing else. Read from a clone, so the body the
 * site sends is untouched.
 *
 * Scrubbed on the way through, by the two rules the adapters use on their own
 * errors: a long run of hex is a password hash or a token, and a JSON field
 * called one of those is the same thing spelled out. This command prints a url
 * with credentials in it on purpose — that is what trying a site means — but
 * there is no reason to add a second copy in the body.
 */
async function sent(request: KyRequest): Promise<{ body?: string }> {
  if (request.body === null || request.method === 'GET' || request.method === 'HEAD') {
    return {};
  }

  try {
    const text = await request.clone().text();

    if (text === '') {
      return {};
    }

    const clean = text
      .replaceAll(/\b[0-9a-f]{32,}\b/gi, '…')
      .replaceAll(/("(?:password|token|secret)"\s*:\s*)"[^"]*"/gi, '$1"…"');

    return {
      body:
        clean.length > BODY_SHOWN
          ? `${clean.slice(0, BODY_SHOWN)}… (${String(clean.length)} chars)`
          : clean,
    };
  } catch {
    // A body that cannot be read twice is not worth failing a command over.
    return {};
  }
}

function recordingHooks(hooks: KyOptions['hooks'], into: Call[]): NonNullable<KyOptions['hooks']> {
  return {
    ...hooks,
    beforeRequest: [
      async ({ request, options }) => {
        const call: Call = {
          method: request.method,
          url: request.url,
          ...(await sent(request)),
          attempts: [],
        };

        into.push(call);
        rememberCall(options, call);
        beginAttempt(call);
      },
      ...(hooks?.beforeRequest ?? []),
    ],
    beforeRetry: [
      ...(hooks?.beforeRetry ?? []),
      // `beforeRequest` runs once a *call*, so without this a retried request
      // is one line covering every attempt of it, timed from the first. `epg
      // try` is where somebody is looking to find out why a site is slow or
      // flaky, and three attempts is the answer.
      ({ options }) => {
        const call = recordedCall(options);

        if (call !== undefined) {
          beginAttempt(call);
        }
      },
    ],
    afterResponse: [
      ...(hooks?.afterResponse ?? []),
      async ({ options, response }) => {
        // The call this very request belongs to, rather than the last record
        // whose url looks right: `ky` hands this hook a different `Request`
        // object from the one `beforeRequest` saw, so a `WeakMap` keyed on it
        // timed every request at 0ms — and matching on the url instead times
        // the wrong one as soon as a site asks for the same url twice at once.
        const attempt = recordedCall(options)?.attempts.at(-1);

        if (attempt !== undefined) {
          attempt.ms = Date.now() - attempt.at;
          attempt.status = response.status;

          const type = response.headers.get('content-type');

          if (type !== null) {
            attempt.type = type;
          }

          // The clone ky hands this hook is what makes reading it safe: the
          // site still gets an unread body, which is the whole point of being
          // given a clone rather than the response.
          const length = response.headers.get('content-length');

          attempt.bytes =
            length !== null ? Number(length) : (await response.clone().arrayBuffer()).byteLength;
        }

        return response;
      },
    ],
  };
}

/** The call this request belongs to, where one was recorded — see {@link CALL}. */
const recordedCall = (options: KyContext): Call | undefined =>
  options.context[CALL] as Call | undefined;

/** Leave it where every hook after this one will find it. */
const rememberCall = (options: KyContext, call: Call): void => {
  options.context[CALL] = call;
};

/** Another attempt at this call, going out now. */
function beginAttempt(call: Call): void {
  call.attempts.push({ at: Date.now(), ms: 0 });
}

function bytes(value: number | undefined): string {
  if (value === undefined) {
    return '';
  }

  return value < 1024 ? `${value} B` : `${(value / 1024).toFixed(1)} KB`;
}

/** Whatever a payload is, as something a person can look at. */
function shown(payload: unknown, raw: boolean): string {
  const text =
    typeof payload === 'string'
      ? payload
      : (JSON.stringify(payload, undefined, 2) ?? String(payload));

  if (raw || text.length <= PAYLOAD_PREVIEW) {
    return text;
  }

  return `${text.slice(0, PAYLOAD_PREVIEW)}\n… ${text.length - PAYLOAD_PREVIEW} more characters (--raw for all of it)`;
}

function indent(text: string, pad = '    '): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? line : `${pad}${line}`))
    .join('\n');
}

/** What a parse produced, as the guide would carry it. */
function built(parsed: ParsedProgramme[]): XmltvProgramme[] {
  return parsed
    .map((entry) => (entry instanceof ProgrammeBuilder ? entry.build() : entry))
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}

/**
 * Put one channel-day of one site through the whole path, and say what happened
 * at every step.
 */
export async function tryChannelDay(
  source: ConfigSource,
  siteName: string,
  channelName: string,
  stdout: Writable,
  options: TryOptions = {},
): Promise<number> {
  const config = await resolveConfigSource(source);
  const site = siteNamed(config.sites, siteName);
  const now = new Date();

  // The same reading a run makes, so a site that a run would refuse is refused
  // here in the same words — one day of window, since that is what this is.
  const resolved = resolveSite(
    site,
    { days: 1 },
    dayIn(now, config.timeZone),
    config.timeZone,
    now,
  );
  // The day a run would ask for first, on the site's own calendar.
  const day = options.day ?? resolved.window[0]!;

  const lines: string[] = [];
  const says = {
    log: (message: string) => lines.push(`    [log]  ${message}`),
    warn: (message: string) => lines.push(`    [warn] ${message}`),
  };
  const pacedLabel = pacedLabels(site.site, says.warn);

  const calls: Call[] = [];
  const http: KyInstance = siteHttp(
    {
      ...site,
      ky: kyWith(site.ky, (existing) => ({
        ...existing,
        hooks: {
          ...recordingHooks(existing?.hooks, calls),
          // A call's own label checked as a run's client checks it, so a
          // label a run would refuse is refused here too.
          init: [
            ...(existing?.hooks?.init ?? []),
            (callOptions) => {
              callLabel(pacedLabel, callOptions, LABELS.paced);
            },
          ],
        },
      })),
    },
    options.signal,
  );

  // A handle over a store that keeps nothing, which is not the same as no
  // handle at all: the bag it hands out lives as long as this command, so what
  // the site learns while fetching its channel list is there for the request
  // being tried — exactly as in a run, and remembered afterwards by neither.
  const state = SiteStateHandle.open(new CacheManager({ driver: new NoCacheDriver() }), site.site);

  const channels = await resolveChannels(site, {
    http,
    says,
    state,
    timeZone: config.timeZone,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const channel = channelNamed(channels, channelName);

  await writeFlushed(stdout, `${site.site} → ${channel.xmltvId} on ${day}\n`);

  // Through the planner, so batching behaves exactly as it would in a run — a
  // site that asks for a week at a time is asked for a week here too, and what
  // it does with one day of it is the thing being tried.
  const [request] = planRequests({
    channels: [channel],
    window: [day],
    stale: [{ channel, day }],
    batching: resolved.batching,
  });

  if (request === undefined) {
    throw new GrabberError(`Nothing to ask for ${channel.xmltvId} on ${day}`);
  }

  const deps = {
    http,
    state: await state.bag(),
    says,
    ...(options.signal ? { signal: options.signal } : {}),
    // What a request, a pass or a parse asks for of its own simply runs: there
    // is no queue to pace it against, since this is the only thing happening. Its
    // label is checked as a run checks it, so what works here works there,
    // though nothing here counts by it.
    paced: <T>(
      task: (slot: { signal?: AbortSignal | undefined }) => Promise<T>,
      labelled?: PacedOptions,
    ): Promise<T> => {
      pacedLabel(labelled, LABELS.paced);

      return task({ ...(options.signal ? { signal: options.signal } : {}) });
    },
    timeZone: config.timeZone,
    dayZone: resolved.dayZone,
    // Over a store that keeps nothing, as `state` is: remembered for as long
    // as this command, so a parse asking twice sees the first answer, and by
    // no run after it.
    memory: new Memory(state, site.site, now),
  };

  const began = Date.now();
  let parsed: ParsedProgramme[];
  let payload: unknown;

  if (resolved.isStreaming) {
    const wanted: ParsedProgramme[] = [];

    for await (const emission of resolved.config.stream(streamContext(request, deps))) {
      if (emission.channel.xmltvId !== channel.xmltvId || emission.day !== day) {
        continue;
      }

      if (emission.error !== undefined) {
        // Failed, as a parse that throws fails it.
        throw emission.error;
      }

      if (emission.unchanged === true) {
        // Which a try cannot honour: there is nothing cached to keep, because
        // nothing here has a cache worth the name.
        says.warn('the pass said this channel-day is unchanged, so it sent no programmes');
        continue;
      }

      wanted.push(...emission.programmes);
    }

    parsed = wanted;
    payload = `(a stream site: ${wanted.length} programmes came out of the pass)`;
  } else {
    payload = await resolved.config.request(requestContext(request, resolved.batching, deps));
    parsed = await resolved.config.parseDay(parseContext(channel, day, payload, deps));
  }

  const programmes = built(parsed);
  const out: string[] = [''];

  for (const call of calls) {
    out.push(`  ${call.method} ${call.url}`);

    if (call.body !== undefined) {
      out.push(`    ↑ ${call.body}`);
    }

    for (const attempt of call.attempts) {
      const said = [
        attempt.status === undefined ? 'no response' : String(attempt.status),
        `${attempt.ms}ms`,
        bytes(attempt.bytes),
        attempt.type,
      ]
        .filter((part) => part !== undefined && part !== '')
        .join(', ');

      out.push(`    → ${said}`);
    }
  }

  if (calls.length === 0) {
    // Which is not a failure: a site may answer from something it already has.
    out.push('  (no request was made)');
  }

  out.push('', '  payload', indent(shown(payload, options.raw === true)), '');
  out.push(...lines);

  if (lines.length > 0) {
    out.push('');
  }

  out.push(`  ${count(programmes.length, 'programme')} in ${Date.now() - began}ms`);

  for (const programme of programmes) {
    // Deliberately unshaped: no `outputOptions`, no profile, whatever the
    // config says. This command answers "what did this site produce for this
    // channel-day", which is what lands in the cache — and a profile shapes the
    // *guide*, several steps later. Showing a reshaped programme here would
    // misattribute the reshaping to the site's own parsing, which is the one
    // thing this command exists to show plainly.
    out.push(indent(serializeProgramme(programme, { indent: 2 }).trimEnd(), '  '));
  }

  await writeFlushed(stdout, `${out.join('\n')}\n`);

  // A day that parsed to nothing is the commonest thing a site author is here
  // to look at, and it is not an error — but it is not a success either, and a
  // shell loop over channels should be able to tell.
  return programmes.length > 0 ? 0 : 1;
}
