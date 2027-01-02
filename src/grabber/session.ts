/**
 * One site's pacing and state for the length of a run — what its channel list
 * is fetched through as much as its days.
 *
 * A run that settles every list before it grabs — `build`, and a grab with a
 * selection or a `cover` to apply — used to fetch each list on a client of its
 * own: no queue, no `rateLimit`, no hold on a `429`, so the first request for a
 * day could land on the heels of the list fetch the source had just objected
 * to. And on a state handle of its own, so under `NoCacheDriver` whatever the
 * site's `channels` learnt — a token, a time zone — was gone before the first
 * request. A session opened when the list is settled and carried on by the grab
 * makes that fetch the first request of the site's turn, as it is when the grab
 * resolves the list itself.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  replaceOption,
  TimeoutError,
  type BeforeErrorHook,
  type InitHook,
  type KyInstance,
  type Options as KyOptions,
} from 'ky';
import type { CacheStore } from '../cache/types.js';
import { causes, failureOf } from '../core/error.js';
import {
  emitOf,
  noRequests,
  silent,
  type Emit,
  type EpgEventInput,
  type GrabCounts,
  type MeasuredTime,
  type RequestCounts,
} from '../core/events.js';
import { SiteClock, timeSpent, type TimeSink } from './clock.js';
import { sitePacing, type SitePacing } from './pacing.js';
import { holdingNothing, type Away } from './remember.js';
import { isUnchanged } from './revalidate.js';
import { callLabel, defaultRequestLabel, pacedLabels, requestLabelOf } from './site.js';
import { SiteStateHandle } from './state.js';
import type { AnySiteConfig } from './types.js';

/** Told of each request as it is done: what it was for, and what it came to. */
export type RequestSink = (label: string, done: RequestCounts) => void;

/**
 * How many labels a site's requests may come under without a word. One more,
 * and it is told a label names a kind of request, not one — each is a key of
 * `requestsBy` and a name on its line, and a site naming its requests by url
 * would make thousands. Told once, and every one still counted.
 */
export const MANY_LABELS = 64;

export interface SiteSession {
  /** The site's request queue, and the client {@link http} is made from, with what it is told. */
  readonly pacing: SitePacing;
  /**
   * The site's client, each call through it paced: each attempt one task of
   * the site's queue, as its caller — see {@link calling} — asks, held until
   * it is answered and not while its body is read, and counted under its
   * label. Inside a slot already held, a {@link send}'s, a call runs
   * under that slot. A call's `timeout`, the site's or its own, is applied to
   * each attempt once its turn has come — never to its wait for one, nor to
   * its body once it is answered, as ky's is not.
   */
  readonly http: KyInstance;
  /** What the site remembers, read once and saved by whoever is done with it. */
  readonly state: SiteStateHandle;
  /**
   * Requests sent through {@link send} and {@link http}, the list fetch
   * included, and how long they spent waiting on the source, pacing not
   * included — by `label`, with what failed them: a copy, for `site:done`.
   * {@link totalOf} adds them up.
   */
  readonly requestsBy: Record<string, RequestCounts>;
  /**
   * From its first request asked for to its last answered, waiting on its
   * pacing included — the wall clock of what it sent, which is a site's own
   * where its requests were all it did, as a list settled before the grab's.
   */
  readonly spanMs: number;
  /**
   * Where the site's time goes, its requests' share of it measured here, its
   * pacing's by {@link pacing}, and the rest by whoever runs its turn — see
   * `site:done`'s `msBy`.
   */
  readonly clock: SiteClock;
  /**
   * One request through the queue, counted and timed under `label` — handed
   * the queue's own signal, which is the run's.
   *
   * Timed from inside the task rather than from the call: what a site waited
   * for a slot is pacing, not the source, and adding it in
   * would make a site paced to one request a second look like a site answering
   * in a second. Counted as its turn comes, so one a cancel dropped before it
   * is not, and one under way when the cancel came is; its time and how it
   * failed once it is done. A failure is read where the task throws it, so a
   * `404` the site goes on to catch is counted all the same.
   */
  send<T>(
    task: (slot: { signal?: AbortSignal | undefined }) => Promise<T>,
    options: { label: string; priority?: number },
  ): Promise<T>;
  /**
   * Run `task` as `caller`: each call it makes through {@link http} counted
   * under its label, queued at its priority, and waited for by its `away`.
   */
  calling<T>(caller: Caller, task: () => T): T;
  /**
   * Whether what is running now holds a turn of the site's queue — a `paced`
   * task's — which no {@link Away} lets go of: what it waits on must not need
   * a turn of its own.
   */
  holding(): boolean;
  /**
   * `caller` back with what it holds, from every call it still has open —
   * one ky ended without a word, or one it never waited for — as its work
   * ends: before a parse's write, which is local work as much as its parse.
   */
  settle(caller: Caller): Promise<void>;
  /**
   * Run `task` as whoever is calling, but with its calls ahead of the planned
   * requests' — an ask of `remember`'s, which others may be waiting on.
   */
  ahead<T>(task: () => T): T;
  /**
   * A request's label, checked — as `paced` and ky's `context.label` give it,
   * or the fallback where it gives none. One per site, so a mistake is said
   * once wherever it is made.
   */
  readonly labelOf: ReturnType<typeof pacedLabels>;
  /**
   * Be part of `run` from here: its `requested` told what has been counted so
   * far, and of every request after, and its `emit` what the session says —
   * for a session opened before the run it reports to, as one settling a
   * channel list is. Its time is read off its {@link clock} by whoever says
   * the site is done.
   */
  joinRun(run: { requested: RequestSink; emit: Emit }): void;
}

