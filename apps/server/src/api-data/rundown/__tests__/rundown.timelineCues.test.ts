import { CustomFields, Rundown, TimelineCue } from 'ontime-types';

import { sendRefetch } from '../../../adapters/WebsocketAdapter.js';
import { makeOntimeEvent, makeRundown } from '../__mocks__/rundown.mocks.js';
import { getCurrentRundown, rundownCache } from '../rundown.dao.js';
import { parseRundown, parseTimelineCues } from '../rundown.parser.js';
import {
  addTimelineCue,
  deleteCustomField,
  deleteEntries,
  deleteTimelineCue,
  editCustomField,
  editEntry,
  editTimelineCue,
  setTimelineCues,
} from '../rundown.service.js';

const storedRundowns: Record<string, Rundown> = {};

vi.mock('../../../services/teleprompter-service/teleprompter.service.js');
vi.mock('../../../classes/data-provider/DataProvider.js', () => ({
  getDataProvider: () => ({
    getRundown: (id: string) => {
      if (!storedRundowns[id]) throw new Error(`Rundown with id: ${id} not found`);
      return storedRundowns[id];
    },
    setRundown: vi.fn<(id: string, rundown: Rundown) => Promise<void>>(async (id, rundown) => {
      storedRundowns[id] = structuredClone(rundown);
    }),
    getProjectRundowns: () => storedRundowns,
    getCustomFields: () => ({}),
    setCustomFields: vi.fn<(customFields: CustomFields) => Promise<CustomFields>>(async (customFields) => customFields),
    getTeleprompterSettings: () => ({ script: null }),
    setTeleprompterSettings: vi.fn<() => Promise<void>>(),
  }),
}));
vi.mock('../../../adapters/WebsocketAdapter.js', () => ({ sendRefetch: vi.fn<typeof sendRefetch>() }));
vi.mock('../../../services/runtime-service/runtime.service.js', () => ({ runtimeService: { stop: vi.fn() } }));
vi.mock('../../../services/app-state-service/appState.service.js', () => ({
  setLastLoadedRundown: vi.fn<() => Promise<void>>(),
}));

const customFields: CustomFields = {
  camera: { type: 'text', colour: '#f00', label: 'camera' },
};

function makeCue(patch: Partial<TimelineCue> & Pick<TimelineCue, 'id'>): TimelineCue {
  return {
    track: 'camera',
    label: 'CAM1 on PGM',
    note: '',
    colour: '',
    start: { trigger: 'event-go', eventId: 'a' },
    end: { trigger: 'duration', duration: 1000 },
    goMode: 'auto',
    followsDelay: true,
    standby: 0,
    data: {},
    revision: 0,
    ...patch,
  };
}

