'use client'

import * as Headless from '@headlessui/react'
import { Menu, X } from 'lucide-react'
import React, { useState } from 'react'

const iconButton =
  'inline-flex size-control-md shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-fill-subtle hover:text-foreground focus-visible:outline-1 focus-visible:outline-border-focus [&_svg]:size-[18px]'

function MobileSidebar({ open, close, children }: React.PropsWithChildren<{ open: boolean; close: () => void }>) {
  return (
    <Headless.Dialog open={open} onClose={close} className="lg:hidden">
      <Headless.DialogBackdrop
        transition
        className="fixed inset-0 bg-scrim transition data-closed:opacity-0 data-enter:duration-300 data-enter:ease-out data-leave:duration-200 data-leave:ease-in"
      />
      <Headless.DialogPanel
        transition
        className="fixed inset-y-0 w-3/4 max-w-72 transition duration-300 ease-in-out data-closed:-translate-x-full"
      >
        <div className="flex h-full flex-col bg-sidebar px-2 py-2">
          <div className="flex h-header items-center justify-end">
            <Headless.CloseButton className={iconButton} aria-label="Close navigation">
              <X />
            </Headless.CloseButton>
          </div>
          {children}
        </div>
      </Headless.DialogPanel>
    </Headless.Dialog>
  )
}

/**
 * Mastra Studio's app shell: the sidebar sits on the recessed `sidebar` fill and the page lives in a
 * rounded main frame inset 8px from the window. Below lg the sidebar is a drawer behind a 48px top bar
 * and the page runs edge to edge.
 */
export function SidebarLayout({
  navbar,
  sidebar,
  header,
  children,
}: React.PropsWithChildren<{ navbar: React.ReactNode; sidebar: React.ReactNode; header?: React.ReactNode }>) {
  let [showSidebar, setShowSidebar] = useState(false)

  return (
    <div className="relative isolate flex min-h-svh w-full bg-sidebar max-lg:flex-col">
      {/* Sidebar on desktop */}
      <div className="fixed inset-y-0 left-0 w-sidebar p-2 max-lg:hidden">{sidebar}</div>

      {/* Sidebar on mobile */}
      <MobileSidebar open={showSidebar} close={() => setShowSidebar(false)}>
        {sidebar}
      </MobileSidebar>

      {/* Top bar on mobile */}
      <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-3 border-b border-border bg-sidebar px-3 lg:hidden">
        <button type="button" className={iconButton} onClick={() => setShowSidebar(true)} aria-label="Open navigation">
          <Menu />
        </button>
        <div className="min-w-0 flex-1">{navbar}</div>
      </header>

      {/* Main frame */}
      <main className="flex min-w-0 flex-1 flex-col lg:py-2 lg:pr-2 lg:pl-sidebar">
        <div className="flex grow flex-col bg-background lg:rounded-frame lg:border lg:border-surface-rim lg:shadow-(--elevation-raised)">
          {header}
          <div className="w-full grow px-4 pt-4 pb-10 sm:px-6 sm:pt-6">
            <div className="mx-auto max-w-(--breakpoint-2xl)">{children}</div>
          </div>
        </div>
      </main>
    </div>
  )
}
