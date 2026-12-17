import * as Headless from '@headlessui/react'
import clsx from 'clsx'
import React, { forwardRef } from 'react'

export function InputGroup({ children }: React.ComponentPropsWithoutRef<'span'>) {
  return (
    <span
      data-slot="control"
      className={clsx(
        'relative isolate block',
        // A leading or trailing adornment: a Lucide/Heroicons svg, or any element marked data-slot=icon
        'has-[>:is(svg,[data-slot=icon]):first-child]:[&_input]:pl-8 has-[>:is(svg,[data-slot=icon]):last-child]:[&_input]:pr-8',
        '[&>:is(svg,[data-slot=icon])]:pointer-events-none [&>:is(svg,[data-slot=icon])]:absolute [&>:is(svg,[data-slot=icon])]:top-1/2 [&>:is(svg,[data-slot=icon])]:z-10 [&>:is(svg,[data-slot=icon])]:-translate-y-1/2',
        '[&>svg]:size-4 [&>svg]:text-muted-icon',
        '[&>:is(svg,[data-slot=icon]):first-child]:left-3 [&>:is(svg,[data-slot=icon]):last-child]:right-3'
      )}
    >
      {children}
    </span>
  )
}

const dateTypes = ['date', 'datetime-local', 'month', 'time', 'week']
type DateType = (typeof dateTypes)[number]

export const Input = forwardRef(function Input(
  {
    className,
    ...props
  }: {
    className?: string
    type?: 'email' | 'number' | 'password' | 'search' | 'tel' | 'text' | 'url' | DateType
  } & Omit<Headless.InputProps, 'as' | 'className'>,
  ref: React.ForwardedRef<HTMLInputElement>
) {
  return (
    <span
      data-slot="control"
      className={clsx([className, 'relative block w-full has-data-disabled:opacity-50'])}
    >
      <Headless.Input
        ref={ref}
        {...props}
        className={clsx([
          // Date classes
          props.type &&
            dateTypes.includes(props.type) && [
              '[&::-webkit-datetime-edit-fields-wrapper]:p-0',
              '[&::-webkit-date-and-time-value]:min-h-[1.5em]',
              '[&::-webkit-datetime-edit]:inline-flex',
              '[&::-webkit-datetime-edit]:p-0',
              '[&::-webkit-datetime-edit-year-field]:p-0',
              '[&::-webkit-datetime-edit-month-field]:p-0',
              '[&::-webkit-datetime-edit-day-field]:p-0',
              '[&::-webkit-datetime-edit-hour-field]:p-0',
              '[&::-webkit-datetime-edit-minute-field]:p-0',
              '[&::-webkit-datetime-edit-second-field]:p-0',
              '[&::-webkit-datetime-edit-millisecond-field]:p-0',
              '[&::-webkit-datetime-edit-meridiem-field]:p-0',
            ],
          // Mastra field: pill, 30px, field fill with an inset rim that focus repaints
          'relative block h-control-md w-full appearance-none rounded-full px-3 text-body-sm',
          'bg-field text-foreground shadow-input placeholder:text-placeholder',
          'transition-shadow duration-150 ease-out-custom',
          'data-hover:not-data-focus:[--surface-tint:var(--fill-subtle)]',
          'focus:outline-hidden data-focus:[--field-rim:var(--border-focus)]',
          'data-invalid:[--field-rim:var(--destructive-indicator)]',
          'data-disabled:cursor-not-allowed',
        ])}
      />
    </span>
  )
})
