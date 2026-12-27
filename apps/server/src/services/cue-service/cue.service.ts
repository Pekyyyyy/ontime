import {
  CuePlayback,
  CuePlaybackEntry,
  LogOrigin,
  Playback,
  Rundown,
  RundownCues,
  TimelineCueId,
  TimerLifeCycle,
  isOntimeEvent,
} from 'ontime-types';
import {
  type CueSchedule,
  type ResolvedTimelineCues,
  type TimelineEventSpan,
  dayInMs,
  fireCueEntry,
  getCueSchedule,
  getDueCues,
  getEventAtTime,
  getEventGoCues,
  getNextCue,
  getNextCueInEvent,
  getNextFireTime,
  getTimelineEventSpans,
  isChainedCue,
  panicCuePlayback,
  resolveTimelineCues,
  settleCuePlayback,
} from 'ontime-utils';

import { type CueAutomationData, triggerCueAutomations } from '../../api-data/automation/automation.service.js';
import * as logger from '../../api-data/logs/logs.service.js';
import { reportCueGo } from '../../api-data/report/report.service.js';
import { getCurrentRundown, getProjectCustomFields } from '../../api-data/rundown/rundown.dao.js';
import * as timeCore from '../../lib/time-core/timeCore.js';
import { eventStore } from '../../stores/EventStore.js';
import { getState } from '../../stores/runtimeState.js';
import { onLifecycle, runtimeService } from '../runtime-service/runtime.service.js';
import { clearCueRequest, isExternalControl } from './cueControl.service.js';

export type CueRuntimeInput = {
  /** now, along the timeline: time of day plus the day of the show */
  now: number;
  /** the running delay, positive when behind */
  delay: number;
  playback: Playback;
  eventNowId: string | null;
};

/** what a client sends along with a GO */
export type CueGoContext = Pick<CuePlaybackEntry, 'sender' | 'timecode'>;

type CueServiceDeps = {
  getRundown: () => Pick<Rundown, 'id' | 'revision' | 'flatOrder' | 'entries' | 'cues'>;
  getRuntime: () => CueRuntimeInput;
  emit: (playback: CuePlayback) => void;
  log: (message: string, cueLabel: string) => void;
  /** gives the next event its GO, for cues which move the show on */
  startNextEvent: () => void;
  /** a controller runs the cues, nothing fires by itself */
  isExternal?: () => boolean;
  /** a cue had its GO or a test, eg: to run its automations */
  onCueFired?: (cueId: TimelineCueId, status: 'running' | 'test', entry: CuePlaybackEntry) => void;
  /** another event is running, or none */
  onEventChange?: () => void;
  /** asks for an update when the next cue is due, in milliseconds, null when none is waiting */
  wake?: (delay: number | null) => void;
  /** a panic stopped the running cues */
  onPanic?: () => void;
};

/** a GO of the next event which a cue asked for */
type PendingEventGo = { cueId: TimelineCueId; at: number; eventId: string };

export class CueCommandError extends Error {}

/**
 * Runs the timeline cues of the loaded rundown
 * - automatic cues fire on time, or with the GO of their event
 * - chained cues fire after, or with, the cue they follow
 * - manual cues wait for a GO, a cue which ran needs a rearm to run again
 * - tests run a cue without its chain and without marking it as played
 * - while a controller runs the cues, only a GO fires them
 */
