import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import {
  act,
  createContext,
  createElement,
  useContext,
  type ComponentType,
  type MouseEvent,
  type ReactNode,
} from "react"
import { JSDOM } from "jsdom"
import { nativeUiHarness } from "./nativeUiHarness.ts"

const require = createRequire(import.meta.url)

type Credential = {
  id: number
  public_key: string
  scope: string
  name: string | null
  last_used_at: string | null
  rotated_at: string | null
}

type RegenerateResponse = {
  code: number
  data?: {
    public_key: string
    secret_key: string
    scope: string
  }
  message?: string
}

type ElementProps = {
  children?: ReactNode
  [key: string]: unknown
}

const AlertDialogCloseContext = createContext<((open: boolean) => void) | null>(
  null
)

function extractServerMessage(error: unknown) {
  if (!(error instanceof Error)) return null
  const match = error.message.match(/-- (.+)$/)
  if (match) {
    try {
      const body = JSON.parse(match[1]) as { message?: unknown }
      if (typeof body.message === "string" && body.message) {
        return body.message
      }
    } catch {
      return error.message || null
    }
  }
  return error.message || null
}

const writeKey: Credential = {
  id: 11,
  public_key: "pk_aiv_write_original",
  scope: "WRITE",
  name: "Ingestion",
  last_used_at: null,
  rotated_at: null,
}

const readKey: Credential = {
  id: 12,
  public_key: "pk_aiv_read_original",
  scope: "READ",
  name: "Query",
  last_used_at: null,
  rotated_at: null,
}