/** Who calls through a site's client — a planned request, a parse, a pass — and how. */
export interface Caller {
  /** What its calls are counted under, where a call names none of its own. */
  label: string;
  /** Its calls' place in the site's queue: ahead of the planned requests at 1. */
  priority: number;
  /**
   * Its calls' place once its first has gone out, where that differs: a
   * planned request under way, finished before another is begun.
   */
  onward?: number;
  /** How it waits for a call without holding what it holds — a parse, its `localWork` slot. */
  away: Away;
}

/** Inside a slot already held — a `send`'s — where a call runs under it. */
const HELD = Symbol('held');

/** Who is calling through a site's client, as each call is made. */
const calling = new AsyncLocalStorage<Caller | typeof HELD>();

/**
 * One call through a site's client, however many attempts it takes: what it is
 * counted under, whether an attempt of it has been sent — a retry is no
 * request of its own — and its `timeout`, which each attempt is given once its
 * turn comes rather than ky's, which would count its wait for one.
 *
 * Made by ky's `init` hook, which runs once a call, and carried to each
 * attempt's `fetch` as an option of the call's: ky hands `fetch` every option
 * it does not know. Not kept by the `Request` an attempt is made with, which a
 * hook may hand ky a copy of — a token refreshed in `beforeRetry` — and ky
 * itself does for an `onUploadProgress`. A string, not a symbol: ky reads the
 * options it hands on by `Object.keys`.
 */
interface Call {
  label: string;
  sent: boolean;
  timeout: number | false;
  /**
   * Whether its caller stays away across the call's attempts, rather than
   * coming back with each answer: only where ky is sure, for an answer that
   * is not ok, to retry or to fail the call in `beforeError` — it throws for
   * every one, and no `afterResponse` hook can hand on one of its own. Where
   * it is not sure, the caller is back with each answer, and away again for
   * a retry.
   */
  across: boolean;
  /**
   * Whether it can be given up before the run is — a signal of its own, a
   * `totalTimeout` — and so waits for its turn on its own signal: one given
   * up while it waits then leaves the queue, rather than spending a turn of
   * the site's `rateLimit` when it comes.
   */
  abortable: boolean;
  /** Whether its failure is counted: once, however often it is heard of. */
  failed?: boolean;
  /** Its caller away from what it holds while the call is on: see `leaving`. */
  away?: { end: () => void; back: Promise<unknown>; caller: Caller } | undefined;
}

/** The option a {@link Call} is carried under, taken off again before anything is sent. */
const CALL = 'epg-tools:call';

type CallInit = NonNullable<Parameters<Fetch>[1]> & { [CALL]?: Call };

/**
 * The site's own requests' label, as its run reads it — or, for a site whose
 * label is no label, the one it would have had: refused by its run, it asks
 * for nothing but its channel list, under a label of its own.
 */
function anyoneLabel(config: AnySiteConfig): string {
  try {
    return requestLabelOf(config);
  } catch {
    return defaultRequestLabel(config);
  }
}

/** A call's `timeout` where neither the site nor the call gives one: ky's own default. */
const KY_TIMEOUT_MS = 10_000;

/** The longest `timeout` ky takes — a timer's own limit, which ky checks it by. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** What a site's client fetches with. */
type Fetch = NonNullable<KyOptions['fetch']>;

