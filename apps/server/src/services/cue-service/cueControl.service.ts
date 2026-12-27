import {
  type CueControl,
  type CueControlMode,
  type CueGoRequest,
  LogOrigin,
  MessageTag,
  RefetchKey,
  type Timecode,
} from 'ontime-types';
import { generateId } from 'ontime-utils';

import { socket } from '../../adapters/WebsocketAdapter.js';
import * as logger from '../../api-data/logs/logs.service.js';
import { getDataProvider } from '../../classes/data-provider/DataProvider.js';
import { timeOfDayNow } from '../../lib/time-core/timeCore.js';
import { eventStore } from '../../stores/EventStore.js';
import { notifyChange, onChange } from '../change-service/change.service.js';

/**
 * Who runs the cues: Ontime, or a controller which follows a clock of its own
 * The mode is a setting of the project, so a restart in the middle of a show does not start firing cues
 * The controller is a websocket client, losing it never changes the mode
 */

type Controller = { id: string; name: string; connected: boolean; stopWatching: () => void };

let controller: Controller | null = null;
let request: CueControl['request'] = null;
let stopListening: (() => void) | null = null;

export function isExternalControl(): boolean {
  return getDataProvider().getSettings().cueControl === 'external';
}

export function isController(clientId: string): boolean {
  return controller?.id === clientId;
}

function publish() {
  const state: CueControl = {
    mode: isExternalControl() ? 'external' : 'ontime',
    controller: controller && { name: controller.name, connected: controller.connected },
    request,
  };
  eventStore.set('cueControl', state);
}

export function initCueControl() {
  publish();
  // another project brings its own mode
  stopListening = onChange(({ target }) => {
    if (target === RefetchKey.All || target === RefetchKey.Settings) publish();
  });
}

export function shutdownCueControl() {
  stopListening?.();
  stopListening = null;
  controller?.stopWatching();
  controller = null;
}

export async function setCueControl(mode: CueControlMode) {
  const settings = getDataProvider().getSettings();
  if (settings.cueControl === mode) return;
  request = null;
  // the new mode applies from here, only persisting it is deferred
  const saved = getDataProvider().setSettings({ ...settings, cueControl: mode });
  logger.info(LogOrigin.Playback, 'Cue control changed', { state: mode });
  notifyChange(RefetchKey.Settings);
  await saved;
}

/**
 * Makes a client the controller, in place of any other: a controller which reconnects arrives before its old socket closes
 * It does not change who runs the cues, so a controller coming back does not undo an operator who took over
 */
export function attachController(clientId: string, name: string) {
  controller?.stopWatching();
  const attached: Controller = { id: clientId, name, connected: true, stopWatching: () => {} };
  controller = attached;
  attached.stopWatching = socket.watchClient(clientId, (connected) => {
    attached.connected = connected;
    if (connected) {
      logger.info(LogOrigin.Playback, 'Cue controller connected', { client: name });
    } else {
      logger.warning(LogOrigin.Playback, 'Cue controller lost', { client: name });
      // nobody is left to answer it, and a clock which stopped arriving is not running
      request = null;
      setRunningTimecode(null);
    }
    publish();
  });
  logger.info(LogOrigin.Playback, 'Cue controller connected', { client: name });
  publish();
}

export function detachController(clientId: string) {
  if (!controller || controller.id !== clientId) return;
  logger.info(LogOrigin.Playback, 'Cue controller disconnected', { client: controller.name });
  controller.stopWatching();
  controller = null;
  request = null;
  setRunningTimecode(null);
  publish();
}

/**
 * Asks the controller for the GO of a cue, or of an event
 * @throws if there is no controller to ask
 */
export function requestGo(target: Pick<CueGoRequest, 'cueId' | 'eventId'>, from: string) {
  if (!controller?.connected) {
    throw new Error('No cue controller connected, take control to run the cues from Ontime');
  }
  request = { id: generateId(), ...target, from, at: timeOfDayNow() };
  socket.sendToClient(controller.id, MessageTag.CueRequest, request);
  logger.info(LogOrigin.Playback, 'Cue GO requested', { client: from, target: controller.name });
  publish();
}

/** a GO answered the request, or the show moved on */
export function clearCueRequest() {
  if (!request) return;
  request = null;
  publish();
}

export function setRunningTimecode(timecode: Timecode | null) {
  const current = eventStore.get('timecode') ?? null;
  if (current === timecode) return;
  if (current?.value === timecode?.value && current?.frame === timecode?.frame && current?.rate === timecode?.rate) {
    return;
  }
  eventStore.set('timecode', timecode);
}
