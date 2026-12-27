import Button from '../../common/components/buttons/Button';
import { setCuePlayback, useCueControl, useTimecode } from '../../common/hooks/useSocket';
import { cx } from '../../common/utils/styleUtils';

import style from './CueControlStatus.module.scss';

/**
 * Tells who runs the cues, and hands them over by hand
 * Shows nothing while Ontime runs them and there is no controller to hand them to
 */
export default function CueControlStatus({ className }: { className?: string }) {
  const { mode, controller, request } = useCueControl();
  const timecode = useTimecode();
  const isConnected = controller?.connected ?? false;

  if (mode === 'ontime') {
    if (!controller || !isConnected) return null;
    return (
      <div className={cx([style.status, className])} data-testid='cue-control'>
        <span className={style.text}>
          <strong>Ontime runs the cues</strong> · {controller.name} is connected
        </span>
        <Button size='small' onClick={() => setCuePlayback.control('external')}>
          Hand over
        </Button>
      </div>
    );
  }

  const name = controller?.name ?? 'an external controller';
  return (
    <div
      className={cx([style.status, isConnected ? style.external : style.lost, className])}
      role={isConnected ? undefined : 'alert'}
      data-testid='cue-control'
    >
      <span className={style.text}>
        {isConnected ? (
          <strong>{name} runs the cues</strong>
        ) : (
          <>
            <strong>{controller ? `${name} is disconnected` : 'No cue controller connected'}</strong> · no cue fires
            until it is back, or you take control
          </>
        )}
        {request && ' · GO sent, waiting for an answer'}
      </span>
      {timecode && (
        <span className={style.timecode} data-testid='running-timecode'>
          {timecode}
        </span>
      )}
      <Button
        size='small'
        variant={isConnected ? 'subtle' : 'primary'}
        onClick={() => setCuePlayback.control('ontime')}
        data-testid='take-control'
      >
        Take control
      </Button>
    </div>
  );
}