/** The statuses a `Response` may carry no body with, which no new one can be given. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * `response`, a read of its body given up as a timeout once it has waited
 * `timeout` for the source to send any more — by aborting `timer`, which the
 * attempt's `fetch` was handed — and `stalled` told of it.
 *
 * ky's own timeout, off for a call the site's queue times, would have bounded
 * a read through its `.json()` and the rest; this bounds any read, ky's or the
 * site's, and whatever ky wraps the body in on the way — a `maxResponseSize`,
 * an `onDownloadProgress`. Waiting on the source is what it bounds, not the
 * length of a download still arriving: a body nobody is reading, or one that
 * keeps coming, is never given up.
 */
function guarded(
  response: Response,
  timeout: number,
  timer: AbortController,
  request: Request,
  own: AbortSignal | undefined,
  stalled: () => void,
): Response {
  // Left as it came where no new one could say what it says: a status
  // outside what a `Response` may be made with, or no body to guard.
  if (
    response.body === null ||
    NULL_BODY.has(response.status) ||
    response.status < 200 ||
    response.status > 599
  ) {
    return response;
  }

  const source = response.body;
  /**
   * Taken as the body is first read, not before: one nobody reads is left
   * unlocked, for undici to let go of — its connection with it — once the
   * answer is dropped.
   */
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  /** How long a read has waited on the source, while one does, as of `seen`. */
  let waiting: number | undefined;
  /** When that was last looked at, by a clock no correction moves. */
  let seen = 0;
  /**
   * How often it is looked at, and the most one look counts: a loop busy
   * elsewhere for longer, a parse's, has not read what came meanwhile, and goes
   * round to it before the read is given up.
   */
  const step = timeout / 4;
  /** One timer for the whole body, not one a part: re-armed only when it fires too soon. */
  let watching: NodeJS.Timeout | undefined;
  /** Whether it waited out the timeout, and was given up. */
  let gaveUp = false;
  const watch = (): void => {
    watching = undefined;

    if (waiting === undefined) {
      return;
    }

    const now = performance.now();

    waiting += Math.min(now - seen, step);
    seen = now;

    if (waiting < timeout) {
      watching = setTimeout(watch, Math.min(step, timeout - waiting)).unref();
    } else {
      // The attempt's `fetch` told — and the read ended here as well, since
      // a body that does not follow its signal would leave it waiting yet.
      gaveUp = true;
      timer.abort();
      reader?.cancel().catch(() => undefined);
    }
  };
  const done = (): void => {
    waiting = undefined;
    clearTimeout(watching);
  };
  // A byte stream, as undici's own is, so a reader of the site's that asks
  // for one of its own — `getReader({ mode: 'byob' })` — still has it.
  const body = new ReadableStream(
    {
      type: 'bytes',
      async pull(controller) {
        waiting = 0;
        seen = performance.now();
        // Nothing kept alive for it: a body read part of the way and dropped
        // is no reason for a run to wait.
        watching ??= setTimeout(watch, step).unref();

        /** Fail the read, as a timeout where it was given up for one. */
        const fail = (error: unknown): void => {
          done();

          if (gaveUp && own?.aborted !== true) {
            stalled();
            controller.error(new TimeoutError(request));
          } else {
            controller.error(error);
          }
        };

        try {
          reader ??= source.getReader();

          let read = await reader.read();

          // A part of no bytes, which a byte stream refuses: read on past it.
          while (!read.done && read.value.byteLength === 0) {
            read = await reader.read();
          }

          waiting = undefined;

          if (gaveUp) {
            fail(own?.reason);
          } else if (read.done) {
            done();
            controller.close();
            // A BYOB read waiting on the end is answered with nothing, or
            // never answered at all.
            controller.byobRequest?.respond(0);
          } else {
            // A copy: a byte stream takes the buffer over, which may be a pool's,
            // or one the source goes on using.
            controller.enqueue(new Uint8Array(read.value));
          }
        } catch (error) {
          fail(error);
        }
      },
      cancel: (reason) => {
        done();

        return (reader ?? source).cancel(reason);
      },
    },
    // Read only as it is asked for: a body nobody is reading is not waiting.
    { highWaterMark: 0 },
  );
  // Its reason phrase copied over rather than made with: the constructor
  // refuses one a source may well send, decoded from bytes it never checked.
  const answer = new Response(body, { status: response.status, headers: response.headers });

  return answering(answer, response);
}

/**
 * `answer` saying what `original` says of itself — what a new `Response`'s
 * constructor cannot set — and each clone of it the same, as ky has its own
 * rewrapped bodies do: an `afterResponse` hook is handed a clone, and reads
 * its `url` and `redirected` as the source's.
 */
