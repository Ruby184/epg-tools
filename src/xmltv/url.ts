/**
 * A picture's url resolved against a base — what the writer does as it writes
 * one, and shaping does for data handed out with no document around it — and
 * the base itself, parsed once.
 */

import { GrabberError } from '../core/error.js';

/** As `resolveProfile` keeps its compiled profiles: once per base, not per element. */
const BASES = new Map<string, URL>();

/**
 * How many parsed bases are kept.
 *
 * A guide has one base, and a process has a handful: this is a cache for the
 * element loop, not a store. The cap is what keeps it one — `epg serve` with
 * `baseUrl: true` hands over a `URL` precisely so that a `Host` header never
 * reaches this, and a bound here means a caller who does pass strings from
 * somewhere untrusted is wrong about the speed rather than about the memory.
 */
const MAX_BASES = 64;

/**
 * {@link SerializeOptions.baseUrl} as a `URL`.
 *
 * The writer settles its options once per element, so parsing the same base
 * again for every channel and every programme of a guide would be a url parsed
 * a hundred thousand times to arrive at the same answer — the reason the
 * profile beside it is compiled once too.
 *
 * A base that is not an absolute url **throws**, and here rather than at the
 * first picture: every other option shapes what a document says, while this one
 * quietly fails to, and a typo that left every url relative would be found by
 * reading the guide rather than by running it.
 */
export function resolvedBase(value: string | URL | undefined): URL | undefined {
  if (value === undefined || value instanceof URL) {
    // Already one: a caller that built it — `epg serve`, from the host that
    // asked — has nothing to parse and nothing to be wrong about.
    return value;
  }

  let held = BASES.get(value);

  if (held === undefined) {
    try {
      held = new URL(value);
    } catch {
      throw new GrabberError(
        `baseUrl must be an absolute url — "${value}" is not one. A relative base cannot make a relative url absolute.`,
      );
    }

    if (BASES.size >= MAX_BASES) {
      // The oldest, which a `Map` hands over first. One guide's base is used
      // for every element of it, so the one being evicted is never the one in
      // use.
      BASES.delete(BASES.keys().next().value!);
    }

    BASES.set(value, held);
  }

  return held;
}

/**
 * A url that already says where it is — `https:`, `data:`, `mailto:`.
 *
 * Asked before `new URL` rather than left to it, which is the difference
 * between a base costing nothing on a guide whose urls are already absolute and
 * costing 1.6× on one: constructing a `URL` is the expense, and it is the same
 * expense whether or not there turns out to be anything to resolve.
 *
 * It also keeps the promise this makes more exactly than parsing would. `new
 * URL('https://cdn/x.png').href` normalises — a trailing slash on a bare
 * origin, percent-encoding, a lower-cased host — and a source's own url is
 * meant to come back as it came.
 *
 * A protocol-relative `//cdn/x.png` has no scheme, so it does not match and is
 * resolved, which is what it needs.
 */
const ABSOLUTE = /^[a-z][\d+.a-z-]*:/i;

/**
 * A picture's url, resolved against `base` — or as it came, with none.
 *
 * `URL` is what decides relative from absolute, since that is exactly what it
 * is for: `https://cdn/x.png` and a `data:` name where they are and come back
 * untouched, while `/logos/one.png` lands on the base.
 *
 * A protocol-relative `//cdn/x.png` keeps its host and takes the base's scheme,
 * which is what resolving it means — and the right answer for a document that
 * is read somewhere other than over the connection it was served on, where
 * "whatever scheme this page used" has no meaning at all.
 */
export function absoluteUrl(src: string, base: URL | undefined): string {
  if (base === undefined || ABSOLUTE.test(src)) {
    return src;
  }

  try {
    return new URL(src, base).href;
  } catch {
    // The source's own url, not an option somebody typed: a picture nothing can
    // parse is left as it came, the way a programme nothing can read is skipped
    // rather than thrown over.
    return src;
  }
}