export function createCueService({
  getRundown,
  getRuntime,
  emit,
  log,
  startNextEvent,
  isExternal = () => false,
  onCueFired,
  onEventChange,
  wake,
  onPanic,
}: CueServiceDeps) {
  let state: CuePlayback = { rundownId: null, cues: {} };
  let cache: {
    id: string;
    revision: number;
    cues: RundownCues;
    spans: TimelineEventSpan[];
    resolved: ResolvedTimelineCues;
  } | null = null;
  let lastEventNowId: string | null = null;
  let lastPlayback: Playback | null = null;
  let pendingEventGo: PendingEventGo[] = [];
  let wasExternal = false;
  /** cues which were due while a controller ran the show do not fire when Ontime takes over */
  let firesFrom = -Infinity;

  function getCues() {
    const rundown = getRundown();
    if (!cache || cache.id !== rundown.id || cache.revision !== rundown.revision) {
      const cues = rundown.cues ?? {};
      const spans = getTimelineEventSpans(rundown);
      cache = { id: rundown.id, revision: rundown.revision, cues, spans, resolved: resolveTimelineCues(cues, spans) };
    }
    return cache;
  }

  function getSchedule(runtime: CueRuntimeInput): { cues: RundownCues; schedule: CueSchedule } {
    const { cues, resolved } = getCues();
    return { cues, schedule: getCueSchedule(cues, resolved, state.cues, runtime.delay) };
  }

  let published: CuePlayback = state;

  /** publishes the state when a command or an update changed it */
  function flush() {
    if (state === published) return;
    published = state;
    emit(state);
  }

  /** forgets what belongs to another rundown, or to cues which no longer exist */
  function reconcile(): CuePlayback {
    const { id, cues } = getCues();
    if (state.rundownId !== id) return { rundownId: id, cues: {} };
    let changed = false;
    const entries: CuePlayback['cues'] = {};
    for (const cueId in state.cues) {
      if (cues[cueId]) entries[cueId] = state.cues[cueId];
      else changed = true;
    }
    return changed ? { ...state, cues: entries } : state;
  }

  function fire(
    cueId: TimelineCueId,
    status: 'running' | 'test',
    runtime: CueRuntimeInput,
    context: CueGoContext = {},
  ) {
    const { cues, schedule } = getSchedule(runtime);
    const cue = cues[cueId];
    if (!cue) return;
    const entry = { ...fireCueEntry(cueId, schedule, runtime.now, status), ...context };
    state = { ...state, cues: { ...state.cues, [cueId]: entry } };
    log(status === 'test' ? 'Cue test' : 'Cue GO', cue.label);
    onCueFired?.(cueId, status, entry);

    // a test does not move the show on, and neither does a cue which a controller runs
    if (status === 'running' && !isExternal() && cue.nextEvent && runtime.eventNowId) {
      const base = cue.nextEvent.trigger === 'auto-continue' ? entry.firedAt : entry.endsAt;
      pendingEventGo.push({ cueId, at: base + cue.nextEvent.offset, eventId: runtime.eventNowId });
    }
  }

  /**
   * Brings the cues in step with the clock and the runtime, runs often
   */
  function update() {
    const runtime = getRuntime();
    const previousRundownId = state.rundownId;
    state = reconcile();
    if (state.rundownId !== previousRundownId) firesFrom = -Infinity;

    const external = isExternal();
    if (external) pendingEventGo = [];
    else if (wasExternal) firesFrom = runtime.now;
    wasExternal = external;

    // a stopped show starts over with every cue armed
    if (runtime.playback === Playback.Stop && lastPlayback !== null && lastPlayback !== Playback.Stop) {
      state = { ...state, cues: {} };
      pendingEventGo = [];
      firesFrom = -Infinity;
    }

    const isRunning = runtime.playback === Playback.Play || runtime.playback === Playback.Roll;
    // the GO of an event fires its automatic cues, whatever the clock says
    if (
      !external &&
      isRunning &&
      runtime.eventNowId &&
      (runtime.eventNowId !== lastEventNowId || lastPlayback !== runtime.playback)
    ) {
      for (const cueId of getEventGoCues(getCues().cues, runtime.eventNowId)) {
        if (!state.cues[cueId]) fire(cueId, 'running', runtime);
      }
    }

    // a cue which fires can make its chain due, so we look again, a chain cannot be longer than the cues
    // chains follow a GO at any time, cues on the clock only fire while the show runs
    let nextFireTime: number | null = null;
    for (let i = 0; !external && i <= Object.keys(getCues().cues).length; i++) {
      const { cues, schedule } = getSchedule(runtime);
      const candidates: RundownCues = {};
      for (const cueId in cues) {
        const canFire = isRunning || isChainedCue(cues[cueId]);
        if (canFire && schedule[cueId]?.start >= firesFrom) candidates[cueId] = cues[cueId];
      }
      const due = getDueCues(candidates, schedule, state.cues, runtime.now);
      nextFireTime = getNextFireTime(candidates, schedule, state.cues, runtime.now);
      if (due.length === 0) break;
      for (const cueId of due) fire(cueId, 'running', runtime);
    }

    const settled = settleCuePlayback(state.cues, runtime.now);
    if (settled !== state.cues) state = { ...state, cues: settled };

    const hasEventChanged = lastEventNowId !== runtime.eventNowId;
    lastEventNowId = runtime.eventNowId;
    lastPlayback = runtime.playback;
    flush();
    if (hasEventChanged) onEventChange?.();
    moveShowOn(runtime);

    const nextTimes = pendingEventGo.map((pending) => pending.at);
    if (nextFireTime !== null) nextTimes.push(nextFireTime);
    wake?.(nextTimes.length > 0 ? Math.max(0, Math.min(...nextTimes) - runtime.now) : null);
  }

  /**
   * Gives the next event its GO once a cue asked for it
   * The request lapses when the show moved on by itself, or its cue stopped or was rearmed
   */
  function moveShowOn(runtime: CueRuntimeInput) {
    if (pendingEventGo.length === 0) return;
    pendingEventGo = pendingEventGo.filter((pending) => {
      const entry = state.cues[pending.cueId];
      return pending.eventId === runtime.eventNowId && (entry?.status === 'running' || entry?.status === 'done');
    });
    const due = pendingEventGo.find((pending) => runtime.now >= pending.at);
    if (!due) return;
    pendingEventGo = [];
    log('Cue GO next event', getCues().cues[due.cueId]?.label ?? due.cueId);
    startNextEvent();
  }

  /** @throws if the cue cannot have a GO */
  function assertArmed(cueId: TimelineCueId) {
    state = reconcile();
    if (!Object.hasOwn(getCues().cues, cueId)) throw new CueCommandError(`Cue ${cueId} not found`);
    const entry = state.cues[cueId];
    if (entry && entry.status !== 'test') throw new CueCommandError('Cue already played, rearm it first');
  }

  function go(cueId: TimelineCueId, context?: CueGoContext) {
    assertArmed(cueId);
    fire(cueId, 'running', getRuntime(), context);
    // its chain may be due already
    update();
  }

  /** @throws if no cue is waiting */
  function findNext(): TimelineCueId {
    state = reconcile();
    const runtime = getRuntime();
    const { cues, schedule } = getSchedule(runtime);
    const cueId = getNextCue(cues, schedule, state.cues, runtime.now);
    if (!cueId) throw new CueCommandError('No cue waiting');
    return cueId;
  }

  function goNext(context?: CueGoContext) {
    go(findNext(), context);
  }

  /**
   * The cue which the operator's Next plays
   * @returns null when every cue of the running event had its GO, and the show should move to the next event
   */
  function findNextInEvent(): TimelineCueId | null {
    state = reconcile();
    const runtime = getRuntime();
    if (!runtime.eventNowId) return null;
    const { cues, spans, resolved } = getCues();
    const span = spans.find((candidate) => candidate.id === runtime.eventNowId);
    if (!span) return null;
    return getNextCueInEvent(cues, resolved, span, state.cues);
  }

  /** @returns false when the show should move to the next event */
  function goNextInEvent(context?: CueGoContext): boolean {
    const cueId = findNextInEvent();
    if (!cueId) return false;
    go(cueId, context);
    return true;
  }

  function test(cueId: TimelineCueId) {
    state = reconcile();
    if (!getCues().cues[cueId]) throw new CueCommandError(`Cue ${cueId} not found`);
    fire(cueId, 'test', getRuntime());
    flush();
  }

  function rearm(cueId: TimelineCueId) {
    state = reconcile();
    if (state.cues[cueId]) {
      const cues = { ...state.cues };
      delete cues[cueId];
      state = { ...state, cues };
    }
    flush();
  }

  /** stops every running cue, they and their chains stay stopped until a rearm */
  function panic() {
    state = reconcile();
    const stopped = panicCuePlayback(state.cues, getRuntime().now);
    pendingEventGo = [];
    if (stopped !== state.cues) {
      state = { ...state, cues: stopped };
      log('Cue panic', 'all running cues');
    }
    onPanic?.();
    flush();
  }

  function rearmAll() {
    state = { ...reconcile(), cues: {} };
    pendingEventGo = [];
    flush();
  }

  return {
    update,
    go,
    goNext,
    goNextInEvent,
    findNext,
    findNextInEvent,
    assertArmed,
    test,
    rearm,
    rearmAll,
    panic,
    getState: () => state,
  };
}