async function renderSection({
  canRevealKey = true,
  regenerate,
}: {
  canRevealKey?: boolean
  regenerate: () => Promise<RegenerateResponse>
}) {
  const dom = new JSDOM("<div id='root'></div>", {
    url: "https://vision.example/settings",
  })
  const globals = new Map<string, PropertyDescriptor | undefined>()
  for (const [name, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value,
    })
  }

  const posts: string[] = []
  const invalidations: string[] = []
  const successes: string[] = []
  const errors: string[] = []
  const api = {
    get: async () => ({ code: 0, data: { items: [] } }),
    post: async <T>(url: string): Promise<T> => {
      posts.push(url)
      return (await regenerate()) as T
    },
    put: async () => ({ code: 0 }),
    delete: async () => ({ code: 0 }),
  }
  const AlertDialog = ({
    open,
    onOpenChange,
    children,
  }: ElementProps & { onOpenChange?: (open: boolean) => void }) =>
    open
      ? createElement(
          AlertDialogCloseContext.Provider,
          { value: onOpenChange ?? null },
          createElement("div", { role: "alertdialog" }, children)
        )
      : null
  const Dialog = ({ open, children }: ElementProps) =>
    open ? createElement("div", { role: "dialog" }, children) : null
  const Container = ({ children }: ElementProps) =>
    createElement("div", null, children)
  const DialogActionButton = ({ children, ...props }: ElementProps) => {
    const onOpenChange = useContext(AlertDialogCloseContext)
    const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
      const onClick = props.onClick as
        | ((event: MouseEvent<HTMLButtonElement>) => void)
        | undefined
      onClick?.(event)
      if (!event.defaultPrevented) onOpenChange?.(false)
    }
    return createElement(
      "button",
      {
        type: "button",
        ...props,
        onClick: handleClick,
      },
      children
    )
  }
  const Button = ({ children, ...props }: ElementProps) =>
    createElement("button", { type: "button", ...props }, children)
  const Icon = () => null

  const harness = nativeUiHarness({
    react: require("react"),
    "react/jsx-runtime": require("react/jsx-runtime"),
    "lucide-react": new Proxy({}, { get: () => Icon }),
    "react-i18next": {
      useTranslation: () => ({
        t: (key: string, options?: { scope?: string }) =>
          options?.scope ? `${key}:${options.scope}` : key,
      }),
    },
    "@/contexts/SpaceContext": {
      useSpace: () => ({ currentSpace: { id: "space-a" } }),
    },
    "./credentialUtils": { extractServerMessage },
    "@/lib/api": { api },
    "@/lib/clipboard": { writeClipboardText: async () => {} },
    "@tanstack/react-query": {
      useQuery: () => ({
        data: { code: 0, data: { items: [] } },
        isLoading: false,
        isError: false,
        refetch: () => {},
      }),
      useQueryClient: () => ({
        invalidateQueries: ({ queryKey }: { queryKey: string[] }) => {
          invalidations.push(queryKey.join(":"))
        },
      }),
      useMutation: (options: {
        mutationFn: (variables: unknown) => Promise<unknown>
        onSuccess?: (data: unknown) => void
        onError?: (error: unknown) => void
      }) => ({
        mutate: (variables: unknown) => {
          void Promise.resolve(options.mutationFn(variables)).then(
            options.onSuccess,
            options.onError
          )
        },
        isPending: false,
      }),
    },
    sonner: {
      toast: {
        success: (message: string) => successes.push(message),
        error: (message: string) => errors.push(message),
      },
    },
    "@/components/ui/alert-dialog": {
      AlertDialog,
      AlertDialogAction: DialogActionButton,
      AlertDialogCancel: DialogActionButton,
      AlertDialogDescription: Container,
      AlertDialogFooter: Container,
      AlertDialogHeader: Container,
      AlertDialogTitle: Container,
    },
    "@/components/ui/badge": { Badge: Container },
    "@/components/ui/button": { Button },
    "@/components/ui/card": { Card: Container, CardContent: Container },
    "@/components/ui/dialog": {
      Dialog,
      DialogDescription: Container,
      DialogFooter: Container,
      DialogHeader: Container,
      DialogTitle: Container,
    },
    "@/components/ui/input": { Input: "input" },
    "@/components/ui/separator": { Separator: Container },
    "@/components/ui/skeleton": { Skeleton: Container },
    "@/components/ui/table": {
      Table: "table",
      TableBody: "tbody",
      TableCell: "td",
      TableHead: "th",
      TableHeader: "thead",
      TableRow: "tr",
    },
    "@/components/ui/tooltip": {
      Tooltip: Container,
      TooltipContent: Container,
      TooltipProvider: Container,
      TooltipTrigger: Container,
    },
    "@/components/dialogs/AlertDialogContent": {
      AlertDialogContent: Container,
    },
    "@/components/dialogs/DialogContent": { DialogContent: Container },
  })
  const { default: UnifiedKeysSection } = harness.load<{
    default: ComponentType<Record<string, unknown>>
  }>("pages/settings/UnifiedKeysSection.tsx")

  const { createRoot } = await import("react-dom/client")
  const root = createRoot(dom.window.document.getElementById("root")!)
  await act(async () => {
    root.render(
      createElement(UnifiedKeysSection, {
        writeKey,
        readKey,
        canCreateKey: true,
        canManageKey: true,
        canRevealKey,
        onReveal: () => {},
        onCopy: () => {},
        copyState: null,
      })
    )
  })

  return {
    document: dom.window.document,
    posts,
    invalidations,
    successes,
    errors,
    async click(button: HTMLButtonElement) {
      await act(async () => {
        button.click()
        await Promise.resolve()
      })
    },
    async close() {
      await act(async () => root.unmount())
      dom.window.close()
      for (const [name, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

function buttonsByText(root: ParentNode, text: string) {
  return Array.from(root.querySelectorAll("button")).filter((button) =>
    button.textContent?.includes(text)
  )
}

test("admin confirms regeneration, updates the key, and refreshes settings", async () => {
  const page = await renderSection({
    regenerate: async () => ({
      code: 0,
      data: {
        public_key: "pk_aiv_write_replacement",
        secret_key: "sk_aiv_write_replacement",
        scope: "WRITE",
      },
    }),
  })
  try {
    const [regenerate] = buttonsByText(
      page.document,
      "spaceSettings.keys.regenerate"
    )
    assert.ok(regenerate)
    await page.click(regenerate)

    const dialog = page.document.querySelector('[role="alertdialog"]')
    assert.ok(dialog)
    assert.match(
      dialog.textContent ?? "",
      /spaceSettings\.keys\.regenerateDescription:spaceSettings\.keys\.write/
    )

    const [confirm] = buttonsByText(dialog, "spaceSettings.keys.regenerate")
    assert.ok(confirm)
    await page.click(confirm)

    assert.deepEqual(page.posts, ["/spaces/space-a/credentials/11/regenerate"])
    assert.deepEqual(page.invalidations, [
      "settings:space-a",
      "space-keys:space-a",
    ])
    assert.deepEqual(page.successes, ["spaceSettings.keys.regenerated"])
    assert.equal(page.document.querySelector('[role="alertdialog"]'), null)
  } finally {
    await page.close()
  }
})

test("regeneration failure stays in the confirmation dialog", async () => {
  const page = await renderSection({
    regenerate: async () => {
      throw new Error('-- {"message":"provider rejected rotation"}')
    },
  })
  try {
    const [regenerate] = buttonsByText(
      page.document,
      "spaceSettings.keys.regenerate"
    )
    assert.ok(regenerate)
    await page.click(regenerate)

    const dialog = page.document.querySelector('[role="alertdialog"]')
    assert.ok(dialog)
    const [confirm] = buttonsByText(dialog, "spaceSettings.keys.regenerate")
    assert.ok(confirm)
    await page.click(confirm)

    assert.deepEqual(page.errors, ["provider rejected rotation"])
    assert.ok(page.document.querySelector('[role="alertdialog"]'))
  } finally {
    await page.close()
  }
})

test("non-admins do not see the regeneration action", async () => {
  const page = await renderSection({
    canRevealKey: false,
    regenerate: async () => ({ code: 0 }),
  })
  try {
    assert.equal(
      buttonsByText(page.document, "spaceSettings.keys.regenerate").length,
      0
    )
  } finally {
    await page.close()
  }
})
