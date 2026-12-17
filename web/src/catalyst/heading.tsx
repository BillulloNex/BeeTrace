import clsx from 'clsx'

type HeadingProps = { level?: 1 | 2 | 3 | 4 | 5 | 6 } & React.ComponentPropsWithoutRef<
  'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
>

/** Page title: Mastra's `heading` role (16px, medium). */
export function Heading({ className, level = 1, ...props }: HeadingProps) {
  let Element: `h${typeof level}` = `h${level}`

  return <Element {...props} className={clsx(className, 'text-heading text-foreground')} />
}

/** Section and card titles: Mastra's `subheading` role (14px, medium). */
export function Subheading({ className, level = 2, ...props }: HeadingProps) {
  let Element: `h${typeof level}` = `h${level}`

  return <Element {...props} className={clsx(className, 'text-subheading text-foreground')} />
}
