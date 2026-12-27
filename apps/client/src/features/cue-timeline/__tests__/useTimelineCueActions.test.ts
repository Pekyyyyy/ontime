// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import type { Rundown, TimelineCue, TimelineCueChange } from 'ontime-types';
import { act, createElement } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRundownQueryKey } from '../../../common/api/constants';
import { deleteTimelineCue, patchTimelineCue, postTimelineCue } from '../../../common/api/rundown';
import { useCueSelection } from '../useCueSelection';
import { useTimelineCueActions } from '../useTimelineCueActions';

vi.mock('../../../common/api/rundown', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../common/api/rundown')>()),
  postTimelineCue: vi.fn<typeof postTimelineCue>(),
  patchTimelineCue: vi.fn<typeof patchTimelineCue>(),
  deleteTimelineCue: vi.fn<typeof deleteTimelineCue>(),
}));

vi.mock('../../../common/context/RundownScopeContext', () => ({ useRundownScope: () => ({ rundownId: 'rundown' }) }));

type Response = AxiosResponse<TimelineCueChange>;

function makeCue(patch: Partial<TimelineCue> = {}): TimelineCue {
  return {
    id: 'cue',
    track: 'cam',
    label: 'CAM 1',
    note: '',
    colour: '',
    start: { trigger: 'event-go', eventId: 'event' },
    end: { trigger: 'duration', duration: 0 },
    goMode: 'auto',
    followsDelay: true,
    standby: 0,
    data: {},
    revision: 1,
    ...patch,
  };
}

const answer = (cue: TimelineCue | null) =>
  ({ data: { revision: cue?.revision ?? 9, cue, changed: [], removed: [] } }) as unknown as Response;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('useTimelineCueActions()', () => {
  let root: Root;
  let queryClient: QueryClient;
  let actions: ReturnType<typeof useTimelineCueActions>;
  const getCues = () => queryClient.getQueryData<Rundown>(getRundownQueryKey('rundown'))?.cues ?? {};

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useCueSelection.setState({ conflictCueId: null });
    queryClient = new QueryClient();
    queryClient.setQueryData(getRundownQueryKey('rundown'), {
      id: 'rundown',
      title: '',
      entries: {},
      order: [],
      flatOrder: [],
      revision: 1,
      cues: { cue: makeCue() },
    } satisfies Rundown);
    const Reader = () => {
      actions = useTimelineCueActions();
      return null;
    };
    root = createRoot(document.createElement('div'));
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Reader))),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends only what changed, one edit at a time with the revision of the one before', async () => {
    const first = deferred<Response>();
    vi.mocked(patchTimelineCue)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(answer(makeCue({ label: 'CAM 2', note: 'wide', revision: 3 })));

    await act(async () => void actions.saveCue(makeCue({ label: 'CAM 2' })));
    await act(async () => void actions.saveCue({ ...getCues().cue, note: 'wide' }));
    expect(patchTimelineCue).toHaveBeenCalledTimes(1);
    expect(patchTimelineCue).toHaveBeenLastCalledWith('rundown', 'cue', { label: 'CAM 2', revision: 1 });

    await act(async () => first.resolve(answer(makeCue({ label: 'CAM 2', revision: 2 }))));
    await vi.waitFor(() => expect(patchTimelineCue).toHaveBeenCalledTimes(2));
    expect(patchTimelineCue).toHaveBeenLastCalledWith('rundown', 'cue', { note: 'wide', revision: 2 });
    await vi.waitFor(() => expect(getCues().cue).toMatchObject({ label: 'CAM 2', note: 'wide', revision: 3 }));
  });

  it('shows the version of whoever changed the cue first', async () => {
    const theirs = makeCue({ label: 'CAM 7', revision: 5 });
    const response = { status: 409, data: { message: 'stale', current: theirs } } as AxiosResponse;
    vi.mocked(patchTimelineCue).mockRejectedValueOnce(new AxiosError('', '', undefined, undefined, response));

    await act(async () => actions.saveCue(makeCue({ label: 'CAM 2' })));

    expect(getCues().cue).toEqual(theirs);
    expect(useCueSelection.getState().conflictCueId).toBe('cue');
  });

  it('creates and deletes a cue without touching the others', async () => {
    const created = makeCue({ id: 'new', revision: 2 });
    vi.mocked(postTimelineCue).mockResolvedValueOnce(answer(created));
    vi.mocked(deleteTimelineCue).mockResolvedValueOnce(answer(null));

    await act(async () => actions.saveCue(makeCue({ id: 'new', revision: 0 })));
    expect(getCues()).toMatchObject({ cue: { revision: 1 }, new: { revision: 2 } });

    await act(async () => actions.deleteCue('new'));
    expect(deleteTimelineCue).toHaveBeenCalledWith('rundown', 'new', 2);
    expect(Object.keys(getCues())).toEqual(['cue']);
  });

  it('puts a cue back when saving fails', async () => {
    vi.mocked(deleteTimelineCue).mockRejectedValueOnce(new Error('offline'));
    await act(async () => actions.deleteCue('cue'));
    expect(getCues().cue).toEqual(makeCue());
  });
});
