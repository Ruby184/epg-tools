/**
 * What a site remembers between runs, and the handle a run holds it by.
 *
 * The cache keeps one small blob per `(site, key)` and never looks inside one —
 * see {@link CacheStore.getState}. What the groups *are* is here: the names, the
 * shape of each, and the bookkeeping that keeps a run from reading a group twice
 * or writing one it never changed.
 *
 * A group is read when it is first asked for and not before, so nobody pays for
 * one they have no use for: a site run wants its own bag, a merge or
 * `--list-channels` wants the channel list and nothing else. Asking again is free
 * and gives back the same thing — including while the first read is still in
 * flight, which is what makes two pipelines asking at once one question rather
 * than two.
 */

import type { CacheStore, StateEntry } from '../cache/types.js';
import type { AnySiteConfig, GrabberChannel } from './types.js';

/**
 * The groups this package keeps on a site's behalf, by the key each is stored
 * under.
 *
 * `SITE` is stored as `state` because that is what it is to anyone looking at a
 * cache directory — the site's own — while the rest is bookkeeping done for it.
 */
export const StateKey = {
  /** A channel list `resolveChannels` fetched. */
  CHANNELS: 'channels',
  /** What each url last answered with — see `revalidate.ts`. */
  VALIDATORS: 'validators',
  /** Whatever the site itself put there. */
  SITE: 'state',
  /** What a site's `remember` kept, each value with when it is forgotten. */
  REMEMBERED: 'remembered',
} as const;

/**
 * One of the {@link StateKey} groups.
 *
 * An object and a type rather than an `enum`, which is the one thing here Node
 * cannot run by stripping the types out — see `erasableSyntaxOnly`.
 */
export type StateKey = (typeof StateKey)[keyof typeof StateKey];

/**
 * How long a cached channel list stays fresh when a site asks for one without
 * saying. A day: long enough that no command re-fetches a list the last one
 * already has, short enough that a channel added to a source turns up without
 * anybody clearing a cache.
 */
export const DEFAULT_CHANNELS_MAX_AGE_DAYS = 1;

const DAY_MS = 86_400_000;

/**
 * How long this site's cached channel list may be kept, or nothing when it does
 * not want one kept at all.
 *
 * Off unless asked, so nothing changes behaviour by upgrading: a list that is
 * fetched every run keeps being fetched every run until someone says otherwise.
 */
export function channelsMaxAgeMs(config: AnySiteConfig): number | undefined {
  const asked = config.cacheChannels;

  if (asked === undefined || asked === false) {
    return undefined;
  }

  const days = (asked === true ? undefined : asked.maxAgeDays) ?? DEFAULT_CHANNELS_MAX_AGE_DAYS;

  return Math.max(0, days) * DAY_MS;
}

/**
 * A `Map` that remembers which keys actually changed.
 *
 * A bag is handed out as an ordinary `Map` — `state.set('token', x)` with no
 * await, and nothing to learn — so nothing else can tell a run that it was
 * written to, and rewriting a group nothing touched would be a file written per
 * site per run for no reason. Tracking the *keys* rather than a flag costs one
 * `Set` and leaves room for a driver that would rather be told the diff than
 * handed the whole group.
 *
 * A subclass rather than a `Proxy`: a `Map` keeps its data in an internal slot,
 * so a proxy's `get` trap has to bind every method it hands out or every call
 * fails on an incompatible receiver — indirection to re-implement what `extends`
 * gives for nothing.
 */
export class TrackedMap<V> extends Map<string, V> {
  /** Keys written or removed since it was loaded. Empty means nothing to save. */
  readonly changed = new Set<string>();

  /**
   * The entries this group was stored with, taken as already stored.
   *
   * Filled here rather than handed to `Map`'s own constructor, which would call
   * *this* class's {@link set} for each of them — twice wrong. It would mark as
   * changed what had only just been read, and it would do so before
   * {@link changed} exists at all: a field is initialized after `super()`
   * returns, so the `Set` is still `undefined` while the base constructor is
   * inserting.
   */
  constructor(entries: Iterable<readonly [string, V]> = []) {
    super();

    for (const [key, value] of entries) {
      super.set(key, value);
    }
  }

