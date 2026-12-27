import {
  ApiActionTag,
  LogOrigin,
  MessageState,
  OffsetMode,
  OntimeEvent,
  PatchWithId,
  Playback,
  SimpleDirection,
  SimplePlayback,
} from 'ontime-types';
import { MILLIS_PER_HOUR } from 'ontime-utils';
import { DeepPartial } from 'ts-essentials';

import { socket } from '../adapters/WebsocketAdapter.js';
import * as logger from '../api-data/logs/logs.service.js';
import { getCurrentRundown, getProjectCustomFields } from '../api-data/rundown/rundown.dao.js';
import { editEntry } from '../api-data/rundown/rundown.service.js';
import { ONTIME_VERSION } from '../ONTIME_VERSION.js';
import { auxTimerService } from '../services/aux-timer-service/auxTimer.service.js';
import { cueService, type CueGoContext } from '../services/cue-service/cue.service.js';
import {
  attachController,
  detachController,
  isController,
  isExternalControl,
  requestGo,
  setCueControl,
  setRunningTimecode,
} from '../services/cue-service/cueControl.service.js';
import * as messageService from '../services/message-service/message.service.js';
import { validateMessage, validateTimerMessage } from '../services/message-service/message.utils.js';
import { runtimeService } from '../services/runtime-service/runtime.service.js';
import { handleTeleprompterCommand } from '../services/teleprompter-service/teleprompter.service.js';
import { eventStore } from '../stores/EventStore.js';
import * as assert from '../utils/assert.js';
import { coerceEnum } from '../utils/coerceType.js';
import { parseCueCommand, parseRunningTimecode } from './integration.cues.js';
import { parseTeleprompterCommand } from './integration.teleprompter.js';
import { isValidChangeProperty, parseProperty } from './integration.utils.js';

let lastRequest: Date | null = null;

/** actions which change playback, the log tells who sent them; others are reads or repeat while typing */
const attributedActions = new Set<ApiActionTag>([
  'start',
  'pause',
  'stop',
  'reload',
  'roll',
  'load',
  'addtime',
  'auxtimer',
  'offsetmode',
  'cue',
]);

/** the websocket client which sent an action */
type ActionClient = { id: string; name: string; type: string };
type ActionSender = { source: 'osc' | 'ws' | 'http'; client?: ActionClient };

export function dispatchFromAdapter(
  tag: string,
  payload: unknown,
  source: ActionSender['source'],
  client?: ActionClient,
) {
  const action = tag.toLowerCase();
  const handler = actionHandlers[action as ApiActionTag];
  lastRequest = new Date();

  if (handler) {
    if (attributedActions.has(action as ApiActionTag)) {
      logger.info(LogOrigin.Api, 'Action received', { action, source, client: client?.name });
    }
    return handler(payload, { source, client });
  } else {
    throw new Error(`Unhandled message ${tag}`);
  }
}

export function getLastRequest() {
  return lastRequest;
}

type ActionHandler =
  | ((payload: unknown, sender: ActionSender) => { payload: unknown })
  | ((payload: unknown, sender: ActionSender) => Promise<{ payload: unknown }>);

/**
 * While a controller runs the cues, the buttons of Ontime ask it for a GO
 * A GO from the controller, or from any other integration, is an order and plays
 */
function shouldAskController({ client }: ActionSender): boolean {
  return client?.type === 'ontime' && !isController(client.id) && isExternalControl();
}

function getSenderName({ source, client }: ActionSender): string {
  return client?.name ?? source;
}

function getGoContext(sender: ActionSender): CueGoContext {
  return { sender: getSenderName(sender) };
}

