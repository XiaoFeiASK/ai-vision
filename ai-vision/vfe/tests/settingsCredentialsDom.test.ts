import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import {
  act,
  createContext,
  createElement,
  useContext,
  useState,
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
}

type SpaceKey = {
  id: number
  key_prefix: string
  name: string
  enabled: boolean
  creator_name: string | null
  gmt_create: string
  last_used_at: string | null
}

class ApiBusinessError extends Error {
  readonly code: number
  readonly statusCode: number

  constructor(code: number, message: string, statusCode: number) {
    super(message)
    this.code = code
    this.statusCode = statusCode
  }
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

const spaceKey: SpaceKey = {
  id: 21,
  key_prefix: "pk_aiv_query",
  name: "External query",
  enabled: true,
  creator_name: "Admin",
  gmt_create: "2026-12-07T00:00:00Z",
  last_used_at: null,
}

async function renderSection({
  canRevealKey = true,
  regenerate,
  spaceKeys = [],
  deleteSpaceKey = async () => ({ code: 0 }),
  offline = false,
}: {
  canRevealKey?: boolean
  regenerate: () => Promise<RegenerateResponse>
  spaceKeys?: SpaceKey[]
  deleteSpaceKey?: (id: number) => Promise<{ code: number }>
  offline?: boolean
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
  const deletes: string[] = []
  const invalidations: string[] = []
  const successes: string[] = []
  const errors: string[] = []
  const api = {
    get: async () => ({
      code: 0,
      data: {
        items: spaceKeys,
        total: spaceKeys.length,
        page: 1,
        pageSize: 20,
        role: 1,
      },
    }),
    post: async <T>(url: string): Promise<T> => {
      posts.push(url)
      return (await regenerate()) as T
    },
    put: async () => ({ code: 0 }),
    delete: async (url: string) => {
      deletes.push(url)
      const id = Number(url.split("/").pop())
      return deleteSpaceKey(id)
    },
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
    "@/lib/api": { api, ApiBusinessError },
    "@/lib/clipboard": { writeClipboardText: async () => {} },
    "@tanstack/react-query": {
      useQuery: () => ({
        data: {
          code: 0,
          data: {
            items: spaceKeys,
            total: spaceKeys.length,
            page: 1,
            pageSize: 20,
            role: 1,
          },
        },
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
        networkMode?: string
      }) => {
        const [isPending, setIsPending] = useState(false)
        return {
          mutate: (variables: unknown) => {
            setIsPending(true)
            if (offline && options.networkMode !== "always") return
            void Promise.resolve(options.mutationFn(variables))
              .then(options.onSuccess, options.onError)
              .finally(() => setIsPending(false))
          },
          isPending,
        }
      },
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
    deletes,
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

test("admin confirms Space Key deletion, updates the list, and closes the dialog", async () => {
  const page = await renderSection({ spaceKeys: [spaceKey] })
  try {
    const deleteButton = page.document.querySelector("button.text-destructive")
    assert.ok(deleteButton)
    await page.click(deleteButton as HTMLButtonElement)

    const dialog = page.document.querySelector('[role="alertdialog"]')
    assert.ok(dialog)
    assert.match(
      dialog.textContent ?? "",
      /spaceSettings\.keys\.deleteDescription/
    )

    const [confirm] = buttonsByText(dialog, "spaceSettings.keys.confirmDelete")
    assert.ok(confirm)
    await page.click(confirm)

    assert.deepEqual(page.deletes, ["/spaces/space-a/space-keys/21"])
    assert.deepEqual(page.invalidations, ["space-keys:space-a"])
    assert.deepEqual(page.successes, ["spaceSettings.keys.deleted"])
    assert.equal(page.document.querySelector('[role="alertdialog"]'), null)
  } finally {
    await page.close()
  }
})

test("Space Key deletion failure stays in the confirmation dialog", async () => {
  const page = await renderSection({
    spaceKeys: [spaceKey],
    deleteSpaceKey: async () => {
      throw new ApiBusinessError(3032, "Space Key not found", 400)
    },
  })
  try {
    const deleteButton = page.document.querySelector("button.text-destructive")
    assert.ok(deleteButton)
    await page.click(deleteButton as HTMLButtonElement)

    const dialog = page.document.querySelector('[role="alertdialog"]')
    assert.ok(dialog)
    const [confirm] = buttonsByText(dialog, "spaceSettings.keys.confirmDelete")
    assert.ok(confirm)
    await page.click(confirm)

    assert.deepEqual(page.deletes, ["/spaces/space-a/space-keys/21"])
    assert.deepEqual(page.errors, ["spaceSettings.keys.deleteFailed"])
    assert.deepEqual(page.invalidations, [])
    assert.ok(page.document.querySelector('[role="alertdialog"]'))
  } finally {
    await page.close()
  }
})

test("offline Space Key deletion reports a retryable error and keeps controls usable", async () => {
  const page = await renderSection({
    spaceKeys: [spaceKey],
    offline: true,
    deleteSpaceKey: async () => {
      throw new TypeError("Failed to fetch")
    },
  })
  try {
    const deleteButton = page.document.querySelector("button.text-destructive")
    assert.ok(deleteButton)
    await page.click(deleteButton as HTMLButtonElement)

    const dialog = page.document.querySelector('[role="alertdialog"]')
    assert.ok(dialog)
    const [confirm] = buttonsByText(dialog, "spaceSettings.keys.confirmDelete")
    assert.ok(confirm)
    await page.click(confirm)

    assert.deepEqual(page.errors, ["spaceSettings.keys.deleteFailed"])
    assert.equal(confirm.disabled, false)

    const [cancel] = buttonsByText(dialog, "common.cancel")
    assert.ok(cancel)
    assert.equal(cancel.disabled, false)
    await page.click(cancel)
    assert.equal(page.document.querySelector('[role="alertdialog"]'), null)
  } finally {
    await page.close()
  }
})

for (const { name, regenerate, errorKey } of [
  {
    name: "missing space",
    regenerate: async () => {
      throw new ApiBusinessError(3001, "Space not found", 400)
    },
    errorKey: "regenerateSpaceNotFound",
  },
  {
    name: "revoked Space access",
    regenerate: async () => {
      throw new ApiBusinessError(
        3002,
        "You don't have access to this space",
        400
      )
    },
    errorKey: "regenerateSpaceAccessLost",
  },
  {
    name: "provider failure",
    regenerate: async () => {
      throw new ApiBusinessError(
        3022,
        "无法重新生成凭证，请检查观测服务配置后重试",
        400
      )
    },
    errorKey: "regenerateProviderFailed",
  },
  {
    name: "missing key",
    regenerate: async () => {
      throw new ApiBusinessError(3021, "Credential not found", 400)
    },
    errorKey: "credentialNotFound",
  },
  {
    name: "denied request",
    regenerate: async () => {
      throw new ApiBusinessError(3020, "仅管理员可重新生成凭证", 403)
    },
    errorKey: "adminOperateOnly",
  },
  {
    name: "unexpected failure",
    regenerate: async () => {
      throw new Error('-- {"message":"provider rejected rotation"}')
    },
    errorKey: "regenerateFailed",
  },
]) {
  test(`regeneration localizes the ${name} and keeps the confirmation dialog open`, async () => {
    const page = await renderSection({ regenerate })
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

      assert.deepEqual(page.errors, [`spaceSettings.keys.${errorKey}`])
      assert.ok(page.document.querySelector('[role="alertdialog"]'))
      assert.deepEqual(page.invalidations, [])
    } finally {
      await page.close()
    }
  })
}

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