  override set(key: string, value: V): this {
    // Setting a key to the value it already holds is not a change, so a site
    // storing the same token every run writes no file.
    if (!this.has(key) || super.get(key) !== value) {
      this.changed.add(key);
    }

    return super.set(key, value);
  }

  override delete(key: string): boolean {
    const had = super.delete(key);

    if (had) {
      this.changed.add(key);
    }

    return had;
  }

  override clear(): void {
    for (const key of this.keys()) {
      this.changed.add(key);
    }

    super.clear();
  }
}

/**
 * One group, as {@link SiteStateHandle.save} needs to see it: whether it is worth
 * writing, what to write, and — once written — that it is now what is stored.
 *
 * Which is what lets a handle save every kind of group with one loop, and a new
 * kind of group be added without touching it.
 */
interface StateGroup {
  readonly key: string;
  readonly dirty: boolean;
  data(): unknown;
  /** What to stamp the write with, when the group has an opinion. */
  writtenAt(): string | undefined;
  settle(): void;
}

/**
 * The channel list a {@link StateKey.CHANNELS} group holds, or nothing where
 * it holds none a run can use — what a run reads, and what `epg cache state`
 * reports.
 */
export function channelListIn(data: unknown): GrabberChannel[] | undefined {
  // One shape: the envelope, whose first key is the list itself.
  const list =
    data === null || typeof data !== 'object'
      ? undefined
      : (data as { channels?: unknown }).channels;

  // All or nothing, unlike a bag's entries: half a channel list would mean
  // grabbing half a site, which is worse than fetching the list again.
  return Array.isArray(list) &&
    list.every(
      (channel: unknown) =>
        typeof channel === 'object' &&
        channel !== null &&
        typeof (channel as GrabberChannel).xmltvId === 'string' &&
        typeof (channel as GrabberChannel).siteId === 'string',
    )
    ? (list as GrabberChannel[])
    : undefined;
}

/**
 * The `[key, value]` pairs a bag holds that a run keeps — each with a key that
 * is a string — and none of anything else: what a run reads, and what `epg
 * cache state` reports.
 */
export function bagEntriesIn(data: unknown): Array<[string, unknown]> {
  return Array.isArray(data)
    ? data.filter(
        (entry: unknown): entry is [string, unknown] =>
          Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string',
      )
    : [];
}

/**
 * The channel list a site fetched, and how old it is allowed to get.
 *
 * A group of its own rather than a bag because it is one value with one question
 * asked of it, and because the answer depends on when it was written — which the
 * envelope already records, so the list carries no timestamp of its own to
 * disagree with.
 */
export class ChannelsGroup implements StateGroup {
  readonly key = StateKey.CHANNELS;
  #list: GrabberChannel[] | undefined;
  #metadata: unknown;
  #writtenAt: string | undefined;
  #dirty = false;

  constructor(
    list: GrabberChannel[] | undefined,
    writtenAt: string | undefined,
    metadata?: unknown,
  ) {
    this.#list = list;
    this.#metadata = metadata;
    this.#writtenAt = writtenAt;
  }

  /**
   * One as a store hands it back, taken at its word until checked.
   *
   * Here rather than beside the handle that asks for it: {@link data} below
   * writes the stored shape, so reading it is the other half of the same
   * decision, and nothing outside this class has business with either.
   */
  static from(found: StateEntry | undefined): ChannelsGroup {
    return new ChannelsGroup(
      channelListIn(found?.data),
      found?.meta.writtenAt,
      ChannelsGroup.#metadataIn(found?.data),
    );
  }

