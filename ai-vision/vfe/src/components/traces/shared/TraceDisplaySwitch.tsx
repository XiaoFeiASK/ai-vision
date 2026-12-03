import { Switch } from "radix-ui"

interface TraceDisplaySwitchProps {
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}

export function TraceDisplaySwitch({
  label,
  checked,
  onCheckedChange,
}: TraceDisplaySwitchProps) {
  return (
    <Switch.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      className="group inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-2 rounded-md px-1 text-xs font-medium whitespace-nowrap text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=checked]:text-foreground"
    >
      <span
        aria-hidden="true"
        className="flex h-4 w-7 shrink-0 items-center rounded-full bg-muted-foreground/60 px-0.5 group-data-[state=checked]:bg-primary"
      >
        <Switch.Thumb className="size-3 rounded-full bg-background shadow-sm data-[state=checked]:translate-x-3 motion-safe:transition-transform" />
      </span>
      {label}
    </Switch.Root>
  )
}
