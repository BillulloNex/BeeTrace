import * as Headless from '@headlessui/react'
import clsx from 'clsx'
import React, { forwardRef } from 'react'
import { TouchTarget } from './button'
import { Link } from './link'

// Mastra-style badges: a soft tint of the tone with the tone as ink, one lightness per theme so no hue shouts.
const TONE = 'bg-[oklch(var(--badge-l)_var(--badge-c)_var(--badge-hue)/var(--badge-bg-alpha))] text-[oklch(var(--badge-l)_var(--badge-c)_var(--badge-hue))]'

const colors = {
  red: `[--badge-hue:24] ${TONE}`,
  orange: `[--badge-hue:50] ${TONE}`,
  amber: `[--badge-hue:75] ${TONE}`,
  yellow: `[--badge-hue:95] ${TONE}`,
  lime: `[--badge-hue:125] ${TONE}`,
  green: `[--badge-hue:150] ${TONE}`,
  emerald: `[--badge-hue:160] ${TONE}`,
  teal: `[--badge-hue:182] ${TONE}`,
  cyan: `[--badge-hue:205] ${TONE}`,
  sky: `[--badge-hue:230] ${TONE}`,
  blue: `[--badge-hue:255] ${TONE}`,
  indigo: `[--badge-hue:275] ${TONE}`,
  violet: `[--badge-hue:295] ${TONE}`,
  purple: `[--badge-hue:305] ${TONE}`,
  fuchsia: `[--badge-hue:325] ${TONE}`,
  pink: `[--badge-hue:350] ${TONE}`,
  rose: `[--badge-hue:10] ${TONE}`,
  zinc: 'bg-fill text-foreground',
}

type BadgeProps = { color?: keyof typeof colors }

export function Badge({ color = 'zinc', className, ...props }: BadgeProps & React.ComponentPropsWithoutRef<'span'>) {
  return (
    <span
      {...props}
      className={clsx(
        className,
        'inline-flex h-5 w-fit max-w-full shrink-0 items-center gap-x-1 rounded-[7px] px-2 text-column whitespace-nowrap shadow-inset forced-colors:outline',
        colors[color]
      )}
    />
  )
}

export const BadgeButton = forwardRef(function BadgeButton(
  {
    color = 'zinc',
    className,
    children,
    ...props
  }: BadgeProps & { className?: string; children: React.ReactNode } & (
      | ({ href?: never } & Omit<Headless.ButtonProps, 'as' | 'className'>)
      | ({ href: string } & Omit<React.ComponentPropsWithoutRef<typeof Link>, 'className'>)
    ),
  ref: React.ForwardedRef<HTMLElement>
) {
  let classes = clsx(
    className,
    'group relative inline-flex rounded-[7px] focus:not-data-focus:outline-hidden data-focus:outline-1 data-focus:outline-offset-2 data-focus:outline-border-focus'
  )

  return typeof props.href === 'string' ? (
    <Link {...props} className={classes} ref={ref as React.ForwardedRef<HTMLAnchorElement>}>
      <TouchTarget>
        <Badge color={color}>{children}</Badge>
      </TouchTarget>
    </Link>
  ) : (
    <Headless.Button {...props} className={classes} ref={ref}>
      <TouchTarget>
        <Badge color={color}>{children}</Badge>
      </TouchTarget>
    </Headless.Button>
  )
})
