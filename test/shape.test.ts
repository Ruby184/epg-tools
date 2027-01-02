/**
 * Shaping a channel or a programme as data — what an output profile and the
 * extension policy leave of it, which the writer writes and a guide handler's
 * `programmes()` hands on. The writer's own suite pins the bytes; this pins the
 * data, which only `programmes()` shows.
 */

import { describe, expect, it } from 'vitest';
import { fromRecord } from '../src/cache/codec.js';
import { XmltvDate } from '../src/xmltv/date.js';
import type { OutputProfile } from '../src/xmltv/profile.js';
import { shapeChannel, shapeProgramme, shapingOf } from '../src/xmltv/shape.js';
import { serializeProgramme } from '../src/xmltv/serialize.js';
import type { XmltvChannel, XmltvProgramme } from '../src/xmltv/types.js';

const START = XmltvDate.from(new Date('2026-09-06T20:00:00.000Z'));

function programme(fields: Partial<XmltvProgramme> = {}): XmltvProgramme {
  return { channel: 'one.sk', start: START, title: [{ value: 'Film' }], ...fields };
}

describe('shapingOf', () => {
  it('asks for nothing where nothing would change', () => {
    expect(shapingOf(undefined)).toBeUndefined();
    expect(shapingOf({ extensions: true })).toBeUndefined();
    // A profile with no rule in it changes nothing either.
    expect(shapingOf({ profile: {} })).toBeUndefined();
    expect(shapingOf({ extensions: false })).toBeDefined();
    expect(shapingOf({ profile: 'tvheadend' })).toBeDefined();
  });
});

