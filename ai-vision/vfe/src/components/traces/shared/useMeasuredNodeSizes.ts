import { useCallback, useState } from "react"
import type { NodeChange } from "@xyflow/react"

export type MeasuredNodeSize = { width: number; height: number }

// React Flow's MiniMap reads sizes from the user node objects. Keep the sizes
// that the canvas measured so re-created nodes still render in the MiniMap.
export function mergeMeasuredNodeSizes(
  sizes: Record<string, MeasuredNodeSize>,
  changes: NodeChange[]
): Record<string, MeasuredNodeSize> {
  let next = sizes
  for (const change of changes) {
    if (change.type !== "dimensions" || !change.dimensions) continue
    const { width, height } = change.dimensions
    if (!width || !height) continue
    const previous = next[change.id]
    if (previous?.width === width && previous?.height === height) continue
    if (next === sizes) next = { ...sizes }
    next[change.id] = { width, height }
  }
  return next
}

export function useMeasuredNodeSizes() {
  const [sizes, setSizes] = useState<Record<string, MeasuredNodeSize>>({})
  const onNodesChange = useCallback((changes: NodeChange[]) => {
    setSizes((current) => mergeMeasuredNodeSizes(current, changes))
  }, [])
  return { sizes, onNodesChange }
}