  /** What the site said about the list it stored, where it said anything. */
  static #metadataIn(data: unknown): unknown {
    return data === null || typeof data !== 'object'
      ? undefined
      : (data as { metadata?: unknown }).metadata;
  }

  get dirty(): boolean {
    return this.#dirty;
  }

  /** The list, while it is still worth having: `maxAgeMs` from when it was written. */
  fresh(maxAgeMs: number, now: Date): GrabberChannel[] | undefined {
    if (this.#list === undefined || this.#writtenAt === undefined) {
      return undefined;
    }

    const written = Date.parse(this.#writtenAt);
    const age = now.getTime() - written;

    // A list stamped in the future is one to distrust rather than to keep for
    // ever: a clock that moved, or a cache copied from another machine.
    return Number.isNaN(written) || age < 0 || age > maxAgeMs ? undefined : this.#list;
  }

  /**
   * The list as it stands, when it was written, and what the site said about
   * it — however old it is.
   *
   * What {@link fresh} refuses to hand back once it is past its age — offered
   * to the site itself, which may know cheaply that nothing has changed and
   * that the list is therefore still right. Free: the group is already read by
   * the time anyone asks, so this is the same array rather than another look at
   * the store.
   *
   * Nothing where the stamp cannot be read or lies in the future, for the
   * reason {@link fresh} distrusts the same: a site handed no list simply
   * fetches one.
   */
  held(now: Date): { channels: GrabberChannel[]; at: Date; metadata?: unknown } | undefined {
    if (this.#list === undefined || this.#writtenAt === undefined) {
      return undefined;
    }

    const written = Date.parse(this.#writtenAt);

    // A stamp in the future is the one this must not hand over: a site asked
    // "anything new since then?" would answer no, and the list would be stored
    // again as fetched now — which is how a clock that moved, or a cache copied
    // from another machine, keeps a stale list alive for ever.
    return Number.isNaN(written) || now.getTime() - written < 0
      ? undefined
      : {
          channels: this.#list,
          at: new Date(written),
          ...(this.#metadata === undefined ? {} : { metadata: this.#metadata }),
        };
  }

  /** What the site said about the list — see `ChannelsAnswer`. */
  metadata(): unknown {
    return this.#metadata;
  }

  /** Remember this list, as fetched at `now`, with what the site said about it. */
  set(list: GrabberChannel[], now: Date, metadata?: unknown): void {
    this.#list = list;
    this.#metadata = metadata;
    this.#writtenAt = now.toISOString();
    this.#dirty = true;
  }

  data(): unknown {
    // Two keys, always: the list, and what the site said about the list. A list
    // stored as a bare array by an older version does not read back — which
    // costs one fetch, once, and keeps this to one shape rather than two.
    return {
      channels: this.#list,
      ...(this.#metadata === undefined ? {} : { metadata: this.#metadata }),
    };
  }

  writtenAt(): string | undefined {
    return this.#writtenAt;
  }

  settle(): void {
    this.#dirty = false;
  }
}

/**
 * A group of key-value pairs: the site's own bag, or another keyed the same way.
 *
 * Stored as its **entries** rather than as an object, which is the form that
 * round-trips a `Map` exactly. An object would reorder any key that looks like an
 * integer — JS puts those first, whatever order they went in — and insertion
 * order is not decoration here: it is what a group ordered by use is ordered by.
 */
class BagGroup<V> implements StateGroup {
  readonly map: TrackedMap<V>;

  /**
   * One as a store hands it back — the pairs, in the order they were written.
   *
   * A pair that is not one is dropped rather than costing the rest: forgetting
   * one unreadable value is better than forgetting the token beside it.
   */
  static from<V>(key: string, found: StateEntry | undefined): BagGroup<V> {
    return new BagGroup<V>(key, bagEntriesIn(found?.data) as Array<[string, V]>);
  }

  readonly key: string;

  constructor(key: string, entries: Array<[string, V]>) {
    this.key = key;
    this.map = new TrackedMap(entries);
  }

  get dirty(): boolean {
    return this.map.changed.size > 0;
  }

  data(): unknown {
    return [...this.map];
  }

  writtenAt(): string | undefined {
    // Nothing to say: the manager stamps the write with the moment it happens,
    // which for a bag is exactly what "last written" means.
    return undefined;
  }

  settle(): void {
    this.map.changed.clear();
  }
}

/**
 * One site's state for the length of a run: asked for what it needs, handed
 * around by reference, and saved once.
 *
 * Each group is loaded on first ask and remembered, so a caller says what it
 * wants where it wants it rather than declaring its needs up front — and asking
 * twice, or from two places at once, costs one read. Saving writes only the
 * groups that changed, so a pass that reads a channel list and nothing else
 * leaves the cache alone.
 */
export class SiteStateHandle {
  readonly #store: CacheStore;
  readonly #site: string;

  /**
   * The groups in hand, by key — as *promises*, deliberately. A run has more than
   * one thing happening at a time, and remembering the read rather than its
   * result is what makes two asks that overlap one question of the store.
   */
  readonly #groups = new Map<string, Promise<StateGroup>>();

  private constructor(store: CacheStore, site: string) {
    this.#store = store;
    this.#site = site;
  }

  /** A handle over this site's state. Reads nothing until something is asked for. */
  static open(store: CacheStore, site: string): SiteStateHandle {
    return new SiteStateHandle(store, site);
  }

  /** The channel list this site last fetched, and where to put the next one. */
  async channels(): Promise<ChannelsGroup> {
    return this.#use(
      StateKey.CHANNELS,
      // In one entry with the list rather than in the site's own bag, which is
      // a separate one: either can be lost, copied or pruned without the other,
      // and something that describes *this* list has to travel with it or be
      // worse than not kept at all.
      (found) => ChannelsGroup.from(found),
    );
  }

  /**
   * A bag of key-value pairs the site keeps — {@link StateKey.SITE} unless
   * another group is named.
   *
   * What a site's `ctx.state` is: one `Map` per site for the whole run rather
   * than per channel-day, so a token written by one request is there for every
   * later request and every `parseDay`, and two pipelines running at once share
   * it. Whatever goes in must survive `JSON.stringify`, this being a cache file.
   */
  async bag<V = unknown>(key: string = StateKey.SITE): Promise<TrackedMap<V>> {
    const group = await this.#use(key, (found) => BagGroup.from<V>(key, found));

    return group.map;
  }

  /** Write back the groups that changed, and nothing else. */
  async save(): Promise<void> {
    for (const pending of this.#groups.values()) {
      const group = await pending;

      if (!group.dirty) {
        continue;
      }

      const writtenAt = group.writtenAt();

      await this.#store.setState(this.#site, group.key, group.data(), {
        ...(writtenAt === undefined ? {} : { writtenAt }),
      });
      group.settle();
    }
  }

  /**
   * One group, read once and made into whatever kind of group it is.
   *
   * The promise goes in before it settles, so a second ask — from anywhere, at
   * any time — joins the read already under way instead of starting another. The
   * cast on the way back out is the one thing this cannot prove: a `Map` of
   * groups cannot say which kind each key holds. It stands on the invariant that
   * a key is only ever asked for through the one method that owns it, which is
   * why `channels()` and `bag()` are the only callers.
   */
  async #use<TGroup extends StateGroup>(
    key: string,
    make: (found: StateEntry | undefined) => TGroup,
  ): Promise<TGroup> {
    let pending = this.#groups.get(key);

    if (pending === undefined) {
      const reading = this.#store.getState(this.#site, key).then(make);

      // A read that failed is not remembered as the group: a store that was
      // briefly out of descriptors is asked again by whoever asks next.
      reading.catch(() => {
        if (this.#groups.get(key) === reading) {
          this.#groups.delete(key);
        }
      });
      pending = reading;
      this.#groups.set(key, pending);
    }

    return pending as Promise<TGroup>;
  }
}
