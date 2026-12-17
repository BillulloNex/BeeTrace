'use client'

import * as Headless from '@headlessui/react'
import clsx from 'clsx'
import React, { forwardRef } from 'react'
import { TouchTarget } from './button'
import { Link } from './link'

// Mastra Studio's sidebar: sits on the recessed `sidebar` fill, 30px nav rows with 13px medium labels,
// muted until hovered, and the current page on the `fill` rung rather than an indicator bar.

export function Sidebar({ className, ...props }: React.ComponentPropsWithoutRef<'nav'>) {
  return <nav {...props} className={clsx(className, 'flex h-full min-h-0 flex-col')} />
}

export function SidebarHeader({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) {
  return (
    <div
      {...props}
      className={clsx(className, 'flex flex-col pb-2 [&>[data-slot=section]+[data-slot=section]]:mt-2')}
    />
  )
}

export function SidebarBody({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) {
  return (
    <div
      {...props}
      className={clsx(
        className,
        'flex flex-1 flex-col overflow-y-auto [&>[data-slot=section]+[data-slot=section]]:mt-1'
      )}
    />
  )
}

export function SidebarFooter({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) {
  return (
    <div
      {...props}
      className={clsx(className, 'flex flex-col pt-2 [&>[data-slot=section]+[data-slot=section]]:mt-2')}
    />
  )
}

export function SidebarSection({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) {
  return <div {...props} data-slot="section" className={clsx(className, 'flex flex-col gap-px')} />
}

export function SidebarDivider({ className, ...props }: React.ComponentPropsWithoutRef<'hr'>) {
  return <hr {...props} className={clsx(className, 'mx-3 my-2 border-t border-separator')} />
}

export function SidebarSpacer({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) {
  return <div aria-hidden="true" {...props} className={clsx(className, 'mt-6 flex-1')} />
}

export function SidebarHeading({ className, ...props }: React.ComponentPropsWithoutRef<'h3'>) {
  return (
    <h3
      {...props}
      className={clsx(className, 'mt-3 flex min-h-7 items-center truncate pl-3 text-column text-muted-foreground')}
    />
  )
}

export const SidebarItem = forwardRef(function SidebarItem(
  {
    current,
    className,
    children,
    ...props
  }: { current?: boolean; className?: string; children: React.ReactNode } & (
    | ({ href?: never } & Omit<Headless.ButtonProps, 'as' | 'className'>)
    | ({ href: string } & Omit<Headless.ButtonProps<typeof Link>, 'as' | 'className'>)
  ),
  ref: React.ForwardedRef<HTMLAnchorElement | HTMLButtonElement>
) {
  let classes = clsx(
    // Base
    'relative flex h-control-md w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-3 text-left text-label whitespace-nowrap',
    'transition-colors duration-150 ease-out-custom',
    // Icons: leading at 18px, a trailing chevron at 16px
    '[&_svg]:size-[18px] [&_svg]:shrink-0 [&_svg]:text-muted-icon',
    '*:last:[svg]:ml-auto *:last:[svg]:size-4',
    // Avatar / logo
    '*:data-[slot=avatar]:-ml-0.5 *:data-[slot=avatar]:size-5',
    // Idle
    'text-muted-foreground',
    // Hover / press
    'data-hover:bg-fill-subtle data-hover:text-foreground data-hover:[&_svg]:text-icon data-active:bg-fill',
    // Current
    'data-current:bg-fill data-current:text-foreground data-current:[&_svg]:text-icon',
    // Focus
    'focus:not-data-focus:outline-hidden data-focus:outline-1 data-focus:outline-border-focus'
  )

  return (
    <span className={clsx(className, 'relative')}>
      {typeof props.href === 'string' ? (
        <Headless.CloseButton
          as={Link}
          {...props}
          className={classes}
          data-current={current ? 'true' : undefined}
          aria-current={current ? 'page' : undefined}
          ref={ref}
        >
          <TouchTarget>{children}</TouchTarget>
        </Headless.CloseButton>
      ) : (
        <Headless.Button
          {...props}
          className={classes}
          data-current={current ? 'true' : undefined}
          ref={ref}
        >
          <TouchTarget>{children}</TouchTarget>
        </Headless.Button>
      )}
    </span>
  )
})

export function SidebarLabel({ className, ...props }: React.ComponentPropsWithoutRef<'span'>) {
  return <span {...props} className={clsx(className, 'min-w-0 truncate')} />
}