function answering(answer: Response, original: Response): Response {
  return Object.defineProperties(answer, {
    url: { value: original.url },
    statusText: { value: original.statusText },
    redirected: { value: original.redirected },
    type: { value: original.type },
    headers: { value: original.headers },
    clone: {
      value: (): Response => answering(Response.prototype.clone.call(answer), original),
      writable: true,
      configurable: true,
    },
  });
}

/**
 * Add `done` to what `into` holds under `label`. A `Map`, so a label that
 * happens to be `constructor` is a name like any other, not something every
 * object already has.
 */
export function addRequests(
  into: Map<string, RequestCounts>,
  label: string,
  done: RequestCounts,
): void {
  let total = into.get(label);

  if (total === undefined) {
    total = noRequests();
    into.set(label, total);
  }

  total.requests += done.requests;
  total.requestMs += done.requestMs;
  total.waitedMs += done.waitedMs;

  for (const [failure, n] of Object.entries(done.failed)) {
    total.failed[failure] = (total.failed[failure] ?? 0) + n;
  }
}

/**
 * Tell `sink` of every label, in order. What it is told it does not keep —
 * see {@link addRequests} — so it is handed the counts as they are.
 */
export function tellAll(sink: RequestSink, counted: Iterable<[string, RequestCounts]>): void {
  for (const [label, counts] of counted) {
    sink(label, counts);
  }
}

/** What requests came to, every label together. */
export function totalOf(counted: Iterable<RequestCounts>): { requests: number; requestMs: number } {
  let requests = 0;
  let requestMs = 0;

  for (const counts of counted) {
    requests += counts.requests;
    requestMs += counts.requestMs;
  }

  return { requests, requestMs };
}

/**
 * A site's `site:done`: its requests added up from `requestsBy`, beside its
 * channel-days, and its wall clock `ms` with what of it was `measured` — see
 * `timeSpent`.
 */
export function siteDone(
  site: string,
  wall: number,
  requestsBy: Record<string, RequestCounts>,
  counts: GrabCounts,
  measured: Record<MeasuredTime, number>,
): Extract<EpgEventInput, { type: 'site:done' }> {
  const { requests, requestMs } = totalOf(Object.values(requestsBy));
  const { ms, msBy } = timeSpent(wall, measured);
  // The counts and nothing else, whatever else `counts` holds — an event.
  const { fetched, empty, fromCache, unchanged, failed, sitesFailed } = counts;

  return {
    type: 'site:done',
    site,
    requests,
    ms,
    requestMs,
    requestsBy,
    msBy,
    fetched,
    empty,
    fromCache,
    unchanged,
    failed,
    sitesFailed,
  };
}

/** Several `requestsBy` as one, label by label — each label where it first came. */
export function mergedRequests(
  ...from: Array<Record<string, RequestCounts>>
): Record<string, RequestCounts> {
  const by = new Map<string, RequestCounts>();

  for (const requestsBy of from) {
    for (const [label, counts] of Object.entries(requestsBy)) {
      addRequests(by, label, counts);
    }
  }

  return requestsObject(by);
}

/** What `by` holds, as an event carries it: copies, which go on saying what they said. */
export function requestsObject(by: Map<string, RequestCounts>): Record<string, RequestCounts> {
  return Object.fromEntries(
    [...by].map(([label, { requests, requestMs, waitedMs, failed }]) => [
      label,
      { requests, requestMs, waitedMs, failed: { ...failed } },
    ]),
  );
}

/**
 * Whether `error` is the run's cancel, as a request it interrupted throws it:
 * the cancel's reason, or an `AbortError` — itself, or beneath what a site
 * wrapped it in. Not what a source answered as the cancel came, which is a
 * failure like any other.
 */
function cancelledBy(signal: AbortSignal | undefined, error: unknown): boolean {
  if (signal?.aborted !== true) {
    return false;
  }

  for (const link of causes(error)) {
    if (link === signal.reason || (link as { name?: unknown } | null)?.name === 'AbortError') {
      return true;
    }
  }

  return false;
}

/**
 * What a request's failure is counted as — nothing, for one that is not the
 * source's: the run's cancel, or a `304` saying what is cached still stands.
 *
 * Read off whatever the site threw, which may be anything — a getter that
 * throws, a revoked proxy — so a value it cannot read is `error`, and what the
 * site sees is always what it threw, never what counting it threw.
 */
function failureFor(error: unknown, signal: AbortSignal | undefined): string | undefined {
  try {
    return cancelledBy(signal, error) || isUnchanged(error) ? undefined : failureOf(error);
  } catch {
    return 'error';
  }
}