const actionHandlers: Record<ApiActionTag, ActionHandler> = {
  /* General */
  version: () => ({ payload: ONTIME_VERSION }),
  poll: () => ({
    payload: eventStore.poll(),
  }),
  change: async (payload) => {
    assert.isObject(payload);
    if (Object.keys(payload).length === 0) {
      throw new Error('Payload is empty');
    }

    const id = Object.keys(payload).at(0);
    if (!id) {
      throw new Error('Missing Event ID');
    }

    const { entries, id: currentRundownId } = getCurrentRundown();
    const customFields = getProjectCustomFields();

    const targetEntry = entries[id];
    if (!targetEntry) {
      throw new Error('ID do not exits in rundown');
    }

    const data = payload[id as keyof typeof payload];
    const patchEntry: PatchWithId<OntimeEvent> = { id }; // It is not necessarily an event could also be milestone or group but we don't need to track that in the typing here

    Object.entries(data).forEach(([property, value]) => {
      if (!isValidChangeProperty(targetEntry, property, value, customFields)) {
        throw new Error('Invalid property or value');
      }
      const newObjectProperty = parseProperty(property, value);
      if (patchEntry.custom && newObjectProperty.custom) {
        Object.assign(patchEntry.custom, newObjectProperty.custom);
      } else {
        Object.assign(patchEntry, newObjectProperty);
      }
    });

    await editEntry(currentRundownId, patchEntry);
    return { payload: 'success' };
  },
  /* Message Service */
  message: (payload) => {
    assert.isObject(payload);

    const patch: DeepPartial<MessageState> = {
      timer: 'timer' in payload ? validateTimerMessage(payload.timer) : undefined,
      secondary: 'secondary' in payload ? validateMessage(payload.secondary) : undefined,
    };

    const newMessage = messageService.patch(patch);
    return { payload: newMessage };
  },
  /* Playback */
  start: (payload, sender) => {
    if (payload === undefined) {
      const armedEventId = eventStore.get('timer')?.playback === Playback.Armed ? eventStore.get('eventNow')?.id : null;
      if (armedEventId && shouldAskController(sender)) {
        requestGo({ cueId: null, eventId: armedEventId }, getSenderName(sender));
        return { payload: 'requested' };
      }
      return successPayloadOrError(runtimeService.start(), 'Unable to start');
    }

    if (payload && typeof payload === 'object') {
      if ('index' in payload) {
        const eventIndex = numberOrError(payload.index);
        if (eventIndex <= 0) {
          throw new Error(`Event index out of range ${eventIndex}`);
        }
        // Indexes in frontend are 1 based
        return successPayloadOrError(
          runtimeService.startByIndex(eventIndex - 1),
          `Event index not recognised or out of range ${eventIndex}`,
        );
      }

      if ('id' in payload) {
        assert.isString(payload.id);
        return successPayloadOrError(runtimeService.startById(payload.id), `Unable to start ID: ${payload.id}`);
      }

      if ('cue' in payload) {
        const cue = extractCue(payload.cue);
        return successPayloadOrError(runtimeService.startByCue(cue), `Unable to start CUE: ${cue}`);
      }
    }

    if (payload === 'next') {
      if (shouldAskController(sender)) {
        const cueId = cueService.findNextInEvent();
        const eventId = cueId ? null : (eventStore.get('eventNext')?.id ?? null);
        requestGo({ cueId, eventId }, getSenderName(sender));
        return { payload: 'requested' };
      }
      // the cues of the running event play before the show moves on
      if (cueService.goNextInEvent(getGoContext(sender))) return { payload: 'success' };
      return successPayloadOrError(runtimeService.startNext(), 'Unable to start next event');
    }

    if (payload === 'previous') {
      return successPayloadOrError(runtimeService.startPrevious(), 'Unable to start previous event');
    }

    throw new Error('No matching start function');
  },
  pause: () => {
    runtimeService.pause();
    return { payload: 'success' };
  },
  stop: () => {
    runtimeService.stop();
    return { payload: 'success' };
  },
  reload: () => {
    runtimeService.reload();
    return { payload: 'success' };
  },
  roll: () => {
    runtimeService.roll();
    return { payload: 'success' };
  },
  load: (payload) => {
    if (payload && typeof payload === 'object') {
      if ('index' in payload) {
        const eventIndex = numberOrError(payload.index);
        if (eventIndex <= 0) {
          throw new Error(`Event index out of range ${eventIndex}`);
        }
        // Indexes in frontend are 1 based
        return successPayloadOrError(
          runtimeService.loadByIndex(eventIndex - 1),
          `Event index not recognised or out of range ${eventIndex}`,
        );
      }

      if ('id' in payload) {
        assert.isString(payload.id);
        return successPayloadOrError(runtimeService.loadById(payload.id), `Unable to load ID: ${payload.id}`);
      }

      if ('cue' in payload) {
        const cue = extractCue(payload.cue);
        return successPayloadOrError(runtimeService.loadByCue(cue), `Unable to load CUE: ${cue}`);
      }
    }

    if (payload === 'next') {
      return successPayloadOrError(runtimeService.loadNext(), 'Unable to load next event');
    }

    if (payload === 'previous') {
      return successPayloadOrError(runtimeService.loadPrevious(), 'Unable to load previous event');
    }
    throw new Error('No matching method provided');
  },
  addtime: (payload) => {
    const time = (() => {
      if (payload && typeof payload === 'object') {
        if ('add' in payload) return numberOrError(payload.add);
        if ('remove' in payload) return numberOrError(payload.remove) * -1;
      }
      return numberOrError(payload);
    })();

    assert.isNumber(time);
    if (time === 0) {
      return { payload: 'success' };
    }

    if (Math.abs(time) > MILLIS_PER_HOUR) {
      throw new Error(`Payload too large: ${time}`);
    }

    runtimeService.addTime(time);
    return { payload: 'success' };
  },
  /**
   * Auxiliary timers, payload can be either:
   *
   * 1. a simple playback command
   * {
   *  "1": "start" | "pause" | "stop"
   * }
   *
   * - or -
   *
   * 2. a patch object with properties
   * {
   *   "1": {
   *       duration: "count-down"
   *   }
   * }
   *
   */
  auxtimer: (payload) => {
    assert.isObject(payload);
    const timerIndex = Object.keys(payload).at(0);
    if (timerIndex !== '1' && timerIndex !== '2' && timerIndex !== '3') {
      throw new Error('Invalid auxtimer index');
    }

    const command = payload[timerIndex as keyof typeof payload] as unknown;
    const index = Number(timerIndex);

    // 1. handle simple playback commands: start, pause, stop
    if (typeof command === 'string') {
      switch (command) {
        case SimplePlayback.Start:
          return { payload: auxTimerService.start(index) };
        case SimplePlayback.Pause:
          return { payload: auxTimerService.pause(index) };
        case SimplePlayback.Stop:
          return { payload: auxTimerService.stop(index) };
        default:
          throw new Error('Invalid command');
      }
    }

    // 2. command can be a patch object: duration, addtime, direction
    if (command && typeof command === 'object') {
      if ('duration' in command) {
        return { payload: auxTimerService.setTime(numberOrError(command.duration), index) };
      }
      if ('addtime' in command) {
        return { payload: auxTimerService.addTime(numberOrError(command.addtime), index) };
      }
      if ('direction' in command) {
        if (command.direction === SimpleDirection.CountUp || command.direction === SimpleDirection.CountDown) {
          return { payload: auxTimerService.setDirection(command.direction, index) };
        }
        throw new Error('Invalid direction payload');
      }
    }
    throw new Error('No matching method provided');
  },
  /* Client */
  client: (payload) => {
    assert.isObject(payload);
    if (!('target' in payload) || typeof payload.target != 'string') {
      throw new Error('No or invalid client target');
    }

    if ('rename' in payload && typeof payload.rename == 'string') {
      const { target, rename } = payload;
      socket.renameClient(target, rename);
      return { payload: 'success' };
    }

    if ('redirect' in payload && typeof payload.redirect == 'string') {
      const { target, redirect } = payload;
      socket.redirectClient(target, redirect);
      return { payload: 'success' };
    }

    if ('identify' in payload && typeof payload.identify == 'boolean') {
      const { target, identify } = payload;
      socket.identifyClient(target, identify);
      return { payload: 'success' };
    }

    throw new Error('No matching method provided');
  },
  offsetmode: (payload) => {
    const mode = coerceEnum<OffsetMode>(payload, OffsetMode);
    runtimeService.setOffsetMode(mode);
    return { payload: 'success' };
  },
  /* Timeline cues */
  cue: async (payload, sender) => {
    const command = parseCueCommand(payload);
    switch (command.type) {
      case 'next':
        if (shouldAskController(sender)) {
          requestGo({ cueId: cueService.findNext(), eventId: null }, getSenderName(sender));
          return { payload: 'requested' };
        }
        cueService.goNext(getGoContext(sender));
        break;
      case 'go':
        if (shouldAskController(sender)) {
          cueService.assertArmed(command.cueId);
          requestGo({ cueId: command.cueId, eventId: null }, getSenderName(sender));
          return { payload: 'requested' };
        }
        cueService.go(command.cueId, {
          ...getGoContext(sender),
          ...(command.timecode && { timecode: command.timecode }),
        });
        break;
      case 'rearm':
        cueService.rearm(command.cueId);
        break;
      case 'test':
        cueService.test(command.cueId);
        break;
      case 'panic':
        cueService.panic();
        break;
      case 'rearm-all':
        cueService.rearmAll();
        break;
      case 'control':
        await setCueControl(command.mode);
        break;
      case 'controller':
        if (!sender.client) throw new Error('A cue controller connects over websocket');
        if (command.action === 'attach') attachController(sender.client.id, sender.client.name);
        else detachController(sender.client.id);
        break;
      default:
        command satisfies never;
    }
    return { payload: 'success' };
  },
  /* the clock of a controller, arrives up to every frame */
  timecode: (payload) => {
    setRunningTimecode(parseRunningTimecode(payload));
    return { payload: 'success' };
  },
  /* Teleprompter */
  teleprompter: (payload) => {
    const command = parseTeleprompterCommand(payload);
    return { payload: handleTeleprompterCommand(command) };
  },
};

/**
 * Returns a value of type number, converting if necessary
 * Otherwise throws
 * @param value
 * @returns number
 * @throws
 */
function numberOrError(value: unknown) {
  const converted = Number(value);
  if (isNaN(converted)) {
    throw new Error('Payload is not a valid number');
  }
  return converted;
}

function extractCue(value: unknown): string {
  if (typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'string') {
    return value;
  }
  throw new Error('Payload is not a valid string or number');
}

function successPayloadOrError(success: boolean, error: string) {
  if (!success) {
    throw new Error(error);
  }
  return { payload: 'success' };
}
