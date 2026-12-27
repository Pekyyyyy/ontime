import { parseCueCommand, parseRunningTimecode } from '../integration.cues.js';

describe('parseCueCommand()', () => {
  it('reads a GO as each protocol sends it', () => {
    const timecode = { value: '10:15:03:12', rate: 50, frame: 2 };
    expect(parseCueCommand({ go: 'a' })).toEqual({ type: 'go', cueId: 'a' });
    // websocket
    expect(parseCueCommand({ go: 'a', timecode: '10:15:03:12', rate: 50, frame: 2 })).toEqual({
      type: 'go',
      cueId: 'a',
      timecode,
    });
    // HTTP, /cue/go/a?timecode=10:15:03:12&rate=50&frame=2
    expect(parseCueCommand({ go: { a: { timecode: '10:15:03:12', rate: '50', frame: '2' } } })).toEqual({
      type: 'go',
      cueId: 'a',
      timecode,
    });
    // OSC, /cue/go/a "10:15:03:12"
    expect(parseCueCommand({ go: { a: '10:15:03:12' } })).toEqual({
      type: 'go',
      cueId: 'a',
      timecode: { value: '10:15:03:12', rate: null, frame: null },
    });
  });

  it.each([undefined, 'whenever', {}, { go: 1 }, { control: 'someone' }, { controller: true }])(
    'refuses %j',
    (payload) => {
      expect(() => parseCueCommand(payload)).toThrow('Cue command must be');
    },
  );
});

describe('parseRunningTimecode()', () => {
  it('reads a timecode, or that it stopped', () => {
    expect(parseRunningTimecode('10:15:03:12')).toEqual({ value: '10:15:03:12', rate: null, frame: null });
    expect(parseRunningTimecode({ timecode: '10:15:03;29', rate: 29.97 })).toEqual({
      value: '10:15:03;29',
      rate: 29.97,
      frame: null,
    });
    expect(parseRunningTimecode('stop')).toBeNull();
  });

  it.each([
    '10:15:03',
    '24:00:00:00',
    { timecode: '10:15:03:25', rate: 25 },
    { timecode: '10:15:03:12', rate: 0 },
    { timecode: '10:15:03:12', rate: 50, frame: 3 },
  ])('refuses %j', (payload) => {
    expect(() => parseRunningTimecode(payload)).toThrow('imecode');
  });
});
