'use client'

import clsx from 'clsx'
import type React from 'react'
import { createContext, useContext, useState } from 'react'
import { Link } from './link'

// Mastra's inset table: a raised card (rounded-xl, p-1) holding a header row on the card and body rows on a
// slightly recessed row fill, separated by hairlines. `bleed` and `--gutter` from Catalyst are accepted but the
// table always sits inside its own card now.

const TableContext = createContext<{ bleed: boolean; dense: boolean; grid: boolean; striped: boolean }>({
  bleed: false,
  dense: false,
  grid: false,
  striped: false,
})

export function Table({
  bleed = false,
  dense = false,
  grid = false,
  striped = false,
  className,
  children,
  ...props
}: { bleed?: boolean; dense?: boolean; grid?: boolean; striped?: boolean } & React.ComponentPropsWithoutRef<'div'>) {
  return (
    <TableContext.Provider value={{ bleed, dense, grid, striped } as React.ContextType<typeof TableContext>}>
      <div {...props} className={clsx(className, 'rounded-xl bg-card p-1 shadow-raised')}>
        <div className="overflow-x-auto rounded-lg whitespace-nowrap">
          <table className="w-full border-separate border-spacing-0 text-left text-body-sm text-foreground tabular-nums">
            {children}
          </table>
        </div>
      </div>
    </TableContext.Provider>
  )
}

export function TableHead({ className, ...props }: React.ComponentPropsWithoutRef<'thead'>) {
  return <thead {...props} className={clsx(className, 'text-muted-foreground')} />
}

export function TableBody({ className, ...props }: React.ComponentPropsWithoutRef<'tbody'>) {
  return (
    <tbody
      {...props}
      className={clsx(
        className,
        '[&>tr+tr>td]:border-t [&>tr+tr>td]:border-separator',
        '[&>tr:first-child>td:first-child]:rounded-tl-lg [&>tr:first-child>td:last-child]:rounded-tr-lg',
        '[&>tr:last-child>td:first-child]:rounded-bl-lg [&>tr:last-child>td:last-child]:rounded-br-lg'
      )}
    />
  )
}

const TableRowContext = createContext<{ href?: string; target?: string; title?: string }>({
  href: undefined,
  target: undefined,
  title: undefined,
})

export function TableRow({
  href,
  target,
  title,
  className,
  ...props
}: { href?: string; target?: string; title?: string } & React.ComponentPropsWithoutRef<'tr'>) {
  let { striped } = useContext(TableContext)

  return (
    <TableRowContext.Provider value={{ href, target, title } as React.ContextType<typeof TableRowContext>}>
      <tr
        {...props}
        className={clsx(
          className,
          'group/row',
          href &&
            'cursor-pointer has-[[data-row-link][data-focus]]:outline-1 has-[[data-row-link][data-focus]]:-outline-offset-1 has-[[data-row-link][data-focus]]:outline-border-focus',
          striped && 'even:[&>td]:bg-[linear-gradient(var(--fill-subtle),var(--fill-subtle))]',
          href && 'hover:[&>td]:bg-[linear-gradient(var(--fill-subtle),var(--fill-subtle))]'
        )}
      />
    </TableRowContext.Provider>
  )
}

export function TableHeader({ className, ...props }: React.ComponentPropsWithoutRef<'th'>) {
  let { grid } = useContext(TableContext)

  return (
    <th
      {...props}
      className={clsx(
        className,
        'h-9 px-3 align-middle text-column whitespace-nowrap text-muted-foreground first:pl-3 last:pr-3',
        grid && 'border-l border-separator first:border-l-0'
      )}
    />
  )
}

export function TableCell({ className, children, ...props }: React.ComponentPropsWithoutRef<'td'>) {
  let { dense, grid } = useContext(TableContext)
  let { href, target, title } = useContext(TableRowContext)
  let [cellRef, setCellRef] = useState<HTMLElement | null>(null)

  return (
    <td
      ref={href ? setCellRef : undefined}
      {...props}
      className={clsx(
        className,
        'relative bg-row bg-clip-padding px-3 align-middle',
        dense ? 'h-9 py-1.5' : 'h-table-row py-2',
        grid && 'border-l border-separator first:border-l-0'
      )}
    >
      {href && (
        <Link
          data-row-link
          href={href}
          target={target}
          aria-label={title}
          tabIndex={cellRef?.previousElementSibling === null ? 0 : -1}
          className="absolute inset-0 focus:outline-hidden"
        />
      )}
      {children}
    </td>
  )
}
