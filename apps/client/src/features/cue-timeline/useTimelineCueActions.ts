import { useMutation, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import type {
  ConflictResponse,
  Rundown,
  RundownCues,
  TimelineCue,
  TimelineCueChange,
  TimelineCueId,
  TimelineCuePatch,
} from 'ontime-types';
import { getTimelineEventSpans, resolveTimelineCues } from 'ontime-utils';
import { useCallback } from 'react';

import { getRundownCacheKey } from '../../common/api/constants';
import { deleteTimelineCue, patchTimelineCue, postTimelineCue } from '../../common/api/rundown';
import { logAxiosError } from '../../common/api/utils';
import { useRundownScope } from '../../common/context/RundownScopeContext';
import { getCuePatch, removeCue } from './cueTimeline.utils';
import { useCueSelection } from './useCueSelection';

type CueEdit =
  | { type: 'create'; rundownId: string; cue: TimelineCue }
  | { type: 'edit'; rundownId: string; cueId: TimelineCueId; patch: TimelineCuePatch; cue: TimelineCue }
  | { type: 'delete'; rundownId: string; cueId: TimelineCueId; revision?: number };

const mutationKey = ['timeline-cues'];

/**
 * Edits single timeline cues of the rundown in scope, optimistically
 * Edits reach the server one at a time, so each one names the revision which the one before it made
 */
export function useTimelineCueActions() {
  const queryClient = useQueryClient();
  const { rundownId } = useRundownScope();
  const setConflictCueId = useCueSelection((state) => state.setConflictCueId);

  const updateCues = useCallback(
    (targetId: string, update: (cues: RundownCues, rundown: Rundown) => RundownCues) => {
      queryClient.setQueryData<Rundown>(getRundownCacheKey(targetId), (rundown) =>
        // the revision is unknown until the server answers, so that the refetch message is never skipped
        rundown ? { ...rundown, cues: update(rundown.cues ?? {}, rundown), revision: -1 } : rundown,
      );
    },
    [queryClient],
  );

  const { mutateAsync } = useMutation({
    mutationKey,
    scope: { id: 'timeline-cues' },
    mutationFn: async (edit: CueEdit): Promise<TimelineCueChange> => {
      if (edit.type === 'create') return (await postTimelineCue(edit.rundownId, edit.cue)).data;
      if (edit.type === 'delete') return (await deleteTimelineCue(edit.rundownId, edit.cueId, edit.revision)).data;
      const rundown = queryClient.getQueryData<Rundown>(getRundownCacheKey(edit.rundownId));
      const revision = rundown?.cues?.[edit.cueId]?.revision;
      return (await patchTimelineCue(edit.rundownId, edit.cueId, { ...edit.patch, revision })).data;
    },
    onMutate: async (edit) => {
      const queryKey = getRundownCacheKey(edit.rundownId);
      await queryClient.cancelQueries({ queryKey });
      setConflictCueId(null);
      const previousCues = queryClient.getQueryData<Rundown>(queryKey)?.cues;
      updateCues(edit.rundownId, (cues, rundown) => {
        if (edit.type !== 'delete') return { ...cues, [edit.cue.id]: edit.cue };
        const spans = getTimelineEventSpans(rundown);
        return removeCue(cues, edit.cueId, spans, resolveTimelineCues(cues, spans));
      });
      return { previousCues };
    },
    onSuccess: ({ cue, changed, removed }, edit) => {
      const hasPendingEdits = queryClient.isMutating({ mutationKey }) > 1;
      updateCues(edit.rundownId, (cues) => {
        const next = { ...cues };
        for (const saved of cue ? [cue, ...changed] : changed) {
          // a later edit may already show, it only takes the revision to send
          if (!hasPendingEdits) next[saved.id] = saved;
          else if (next[saved.id]) next[saved.id] = { ...next[saved.id], revision: saved.revision };
        }
        for (const cueId of removed) delete next[cueId];
        return next;
      });
    },
    onError: (error, edit, context) => {
      const previousCues = context?.previousCues;
      // later edits are still showing, the refetch after the last one settles the rest
      if (previousCues && queryClient.isMutating({ mutationKey }) <= 1) {
        updateCues(edit.rundownId, () => previousCues);
      }
      if (!isConflict(error)) {
        logAxiosError('Error saving timeline cue', error);
        return;
      }
      const { current } = error.response.data;
      updateCues(edit.rundownId, (cues) => ({ ...cues, [current.id]: current }));
      setConflictCueId(current.id);
    },
    // not awaited, the next edit does not wait for the refetch
    onSettled: (_data, _error, edit) => {
      if (queryClient.isMutating({ mutationKey }) > 1) return;
      void queryClient.invalidateQueries({ queryKey: getRundownCacheKey(edit.rundownId) });
    },
  });

  const run = useCallback(
    async (edit: CueEdit) => {
      try {
        await mutateAsync(edit);
      } catch {
        // reported by the mutation
      }
    },
    [mutateAsync],
  );

  // edits keep the rundown they were made for, even if the scope changes meanwhile
  const getRundown = useCallback(
    () => queryClient.getQueryData<Rundown>(getRundownCacheKey(rundownId)),
    [queryClient, rundownId],
  );

  /** saves a new cue, or what changed in an existing one */
  const saveCue = useCallback(
    async (cue: TimelineCue) => {
      const rundown = getRundown();
      if (!rundown) return;
      const current = rundown.cues?.[cue.id];
      if (!current) return run({ type: 'create', rundownId: rundown.id, cue });
      const patch = getCuePatch(current, cue);
      if (Object.keys(patch).length === 0) return;
      return run({
        type: 'edit',
        rundownId: rundown.id,
        cueId: cue.id,
        patch,
        cue: { ...cue, revision: current.revision },
      });
    },
    [getRundown, run],
  );

  const deleteCue = useCallback(
    async (cueId: TimelineCueId) => {
      const rundown = getRundown();
      const current = rundown?.cues?.[cueId];
      if (!rundown || !current) return;
      // an edit of ours which is on its way will change the revision
      const revision = queryClient.isMutating({ mutationKey }) === 0 ? current.revision : undefined;
      return run({ type: 'delete', rundownId: rundown.id, cueId, revision });
    },
    [getRundown, queryClient, run],
  );

  return { saveCue, deleteCue };
}

function isConflict(error: unknown): error is { response: { data: ConflictResponse<TimelineCue> } } {
  return axios.isAxiosError(error) && error.response?.status === 409 && Boolean(error.response.data?.current);
}
