/**
 * Per-message read-aloud control: one button in the assistant message's
 * IconActions row that plays the audio synthesized when the turn ended.
 * @module @dsh-external/dsh-read-aloud/client/MessageSpeechAction
 */

import { useCallback } from 'react'
import { IconLoadingOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { PauseOutlineIcon, PlayOutlineIcon } from './SpeechIcons.tsx'
import type { MessageSpeechActionProps } from './slots.ts'
import css from './MessageSpeechAction.module.css'

/**
 * One message's read-aloud button.
 * @param props - the owner's message identity, the injected verb, and the
 * shared playback hook.
 * @returns the play/stop control.
 */
export function MessageSpeechAction({ messageId, toggle, useSpeech, t }: MessageSpeechActionProps) {
  const status = useSpeech(view => (view.activeMessageId === messageId ? view.status : 'idle'))
  const onClick = useCallback(() => { toggle(messageId) }, [messageId, toggle])
  const label = status === 'loading'
    ? t('action.loading')
    : status === 'error'
      ? t('error.generic')
      : status === 'playing'
        ? t('action.pause')
        : status === 'paused' ? t('action.resume') : t('action.play')
  const variant = status === 'playing'
    ? css.active
    : status === 'loading' ? css.loading : status === 'error' ? css.failed : undefined
  const className = variant === undefined ? css.action : `${css.action} ${variant}`
  return (
    <Tooltip label={label} side="bottom">
      <button
        type="button"
        className={className}
        aria-label={label}
        aria-pressed={status === 'playing'}
        onClick={onClick}
      >
        {status === 'loading'
          ? <IconLoadingOutlineRegular />
          : status === 'playing' ? <PauseOutlineIcon /> : <PlayOutlineIcon />}
      </button>
    </Tooltip>
  )
}
