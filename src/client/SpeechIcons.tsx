import type { ReactElement } from 'react'

export function PlayOutlineIcon(): ReactElement {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" strokeWidth="1.35" aria-hidden="true">
      <path
        vectorEffect="non-scaling-stroke"
        d="M4.4 3.15C4.4 2.58 5.02 2.23 5.52 2.52L13.05 7.36C13.52 7.66 13.52 8.34 13.05 8.64L5.52 13.48C5.02 13.77 4.4 13.42 4.4 12.85V3.15Z"
        stroke="currentColor"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function PauseOutlineIcon(): ReactElement {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" strokeWidth="1.35" aria-hidden="true">
      <rect vectorEffect="non-scaling-stroke" x="3.5" y="2.25" width="2.9" height="11.5" rx="1.1" stroke="currentColor" />
      <rect vectorEffect="non-scaling-stroke" x="9.6" y="2.25" width="2.9" height="11.5" rx="1.1" stroke="currentColor" />
    </svg>
  )
}
