import type React from 'react'

export function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col bg-sidebar lg:p-2">
      <div className="flex grow items-center justify-center bg-background p-6 lg:rounded-frame lg:border lg:border-surface-rim lg:p-10 lg:shadow-(--elevation-raised)">
        {children}
      </div>
    </main>
  )
}
