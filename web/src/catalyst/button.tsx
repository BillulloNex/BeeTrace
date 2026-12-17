import * as Headless from '@headlessui/react'
import clsx from 'clsx'
import React, { forwardRef } from 'react'
import { Link } from './link'

// Mastra-style buttons: pill shaped, 30px tall, 13px medium labels.
// Solid is the inverse fill (ink on the page), outline is a raised field, plain is ghost, red is destructive.
const styles = {
  base: [
    'relative isolate inline-flex h-control-md shrink-0 items-center justify-center gap-1.5 rounded-full px-3 text-label whitespace-nowrap',
    'transition-[color,background-color,box-shadow] duration-150 ease-out-custom',
    // Focus
    'focus:not-data-focus:outline-hidden data-focus:outline-1 data-focus:outline-offset-2 data-focus:outline-border-focus',
    // Disabled
    'data-disabled:cursor-not-allowed data-disabled:opacity-50',
    // Icons (Heroicons mark themselves data-slot=icon; Lucide icons are plain svgs)
    'has-[>svg:first-child]:pl-2.5 has-[>span+svg]:pl-2.5 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-(--btn-icon)',
  ],
  solid: [
    'bg-fill-inverse text-background [--btn-icon:currentColor]',
    'data-hover:bg-fill-inverse-hover data-active:bg-fill-inverse-active',
  ],
  outline: [
    'bg-field text-foreground shadow-input [--btn-icon:var(--icon)]',
    'data-hover:[--surface-tint:var(--fill-subtle)] data-active:[--surface-tint:var(--fill)]',
  ],
  plain: [
    'bg-transparent text-muted-foreground [--btn-icon:var(--muted-icon)]',
    'data-hover:bg-fill-subtle data-hover:text-foreground data-hover:[--btn-icon:var(--icon)] data-active:bg-fill',
  ],
  colors: {
    'dark/zinc': [],
    light: [],
    'dark/white': [],
    dark: [],
    white: [],
    zinc: [],
    indigo: [],
    cyan: [],
    red: [
      'bg-fill-destructive! text-white! data-hover:bg-fill-destructive-hover! data-active:bg-fill-destructive-hover!',
    ],
    orange: [],
    amber: [],
    yellow: [],
    lime: [],
    green: [],
    emerald: [],
    teal: [],
    sky: [],
    blue: [],
    violet: [],
    purple: [],
    fuchsia: [],
    pink: [],
    rose: [],
  } as Record<string, string[]>,
}

type ButtonProps = (
  | { color?: 'dark/zinc' | 'light' | 'dark/white' | 'dark' | 'white' | 'zinc' | 'indigo' | 'cyan' | 'red' | 'orange' | 'amber' | 'yellow' | 'lime' | 'green' | 'emerald' | 'teal' | 'sky' | 'blue' | 'violet' | 'purple' | 'fuchsia' | 'pink' | 'rose'; outline?: never; plain?: never }
  | { color?: never; outline: true; plain?: never }
  | { color?: never; outline?: never; plain: true }
) & { className?: string; children: React.ReactNode } & (
    | ({ href?: never } & Omit<Headless.ButtonProps, 'as' | 'className'>)
    | ({ href: string } & Omit<React.ComponentPropsWithoutRef<typeof Link>, 'className'>)
  )

export const Button = forwardRef(function Button(
  { color, outline, plain, className, children, ...props }: ButtonProps,
  ref: React.ForwardedRef<HTMLElement>
) {
  let classes = clsx(
    className,
    styles.base,
    outline ? styles.outline : plain ? styles.plain : clsx(styles.solid, styles.colors[color ?? 'dark/zinc'])
  )

  return typeof props.href === 'string' ? (
    <Link {...props} className={classes} ref={ref as React.ForwardedRef<HTMLAnchorElement>}>
      <TouchTarget>{children}</TouchTarget>
    </Link>
  ) : (
    <Headless.Button {...props} className={clsx(classes, 'cursor-pointer')} ref={ref}>
      <TouchTarget>{children}</TouchTarget>
    </Headless.Button>
  )
})

/**
 * Expand the hit area to at least 44×44px on touch devices
 */
export function TouchTarget({ children }: { children: React.ReactNode }) {
  return (
    <>
      <span
        className="absolute top-1/2 left-1/2 size-[max(100%,2.75rem)] -translate-x-1/2 -translate-y-1/2 pointer-fine:hidden"
        aria-hidden="true"
      />
      {children}
    </>
  )
}