describe('timeline cues', () => {
  beforeEach(() => {
    for (const id of Object.keys(storedRundowns)) delete storedRundowns[id];
    const loaded = makeRundown({
      id: 'loaded',
      entries: {
        a: makeOntimeEvent({ id: 'a', timeStart: 0, timeEnd: 10_000, duration: 10_000 }),
        b: makeOntimeEvent({ id: 'b', timeStart: 10_000, timeEnd: 20_000, duration: 10_000 }),
        c: makeOntimeEvent({ id: 'c', timeStart: 20_000, timeEnd: 30_000, duration: 10_000 }),
      },
      order: ['a', 'b', 'c'],
      revision: 1,
    });
    storedRundowns[loaded.id] = structuredClone(loaded);
    rundownCache.init(loaded, customFields);
  });

  it('stores cues and drops the ones on unknown lanes', async () => {
    const result = await setTimelineCues('loaded', {
      one: makeCue({ id: 'one', end: { trigger: 'event-go', eventId: 'c' } }),
      two: makeCue({ id: 'two', track: 'unknown' }),
    });

    expect(Object.keys(result.cues ?? {})).toEqual(['one']);
    expect(getCurrentRundown().cues?.one.end).toEqual({ trigger: 'event-go', eventId: 'c' });
    expect(storedRundowns.loaded.cues?.one).toBeDefined();
  });

  it('keeps the place of cues whose events are deleted', async () => {
    await setTimelineCues('loaded', {
      one: makeCue({
        id: 'one',
        start: { trigger: 'inside-event', eventId: 'b', offset: 2000 },
        end: { trigger: 'event-go', eventId: 'c' },
      }),
    });

    await deleteEntries('loaded', ['b', 'c']);

    // with b and c gone, the time of the cue falls after event a
    expect(getCurrentRundown().cues?.one.start).toEqual({ trigger: 'inside-event', eventId: 'a', offset: 12_000 });
    expect(getCurrentRundown().cues?.one.end).toEqual({ trigger: 'inside-event', eventId: 'a', offset: 20_000 });
  });

  it('follows its custom field when renamed and goes with it when deleted', async () => {
    await setTimelineCues('loaded', { one: makeCue({ id: 'one' }) });

    await editCustomField('camera', { label: 'cams' });
    expect(getCurrentRundown().cues?.one.track).toBe('cams');

    await deleteCustomField('cams');
    expect(getCurrentRundown().cues).toBeUndefined();
  });

  it('refuses an edit of a cue which changed since it was read, and answers with the current one', async () => {
    const { cue } = await addTimelineCue('loaded', makeCue({ id: 'one', data: { camera: '41', lens: 85 } }));
    const edited = await editTimelineCue('loaded', 'one', { label: 'first', revision: cue!.revision });

    await expect(editTimelineCue('loaded', 'one', { label: 'second', revision: cue!.revision })).rejects.toMatchObject({
      current: { label: 'first', revision: edited.cue!.revision },
    });
    await expect(deleteTimelineCue('loaded', 'one', cue!.revision)).rejects.toThrow('has changed');

    // a cue which is made again under the same id does not repeat a revision
    await deleteTimelineCue('loaded', 'one', edited.cue!.revision);
    const again = await addTimelineCue('loaded', makeCue({ id: 'one' }));
    expect([cue!.revision, edited.cue!.revision]).not.toContain(again.cue!.revision);
  });

  it('merges the data of a cue, and removes a key with null', async () => {
    await addTimelineCue('loaded', makeCue({ id: 'one', data: { camera: '41', lens: 85 } }));
    const { cue } = await editTimelineCue('loaded', 'one', { data: { qlab: '12', lens: null } });
    expect(cue?.data).toEqual({ camera: '41', qlab: '12' });
  });

  it('only gives a new revision to the cues an edit changed', async () => {
    await setTimelineCues('loaded', {
      one: makeCue({ id: 'one' }),
      follow: makeCue({ id: 'follow', start: { trigger: 'auto-follow', cueId: 'one', offset: 0 } }),
      other: makeCue({ id: 'other' }),
    });
    const before = getCurrentRundown().cues!.other.revision;

    const change = await deleteTimelineCue('loaded', 'one');
    // the cue which followed keeps its place, the sender learns about it
    expect(change.changed).toMatchObject([
      { id: 'follow', start: { trigger: 'inside-event', eventId: 'a', offset: 1000 }, revision: change.revision },
    ]);
    expect(change).toMatchObject({ cue: null, removed: [] });
    expect(getCurrentRundown().cues!.other.revision).toBe(before);
  });

  it.each([
    ['lane', { track: 'unknown' }],
    ['event', { start: { trigger: 'event-go', eventId: 'gone' } }],
    ['cue', { start: { trigger: 'auto-follow', cueId: 'gone', offset: 0 } }],
    ['cue but itself', { start: { trigger: 'auto-follow', cueId: 'one', offset: 0 } }],
  ] as const)('refuses a cue which names no known %s', async (_name, patch) => {
    await addTimelineCue('loaded', makeCue({ id: 'one' }));
    await expect(editTimelineCue('loaded', 'one', patch)).rejects.toThrow();
    expect(getCurrentRundown().cues!.one.start).toEqual({ trigger: 'event-go', eventId: 'a' });
  });

  it('refuses an edit of an event which changed since it was read', async () => {
    const edited = await editEntry('loaded', { id: 'a', title: 'first', revision: 1 });
    expect(edited).toMatchObject({ title: 'first', revision: 2 });
    await expect(editEntry('loaded', { id: 'a', title: 'second', revision: 1 })).rejects.toMatchObject({
      current: { title: 'first', revision: 2 },
    });
  });
});

describe('parseTimelineCues()', () => {
  it('skips cues with invalid shapes', () => {
    const errors: string[] = [];
    const parsed = parseTimelineCues(
      {
        ok: {
          track: 'camera',
          start: { trigger: 'event-go', eventId: 'a' },
          end: { trigger: 'duration', duration: -5 },
        },
        noTrack: { start: { trigger: 'event-go', eventId: 'a' }, end: { trigger: 'duration', duration: 5 } },
        badTrigger: { track: 'camera', start: { trigger: 'whenever' }, end: { trigger: 'duration', duration: 5 } },
      },
      (message) => errors.push(message),
    );

    expect(parsed).toEqual({
      ok: {
        id: 'ok',
        track: 'camera',
        label: '',
        note: '',
        colour: '',
        start: { trigger: 'event-go', eventId: 'a' },
        end: { trigger: 'duration', duration: 0 },
        goMode: 'auto',
        followsDelay: true,
        standby: 0,
        data: {},
        revision: 0,
      },
    });
    expect(errors).toHaveLength(2);
  });

  it('is kept by the rundown parser when its references exist', () => {
    const rundown = makeRundown({
      entries: { a: makeOntimeEvent({ id: 'a' }) },
      order: ['a'],
      cues: {
        one: makeCue({ id: 'one' }),
        orphan: makeCue({ id: 'orphan', start: { trigger: 'event-go', eventId: 'gone' } }),
      },
    });
    expect(Object.keys(parseRundown(rundown, customFields).cues ?? {})).toEqual(['one']);
  });
});
