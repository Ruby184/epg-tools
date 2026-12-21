/**
 * Shaping a channel or a programme as data — what an output profile and the
 * extension policy leave of it, which the writer writes and a guide handler's
 * `programmes()` hands on. The writer's own suite pins the bytes; this pins the
 * data, which only `programmes()` shows.
 */

import { describe, expect, it } from 'vitest';
import { shapeChannel, shapeProgramme, shapingOf } from '../src/xmltv/shape.js';
import { serializeProgramme } from '../src/xmltv/serialize.js';
import type { XmltvChannel, XmltvProgramme } from '../src/xmltv/types.js';

const START = new Date('2026-09-06T20:00:00.000Z');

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

  it('never changes what it was given', () => {
    const given = programme({
      extraAttributes: { catchup: 'yes' },
      desc: [{ value: 'One' }, { value: 'Two' }],
      credits: { actor: [{ value: 'A', extraAttributes: { x: '1' } }] },
    });
    const before = structuredClone(given);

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
