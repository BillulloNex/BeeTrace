import * as Headless from '@headlessui/react'
import clsx from 'clsx'
import React, { forwardRef } from 'react'

export const Select = forwardRef(function Select(
  { className, multiple, ...props }: { className?: string } & Omit<Headless.SelectProps, 'as' | 'className'>,
  ref: React.ForwardedRef<HTMLSelectElement>
) {
  return (
    <span
      data-slot="control"
      className={clsx([className, 'group relative block w-full has-data-disabled:opacity-50'])}
    >
      <Headless.Select
        ref={ref}
        multiple={multiple}
        {...props}
        className={clsx([
          // Mastra field trigger: pill, 30px, field fill with an inset rim
          'relative block w-full appearance-none rounded-full text-body-sm',
          multiple ? 'px-3 py-1.5' : 'h-control-md pr-8 pl-3',
          '[&_optgroup]:font-medium',
          'bg-field text-foreground shadow-input *:bg-card *:text-foreground',
          'transition-shadow duration-150 ease-out-custom cursor-pointer',
          'data-hover:not-data-focus:[--surface-tint:var(--fill-subtle)]',
          'focus:outline-hidden data-focus:[--field-rim:var(--border-focus)]',
          'data-invalid:[--field-rim:var(--destructive-indicator)]',
          'data-disabled:cursor-not-allowed',
        ])}
      />
      {!multiple && (
        <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2.5">
          <svg
            className="size-3.5 stroke-muted-icon forced-colors:stroke-[CanvasText]"
            viewBox="0 0 16 16"
            aria-hidden="true"
            fill="none"
          >
            <path d="M5.75 10.75L8 13L10.25 10.75" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
            <path d="M10.25 5.25L8 3L5.75 5.25" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      )}
    </span>
  )
})
