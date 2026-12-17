import { useCallback, useRef, useState } from "react"

export type DetailTimeRange = {
  from?: string
  to?: string
}

type SessionMatches = {
  traceIds: string[]
  keyword?: string
}

export type DetailNavigationTarget =
  | {
      kind: "trace"
      id: string
      timeRange?: DetailTimeRange | null
      sessionTimeRange?: DetailTimeRange | null
      focusSpanId?: string | null
      navigationKey: number
    }
  | {
      kind: "session"
      id: string
      timeRange?: DetailTimeRange | null
      matches?: SessionMatches
      focusTraceId?: string | null
      navigationKey: number
    }

type DetailTargetInput = DetailNavigationTarget extends infer Target
  ? Target extends DetailNavigationTarget
    ? Omit<Target, "navigationKey">
    : never
  : never

type DetailNavigationState = {
  current: DetailNavigationTarget | null
  returnTo: DetailNavigationTarget | null
}

function isSameTarget(
  left: DetailNavigationTarget,
  right: DetailTargetInput
): boolean {
  return left.kind === right.kind && left.id === right.id
}

/**
 * Keeps detail navigation deliberately bounded to one return target.
 *
 * A session and trace can link to one another, but we must not model that as
 * an unbounded browser-like stack: Session A -> Trace T -> Session A should
 * pop back to Session A instead of growing A -> T -> A indefinitely.
 */
export function useDetailNavigation(
  initialTarget: DetailTargetInput | null = null
) {
  const nextNavigationKey = useRef(initialTarget ? 2 : 1)
  const createTarget = useCallback(
    (target: DetailTargetInput): DetailNavigationTarget => ({
      ...target,
      navigationKey: nextNavigationKey.current++,
    }),
    []
  )
  const [state, setState] = useState<DetailNavigationState>(() => ({
    current: initialTarget ? { ...initialTarget, navigationKey: 1 } : null,
    returnTo: null,
  }))

  const openFromList = useCallback(
    (target: DetailTargetInput) => {
      const current = createTarget(target)
      setState({ current, returnTo: null })
      return current.navigationKey
    },
    [createTarget]
  )

  const openRelated = useCallback(
    (target: DetailTargetInput) => {
      setState((previous) => {
        if (previous.current && isSameTarget(previous.current, target)) {
          return previous
        }
        if (previous.returnTo && isSameTarget(previous.returnTo, target)) {
          return {
            current: createTarget({
              ...previous.returnTo,
              ...target,
              timeRange: previous.returnTo.timeRange ?? target.timeRange,
            }),
            returnTo: null,
          }
        }
        return {
          current: createTarget(target),
          returnTo: previous.current,
        }
      })
    },
    [createTarget]
  )

  const captureSessionMatches = useCallback(
    (navigationKey: number, matches: SessionMatches) => {
      setState((previous) => {
        const target = previous.current
        if (
          target?.kind !== "session" ||
          target.navigationKey !== navigationKey ||
          target.matches
        )
          return previous
        return { ...previous, current: { ...target, matches } }
      })
    },
    []
  )

  const adjustTraceTimeRange = useCallback(
    (navigationKey: number, timeRange: DetailTimeRange) => {
      setState((previous) => {
        const target = previous.current
        if (target?.kind !== "trace" || target.navigationKey !== navigationKey)
          return previous
        return {
          ...previous,
          current: { ...target, timeRange, sessionTimeRange: null },
        }
      })
    },
    []
  )

  const closeCurrent = useCallback((navigationKey?: number) => {
    setState((previous) => {
      if (
        navigationKey !== undefined &&
        previous.current?.navigationKey !== navigationKey
      ) {
        return previous
      }
      return { current: previous.returnTo, returnTo: null }
    })
  }, [])

  const clear = useCallback(() => {
    setState({ current: null, returnTo: null })
  }, [])

  return {
    current: state.current,
    returnTo: state.returnTo,
    adjustTraceTimeRange,
    captureSessionMatches,
    openFromList,
    openRelated,
    closeCurrent,
    clear,
  }
}