function getRuntimeInput(): CueRuntimeInput {
  const runtime = getState();
  const day = runtime.rundown.currentDay ?? 0;
  // cues sit on the planned times of day, the relative offset leaves out a late start and would put them out of step
  const delay = runtime.offset.absolute;
  return {
    now: timeCore.timeOfDayNow() + day * dayInMs,
    delay: runtime.timer.playback === Playback.Stop ? 0 : delay,
    playback: runtime.timer.playback,
    eventNowId: runtime.eventNow && isOntimeEvent(runtime.eventNow) ? runtime.eventNow.id : null,
  };
}

export const cueService = createCueService({
  getRundown: getCurrentRundown,
  getRuntime: getRuntimeInput,
  emit: (playback) => eventStore.set('cuePlayback', playback),
  log: (message, cueLabel) => logger.info(LogOrigin.Playback, message, { cue: cueLabel }),
  startNextEvent: () => runtimeService.startNext(),
  isExternal: isExternalControl,
  onCueFired: (cueId, status, entry) => {
    if (status === 'running') {
      recordCueGo(cueId, entry);
      clearCueRequest();
    }
    const data = getCueAutomationData(cueId, status, entry);
    if (data) triggerCueAutomations(TimerLifeCycle.onCueGo, data);
  },
  onPanic: () => triggerCueAutomations(TimerLifeCycle.onCuePanic),
  onEventChange: clearCueRequest,
  wake: scheduleUpdate,
});