/** A session for one site — see {@link SiteSession}. */
export function openSession(
  config: AnySiteConfig,
  cache: CacheStore,
  options: {
    signal?: AbortSignal | undefined;
    emit?: Emit;
    /** The run's, told of each request as it is done — see {@link SiteSession.joinRun}. */
    counted?: RequestSink;
    /** Told of the site's time as it is spent: a thread's shared memory — see `Run.spent`. */
    spent?: TimeSink | undefined;
  } = {},
): SiteSession {
  // Every call's place in the queue, and a request's revalidation, rely on
  // p-queue running each task in the async context it was added in — which it
  // does where `process.getBuiltinModule` loads `async_hooks` for it: Node
  // 22.3 on. Refused below, rather than run with one request's conditional
  // headers on another's calls.
  if (typeof process.getBuiltinModule !== 'function') {
    throw new Error(`epg-tools needs Node 22.3 or newer to grab (this is ${process.version})`);
  }

  /** Whoever is told what the session says: the run's, once it has joined one. */
  let say = options.emit;
  const clock = new SiteClock(options.spent);
  /**
   * `task` in a slot of the site's queue, counted under `label` as a request
   * sent is: its wait for the slot, its time with it, and the turn on the
   * clock between — a whole `send`, or one attempt of a call through the
   * site's client. `sent` says whether it counts as a request — an attempt
   * that is not a retry — and `failing` whether what it throws is counted
   * with it: a `send`'s, where a call's is counted as the call fails.
   */
  const stretch = <T>(
    label: string,
    task: (slot: { signal?: AbortSignal | undefined }) => Promise<T>,
    sending: {
      priority?: number;
      given?: AbortSignal | undefined;
      /** The signal it waits for its turn on, where not the run's — one following it. */
      signal?: AbortSignal | undefined;
    },
    told: { sent: boolean; failing: boolean },
  ): Promise<T> => {
    const queued = Date.now();
    // Waiting its turn — and outside a turn, what puts the site on the clock
    // until it is settled.
    const counted = clock.ask();

    asked ??= queued;

    /** Whether its turn came: one dropped before it was never sent. */
    let started = false;

    // The run's signal on every task, as the run's own queues have it, or one
    // following it: a waiting request is dropped on a cancel rather than
    // started.
    const sent = pacing.queue.add(
      async (slot) => {
        started = true;

        // Given up while it waited, and still queued on the run's signal — a
        // call's own, its `totalTimeout`: nothing sent, nothing counted,
        // though its turn has been taken. One that can be is queued on its
        // own signal instead, and leaves sooner — see `Call.abortable`.
        if (sending.given?.aborted) {
          clock.dropped();

          throw sending.given.reason;
        }

        const began = Date.now();

        // Sent now — and so listed in the order each label was first sent,
        // with how long it waited for its turn.
        count(label, {
          requests: told.sent ? 1 : 0,
          requestMs: 0,
          waitedMs: began - queued,
          failed: {},
        });
        clock.sent();

        let failure: string | undefined;

        try {
          return await task(slot);
        } catch (error) {
          if (told.failing) {
            failure = failureFor(error, options.signal);
          }

          throw error;
        } finally {
          clock.answered();
          answered = Date.now();
          count(label, {
            requests: 0,
            requestMs: answered - began,
            waitedMs: 0,
            failed: failure === undefined ? {} : { [failure]: 1 },
          });
        }
      },
      {
        ...(sending.priority === undefined ? {} : { priority: sending.priority }),
        ...((sending.signal ?? options.signal) === undefined
          ? {}
          : { signal: sending.signal ?? options.signal }),
      },
    );

    // Dropped by its own signal before its turn: waiting no more. One the
    // run's cancel dropped is the clock's to know of — see `cancelled`.
    sent.catch(() => {
      if (!started && options.signal?.aborted !== true) {
        clock.dropped();
      }
    });

    if (counted) {
      // Settled however it went — answered, or dropped by a cancel before
      // its turn — and no longer keeping the site on the clock.
      const settled = (): void => clock.settled();

      void sent.then(settled, settled);
    }

    return sent;
  };
  const pacing = sitePacing(config, {
    ...(options.signal ? { signal: options.signal } : {}),
    // To whoever is told now, and wanting what they want.
    emit: emitOf(
      (event) => say?.(event),
      () => (say ?? silent).hears,
    ),
    clock,
  });
  /** By label, in the order each was first sent — which is the order they are reported in. */
  const by = new Map<string, RequestCounts>();
  let sink = options.counted;
  /** When the first request was asked for, and when the last was answered — see `spanMs`. */
  let asked: number | undefined;
  let answered: number | undefined;

  /** Count what a request under `label` came to, here and for whoever is told. */
  const count = (label: string, done: RequestCounts): void => {
    // The first label over, about to be counted.
    if (by.size === MANY_LABELS && !by.has(label)) {
      say?.({
        type: 'site:warning',
        site: config.site,
        message:
          `its requests have come under more than ${MANY_LABELS} labels — a label names a ` +
          `kind of request, such as detail, not one request: each is counted apart, in ` +
          `site:done and on its line`,
      });
    }

    addRequests(by, label, done);
    sink?.(label, done);
  };

  /** The site's labels, checked — a `paced` call's and ky's `context.label` alike: see {@link callLabel}. */
  const labelOf = pacedLabels(config.site, (message) =>
    say?.({ type: 'site:warning', site: config.site, message }),
  );
  /** Whoever calls outside any context: counted as the site's own requests are. */
  const anyone: Caller = { label: anyoneLabel(config), priority: 0, away: holdingNothing };
  /** Callers whose first call's turn has come, whose next go at their `onward` place. */
  const begun = new WeakSet<Caller>();
  /**
   * One attempt, given up as a timeout once the call's `timeout` has gone by
   * since its turn came, and a read of its body once it has waited as long on
   * the source — see {@link guarded}.
   */
  const timed = async (
    fetch: Fetch,
    input: Parameters<Fetch>[0],
    init: Parameters<Fetch>[1],
    call: Call,
  ): Promise<Response> => {
    if (call.timeout === false) {
      return pacing.heard(await fetch(input, init));
    }

    // A `Request`, or one ky uses as it is — a hook's, from a copy of undici
    // of its own — whose signal is the call's as much.
    const request = input as Request;
    const own = request.signal instanceof AbortSignal ? request.signal : undefined;
    const timer = new AbortController();
    const ticking = setTimeout(() => timer.abort(), call.timeout);

    try {
      // Raced as well as told, as ky's own timeout is: a `fetch` that does not
      // follow its signal — one that leaves `init` aside — is given up all the
      // same, and what it answers with too late let go of.
      const response = await new Promise<Response>((resolve, reject) => {
        timer.signal.addEventListener(
          'abort',
          () => reject(own?.aborted === true ? own.reason : new TimeoutError(request)),
          { once: true },
        );
        // The call's own signal followed, rather than joined to the timer's:
        // a joined signal is one more the run's keeps for every attempt.
        own?.addEventListener('abort', () => timer.abort(own.reason), { once: true });

        if (own?.aborted === true) {
          timer.abort(own.reason);
        }

        fetch(input, { ...init, signal: timer.signal }).then((answer) => {
          if (timer.signal.aborted) {
            answer.body?.cancel().catch(() => undefined);
          } else {
            resolve(answer);
          }
        }, reject);
      });

      return guarded(pacing.heard(response), call.timeout, timer, request, own, () => {
        // An error's body is read by ky for its `HTTPError`, which is what
        // the call fails with, and is counted as.
        if (response.ok) {
          call.failed = true;
          count(call.label, { requests: 0, requestMs: 0, waitedMs: 0, failed: { timeout: 1 } });
        }
      });
    } catch (error) {
      // As ky would have said it, so it is neither retried nor counted as
      // anything else.
      throw timer.signal.aborted && own?.aborted !== true ? new TimeoutError(request) : error;
    } finally {
      clearTimeout(ticking);
    }
  };

  /**
   * A call's caller away from what it holds — a parse, its `localWork` slot —
   * from the call's first attempt until it is over, rather than for each
   * attempt: between two, ky's wait before a retry — a `Retry-After` of a
   * minute — is as much a wait on the source as the attempts are.
   */
  const leaving = (call: Call, asking: Caller): void => {
    let calls = open.get(asking);

    // Away already, from an attempt before this one.
    if (calls?.has(call) === true) {
      return;
    }

    const over = Promise.withResolvers<void>();
    const back = asking.away(() => over.promise);

    // Read where the call is over; nothing to say before.
    back.catch(() => undefined);
    call.away = { end: over.resolve, back, caller: asking };

    if (calls === undefined) {
      calls = new Set();
      open.set(asking, calls);
    }

    calls.add(call);
  };
  /**
   * The call over, and its caller back with what it holds before what it was
   * answered with is handed on — whoever saw it end first, each waiting on
   * the same return.
   */
  const returning = async (call: Call): Promise<void> => {
    const away = call.away;

    if (away === undefined) {
      return;
    }

    // Ended by whoever takes it off the caller's open calls first.
    if (open.get(away.caller)?.delete(call) === true) {
      away.end();
    }

    await away.back;
  };
  /**
   * Calls a caller still has open, by caller. A call ky ends without a word —
   * an `afterResponse` hook handing on an answer of its own, a `beforeRetry`
   * that stops it — is seen to by {@link SiteSession.settle} as its caller's
   * work ends, rather than by a copy of every way ky has of ending one.
   */
  const open = new WeakMap<Caller, Set<Call>>();

  const http = pacing.client.extend((parent) => {
    // Read as each attempt is made, rather than now: a `fetch` put in its
    // place later — a test's, an interceptor's — is the one used.
    const fetch: Fetch = parent.fetch ?? ((input, init) => globalThis.fetch(input, init));
    /** Each attempt of a call, paced — unless the call brings a `fetch` of its own. */
    const pacedFetch: Fetch = (input, init) => {
      const caller = calling.getStore();
      const { [CALL]: made, ...sending } = (init ?? {}) as CallInit;

      // Under a `paced` turn already, which it does not wait for: ky's own
      // timeout is the one.
      if (caller === HELD) {
        return fetch(input, sending).then(pacing.heard);
      }

      const asking = caller ?? anyone;
      const priority = begun.has(asking) ? (asking.onward ?? asking.priority) : asking.priority;
      // One whose hooks were replaced — ky's `replaceOption` — has none of
      // its own: each attempt counted as a call, timed by ky, and over once
      // it is answered.
      const call = made ?? {
        label: asking.label,
        sent: false,
        timeout: false,
        across: false,
        abortable: false,
      };
      const first = !call.sent;

      // A caller that holds nothing has nothing to let go of.
      if (asking.away !== holdingNothing) {
        leaving(call, asking);
      }

      return stretch(
        call.label,
        async () => {
          // Sent once its turn has come, not when it was asked for: one
          // given up while it waited asked the source nothing.
          call.sent = true;
          // Its calls after this one go at its `onward` place — not those
          // asked for together with it, which wait as it did.
          begun.add(asking);

          return timed(fetch, input, sending, call);
        },
        // ky's signal for the call, waited on in the queue only by a call that
        // can be given up before the run is, since one signal a task costs the
        // queue twice over for every call. The run's as well, which ky's does
        // not follow for a call that put its own in its place.
        {
          priority,
          given: (input as Request).signal,
          ...(call.abortable
            ? {
                signal: AbortSignal.any([
                  (input as Request).signal,
                  ...(options.signal === undefined ? [] : [options.signal]),
                ]),
              }
            : {}),
        },
        { sent: first, failing: made === undefined },
      ).then(
        async (response) => {
          // Over where ky hands the answer on as it is: ok, or where it may —
          // see `across`. Otherwise ky retries, or fails the call in
          // `beforeError`, which sees to it there — or ends it some way of its
          // own, seen to as the caller's work ends.
          if (response.ok || !call.across) {
            try {
              await returning(call);
            } catch (error) {
              response.body?.cancel().catch(() => undefined);

              throw error;
            }
          }

          return response;
        },
        async (error: unknown) => {
          if (made === undefined) {
            await returning(call);
          }

          throw error;
        },
      );
    };
    /**
     * A call's failure, however it ends: its last attempt's status, a timeout,
     * or nothing answering — a 404 the site goes on to catch counted all the
     * same. Ahead of the site's own `beforeError` hooks, so what it reads is
     * ky's error as ky threw it, whatever one of them makes of it.
     */
    const failing: BeforeErrorHook = async ({ error, options: callOptions }) => {
      const call = (callOptions as CallInit)[CALL];

      // Over, however it went: its caller back with what it holds.
      if (call !== undefined) {
        await returning(call);
      }

      // None for a call `init` left to ky — under a `paced` turn, which counts
      // what it throws, or sent by a `fetch` of its own. Nor for one never
      // sent — given up by one of the site's own hooks, or while it waited for
      // its turn: it asked the source nothing, and failed nothing of the
      // source's.
      if (call === undefined || !call.sent || call.failed) {
        return error;
      }

      call.failed = true;

      const failure = failureFor(error, options.signal);

      if (failure !== undefined) {
        count(call.label, { requests: 0, requestMs: 0, waitedMs: 0, failed: { [failure]: 1 } });
      }

      return error;
    };

    /**
     * A call's options, read once every other `init` hook has had them: one
     * given through `extend`, or with the call, runs after the client's.
     */
    const reading: InitHook = (callOptions) => {
      const caller = calling.getStore();
      const timeout = callOptions.timeout === undefined ? KY_TIMEOUT_MS : callOptions.timeout;
      // Checked wherever it is given, as `epg try` checks it.
      const label = callLabel(
        labelOf,
        callOptions,
        (caller === HELD ? anyone : (caller ?? anyone)).label,
      );
      const own = callOptions.fetch;

      // Sent by a `fetch` of the call's own, which never waits for a
      // turn: ky's timeout, nothing counted — but what the source
      // answered heard all the same, a `429` holding the site.
      if (own !== pacedFetch) {
        if (own !== undefined) {
          callOptions.fetch = (input, init) => own(input, init).then(pacing.heard);
        }

        return;
      }

      // Under a `paced` turn, which is its one request — or with a
      // `timeout` ky refuses, `null` among them, left for it to refuse.
      if (
        caller === HELD ||
        (timeout !== false &&
          !(typeof timeout === 'number' && timeout >= 0 && timeout <= MAX_TIMEOUT_MS))
      ) {
        return;
      }

      const call: Call = {
        label,
        sent: false,
        timeout,
        across:
          (callOptions.throwHttpErrors ?? true) === true &&
          (callOptions.hooks?.afterResponse?.length ?? 0) === 0,
        abortable:
          callOptions.signal !== parent.signal ||
          (callOptions.totalTimeout !== undefined && callOptions.totalTimeout !== false),
      };

      (callOptions as CallInit)[CALL] = call;

      // A retry given a `timeout` of its own is ky's to time, which only the
      // hook that gives it says.
      if (callOptions.hooks?.beforeRetry !== undefined) {
        callOptions.hooks.beforeRetry = callOptions.hooks.beforeRetry.map(
          (hook) => async (state) => {
            const answer = await hook(state);

            if ((answer as { options?: KyOptions } | undefined)?.options?.timeout !== undefined) {
              call.timeout = false;
            }

            return answer;
          },
        );
      }

      // ky's own off — save where it is longer than the ten seconds ky
      // reads an error's body for with its own off: there ky's is left
      // as long as a timer goes, and the stall guard bounds the read.
      // Only there, since ky's timer keeps the process alive while the
      // attempt waits for its turn.
      callOptions.timeout = timeout === false || timeout <= KY_TIMEOUT_MS ? false : MAX_TIMEOUT_MS;
    };

    return {
      fetch: pacedFetch,
      hooks: {
        // Its label read once its options are whole — an `extend`ed client's
        // `context` merged with the call's — and checked as a `paced` one's
        // is: one that is not rejects the call, which nothing then sends. Its
        // `timeout` taken from ky, the site's or the call's own, where it is
        // one ky would take; ky is left to refuse any other.
        init: [
          // ky goes through the call's own list, made anew for each call: one
          // put at its end runs last. Once, on a client extended with what its
          // parent has — `{ ...parent, headers }` — whose hooks ky runs twice:
          // read again, its timeout would be the `false` left to ky.
          ({ hooks }) => {
            const init = hooks!.init!;

            if (!init.includes(reading)) {
              init.push(reading);
            }
          },
        ],
        beforeError: replaceOption([failing, ...(parent.hooks?.beforeError ?? [])]),
      },
    };
  });

  return {
    pacing,
    http,
    state: SiteStateHandle.open(cache, config.site),
    get requestsBy() {
      return requestsObject(by);
    },
    get spanMs() {
      return asked === undefined || answered === undefined ? 0 : answered - asked;
    },
    clock,
    joinRun(run) {
      tellAll(run.requested, by);
      sink = run.requested;
      say = run.emit;
    },
    send: (task, { label, ...sending }) =>
      stretch(label, (slot) => calling.run(HELD, () => task(slot)), sending, {
        sent: true,
        failing: true,
      }),
    calling: (caller, task) => calling.run(caller, task),
    holding: () => calling.getStore() === HELD,
    settle: async (caller) => {
      const calls = open.get(caller);

      if (calls !== undefined) {
        await Promise.all([...calls].map(returning));
      }
    },
    ahead: (task) => {
      const caller = calling.getStore();

      if (caller === HELD || (caller !== undefined && caller.priority >= 1)) {
        return task();
      }

      return calling.run({ ...(caller ?? anyone), priority: 1, onward: 1 }, task);
    },
    labelOf,
  };
}
