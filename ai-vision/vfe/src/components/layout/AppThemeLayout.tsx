import { useSyncExternalStore } from "react"
import { Outlet, useMatches, useSearchParams } from "react-router-dom"

import { ThemeProvider } from "@/components/layout/theme-provider"
import { Toaster } from "@/components/ui/sonner"
import { useThemeToggle } from "@/hooks/use-theme-toggle"

const systemColorScheme = "(prefers-color-scheme: dark)"

function subscribeToSystemTheme(onChange: () => void) {
  const media = window.matchMedia(systemColorScheme)
  media.addEventListener("change", onChange)
  return () => media.removeEventListener("change", onChange)
}

function getSystemTheme() {
  return window.matchMedia(systemColorScheme).matches ? "dark" : "light"
}

function useLinkTheme() {
  const matches = useMatches()
  const [searchParams] = useSearchParams()
  if (
    !matches.some(
      ({ handle }) =>
        (handle as { allowLinkTheme?: boolean } | undefined)?.allowLinkTheme
    )
  )
    return

  const theme = searchParams.get("theme")
  if (theme === "light" || theme === "dark" || theme === "system") return theme
}

function ThemedRoutes() {
  useThemeToggle()

  return <Outlet />
}

export function AppThemeLayout() {
  const linkTheme = useLinkTheme()
  const systemTheme = useSyncExternalStore(
    subscribeToSystemTheme,
    getSystemTheme
  )
  // next-themes keeps forced themes fixed across system appearance changes.
  const forcedTheme = linkTheme === "system" ? systemTheme : linkTheme

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
      forcedTheme={forcedTheme}
    >
      <ThemedRoutes />
      <Toaster
        position="bottom-right"
        {...(forcedTheme ? { theme: forcedTheme } : {})}
      />
    </ThemeProvider>
  )
}