function recordCueGo(cueId: TimelineCueId, entry: CuePlaybackEntry) {
  const rundown = getCurrentRundown();
  const cue = rundown.cues?.[cueId];
  if (!cue) return;
  const times = resolveTimelineCues(rundown.cues ?? {}, getTimelineEventSpans(rundown))[cueId];
  const [scheduledDay, scheduledStart] = times ? splitDay(times.start) : [null, null];
  const [startedAtDay, startedAt] = splitDay(entry.firedAt);
  reportCueGo({
    cueId,
    label: cue.label,
    track: cue.track,
    scheduledStart,
    scheduledDay,
    startedAt,
    startedAtDay,
    timecode: entry.timecode ?? null,
    sender: entry.sender ?? null,
  });
}

/** splits a time of the timeline in the day of the show and a time of day */
function splitDay(time: number): [day: number, timeOfDay: number] {
  const day = Math.floor(time / dayInMs);
  return [day, time - day * dayInMs];
}

/**
 * What an automation can read about a cue: its own fields and the event it plays in
 */
function getCueAutomationData(
  cueId: TimelineCueId,
  status: 'running' | 'test',
  entry: CuePlaybackEntry,
): CueAutomationData | null {
  const rundown = getCurrentRundown();
  const cue = rundown.cues?.[cueId];
  if (!cue) return null;
  const spans = getTimelineEventSpans(rundown);
  const times = resolveTimelineCues(rundown.cues ?? {}, spans)[cueId];
  const span = times ? getEventAtTime(spans, times.start) : null;
  const spanEntry = span ? rundown.entries[span.id] : undefined;
  const event = spanEntry && isOntimeEvent(spanEntry) ? spanEntry : null;
  return {
    id: cue.id,
    label: cue.label,
    note: cue.note,
    track: cue.track,
    trackLabel: getProjectCustomFields()[cue.track]?.label ?? cue.track,
    status: status === 'test' ? 'test' : 'go',
    data: { ...cue.data },
    sender: entry.sender ?? '',
    timecode: entry.timecode?.value ?? '',
    event: event ? { id: event.id, cue: event.cue, title: event.title, custom: { ...event.custom } } : null,
  };
}

/** how often the cues follow the clock and the show, cues close to their time have an update of their own */
const updateInterval = 100;
let interval: NodeJS.Timeout | null = null;
let wakeTimeout: NodeJS.Timeout | null = null;
let stopListening: (() => void) | null = null;

function updateCues() {
  try {
    cueService.update();
  } catch (error) {
    logger.error(LogOrigin.Playback, 'Cue update failed', { error: String(error) });
  }
}

/**
 * Updates the cues at the exact time of the next one
 * The delay of the show and the clock can change, so only a cue due before the updates which follow is scheduled
 */
function scheduleUpdate(delay: number | null) {
  if (wakeTimeout) clearTimeout(wakeTimeout);
  wakeTimeout = null;
  if (delay === null || delay > 2 * updateInterval) return;
  wakeTimeout = setTimeout(updateCues, delay);
  wakeTimeout.unref?.();
}

/**
 * Starts following the clock and the playback of the show
 */
export function initCueService() {
  if (interval) clearInterval(interval);
  stopListening?.();
  cueService.update();
  interval = setInterval(updateCues, updateInterval);
  interval.unref?.();
  stopListening = onLifecycle((cycle) => {
    // starting an armed event answers a request, the event does not change
    if (cycle === TimerLifeCycle.onStart) clearCueRequest();
    updateCues();
  });
}