describe('shapeProgramme', () => {
  it('hands back the very programme it was given where nothing changes', () => {
    const given = programme({ desc: [{ value: 'About it' }], icon: [{ src: 'a.png' }] });

    expect(shapeProgramme(given, shapingOf({ extensions: false })!)).toBe(given);
    expect(shapeProgramme(given, shapingOf({ profile: { drop: ['programme/audio'] } })!)).toBe(
      given,
    );
  });

  it('reaches inside every container where only a profile shapes', () => {
    // With every extension kept, a container the profile names nothing inside
    // goes out without a look through it — so a path inside one must be found.
    const given = programme({
      credits: {
        director: ['D'],
        actor: [{ value: 'A', image: [{ value: 'a.jpg' }], url: ['https://a.tv'] }, { value: 'B' }],
      },
      video: { aspect: '16:9', quality: 'HDTV' },
      audio: { present: true, stereo: 'stereo' },
      subtitles: [{ type: 'teletext', language: { value: 'Slovak' } }],
      rating: [{ value: '12', icon: [{ src: 'r.png' }] }],
      starRating: [{ value: '3/5', icon: [{ src: 's.png' }] }],
    });
    const shaped = (profile: OutputProfile): XmltvProgramme =>
      shapeProgramme(given, shapingOf({ profile })!);

    expect(shaped({ drop: ['programme/credits/director'] }).credits).toEqual({
      actor: given.credits!.actor,
    });
    expect(shaped({ drop: ['programme/credits/actor/image'] }).credits!.actor![0]).toEqual({
      value: 'A',
      url: ['https://a.tv'],
    });
    expect(shaped({ drop: ['programme/credits/actor/url'] }).credits!.actor![0]).toEqual({
      value: 'A',
      image: [{ value: 'a.jpg' }],
    });
    expect(shaped({ keep: { 'programme/credits/actor': 1 } }).credits!.actor).toHaveLength(1);
    expect(shaped({ drop: ['programme/video/aspect'] }).video).toEqual({ quality: 'HDTV' });
    expect(shaped({ drop: ['programme/audio/stereo'] }).audio).toEqual({ present: true });
    expect(shaped({ drop: ['programme/subtitles/language'] }).subtitles).toEqual([
      { type: 'teletext' },
    ]);
    expect(shaped({ drop: ['programme/rating/icon'] }).rating).toEqual([{ value: '12' }]);
    expect(shaped({ drop: ['programme/star-rating/icon'] }).starRating).toEqual([{ value: '3/5' }]);
    // `programme/rating/` is no part of `programme/star-rating/`.
    expect(shaped({ drop: ['programme/rating/icon'] }).starRating).toBe(given.starRating);
  });

  it('never changes what it was given', () => {
    const given = programme({
      extraAttributes: { catchup: 'yes' },
      desc: [{ value: 'One' }, { value: 'Two' }],
      credits: { actor: [{ value: 'A', extraAttributes: { x: '1' } }] },
    });
    // Through JSON, which keeps the dates that `structuredClone` cannot copy.
    const before = fromRecord(JSON.parse(JSON.stringify(given)));

    shapeProgramme(
      given,
      shapingOf({ extensions: false, profile: { keep: { 'programme/desc': 1 } } })!,
    );

    expect(given).toEqual(before);
  });

  it('leaves no empty credits, extension list or attribute record behind', () => {
    const shaped = shapeProgramme(
      programme({
        credits: { actor: [{ value: 'A' }, { value: 'B' }] },
        extra: [{ name: 'x-one', value: '1' }],
        extraAttributes: { catchup: 'yes' },
      }),
      shapingOf({
        profile: { drop: ['programme/credits/actor'] },
        // An allowlist that keeps none of them.
        extensions: ['lcn'],
      })!,
    );

    expect(shaped.credits).toBeUndefined();
    expect(shaped.extra).toBeUndefined();
    expect(shaped.extraAttributes).toBeUndefined();
  });

  it('leaves out a list it leaves nothing of, as a document has no such element', () => {
    const shaped = shapeProgramme(
      programme({
        desc: [{ value: 'One' }, { value: 'Two' }],
        icon: [{ src: 'a.png' }],
        credits: { actor: [{ value: 'A' }] },
        category: [{ value: 'Mine' }],
      }),
      shapingOf({
        profile: {
          keep: {
            'programme/desc': 0,
            'programme/icon': () => [],
            'programme/credits/actor': 0,
          },
          categories: () => null,
        },
      })!,
    );

    expect(shaped.desc).toBeUndefined();
    expect(shaped.icon).toBeUndefined();
    expect(shaped.credits).toBeUndefined();
    expect(shaped.category).toBeUndefined();
  });

  it('hands on a list that came empty as it came', () => {
    const given = programme({ desc: [] });

    expect(
      shapeProgramme(given, shapingOf({ profile: { keep: { 'programme/desc': 0 } } })!).desc,
    ).toBe(given.desc);
  });

  it('passes a null on as it came, where the writer has always skipped one', () => {
    // Off the type, and what a model built by hand or revived from JSON carries.
    const given = {
      ...programme(),
      language: null,
      origLanguage: null,
      length: null,
      previouslyShown: null,
      video: null,
      audio: null,
      credits: null,
      extraAttributes: null,
      extra: null,
      title: [{ value: 'Film', extraAttributes: null }],
      subtitles: [{ type: 'teletext', language: null }],
    } as unknown as XmltvProgramme;
    const unshaped = serializeProgramme(given);

    for (const options of [
      { profile: 'tvheadend' as const },
      { extensions: false },
      { extensions: ['lcn'] },
    ]) {
      expect(() => shapeProgramme(given, shapingOf(options)!)).not.toThrow();
      expect(serializeProgramme(given, options)).toBe(unshaped);
    }
  });
});

describe('shapeChannel', () => {
  it('shapes a channel as a document shaped so has it', () => {
    const channel: XmltvChannel = {
      id: 'one.sk',
      displayName: [{ value: 'One', extraAttributes: { x: '1' } }],
      icon: [{ src: 'logo.png' }],
      extraAttributes: { lcn: '7' },
    };
    const shaped = shapeChannel(
      channel,
      shapingOf({ profile: { drop: ['channel/icon'] }, extensions: false })!,
    );

    expect(shaped.icon).toBeUndefined();
    expect(shaped.extraAttributes).toBeUndefined();
    expect(shaped.displayName).toEqual([{ value: 'One' }]);
    // And the one it was given, untouched.
    expect(channel.icon).toEqual([{ src: 'logo.png' }]);
  });
});
