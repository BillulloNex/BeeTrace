import clsx from 'clsx'

export function DescriptionList({ className, ...props }: React.ComponentPropsWithoutRef<'dl'>) {
  return (
    <dl
      {...props}
      className={clsx(className, 'grid grid-cols-1 text-body-sm sm:grid-cols-[min(50%,--spacing(80))_auto]')}
    />
  )
}

export function DescriptionTerm({ className, ...props }: React.ComponentPropsWithoutRef<'dt'>) {
  return (
    <dt
      {...props}
      className={clsx(
        className,
        'col-start-1 border-t border-separator pt-2.5 text-muted-foreground first:border-none sm:py-2.5'
      )}
    />
  )
}

export function DescriptionDetails({ className, ...props }: React.ComponentPropsWithoutRef<'dd'>) {
  return (
    <dd
      {...props}
      className={clsx(
        className,
        'pt-0.5 pb-2.5 text-foreground sm:border-t sm:border-separator sm:py-2.5 sm:nth-2:border-none'
      )}
    />
  )
}
