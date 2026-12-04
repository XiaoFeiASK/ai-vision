import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { JSDOM } from "jsdom"
import { act, createElement, type ComponentType } from "react"
import { createRoot } from "react-dom/client"
import { createInstance } from "i18next"
import ts from "typescript"

const require = createRequire(import.meta.url)
// Use the same package entrypoints as the transpiled source so context
// providers are shared (react-i18next exposes separate ESM/CJS modules).
const { I18nextProvider } =
  require("react-i18next") as typeof import("react-i18next")
const { MemoryRouter } =
  require("react-router-dom") as typeof import("react-router-dom")
const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url))
const sha = "a".repeat(40)
const frontend = {
  schema_version: 1,
  component: "aivision-fe",
  product_version: "0.0.1",
  component_version: "0.0.1",
  source_sha: sha,
  build_id: "frontend-build-17",
  built_at: "2026-10-16T08:00:00Z",
  target_channel: "stable",
  dirty: false,
}
const backend = {
  ...frontend,
  component: "aivision-be",
  build_id: "backend-build-17",
}

function installedRelease(overrides: Record<string, unknown> = {}) {
  return {
    product_version: "0.0.1",
    channel: "stable",
    source_sha: "c".repeat(40),
    build_id: "release-build-18",
    components: { "aivision-fe": frontend, "aivision-be": backend },
    ...overrides,
  }
}

function response(
  info: unknown = backend,
  observedAt = "2026-10-16T09:00:00Z",
  expected: unknown = installedRelease()
) {
  return new Response(
    JSON.stringify({
      code: 0,
      message: "success",
      data: {
        backend: info,
        scope: "responding_instance",
        observed_at: observedAt,
        expected,
        private_url: "https://private.example/secret",
      },
    }),
    { headers: { "content-type": "application/json" } }
  )
}

const stableRelease = {
  version: "0.0.1",
  tag_name: "v0.0.1",
  name: "AI Vision 0.0.1",
  body: "## Improvements\n\n- Faster trace search",
  url: "https://github.com/antgroup/ai-vision/releases/tag/v0.0.1",
  published_at: "2026-10-16T09:00:00Z",
}

function releaseResponse(
  latest: Record<string, unknown> | null = stableRelease,
  status = "available"
) {
  return new Response(
    JSON.stringify({
      code: 0,
      message: "success",
      data: { status, latest, checked_at: "2026-10-16T10:00:00Z" },
    }),
    { headers: { "content-type": "application/json" } }
  )
}

function newerRelease(body = "## Improvements\n\n- Faster trace search") {
  return releaseResponse({
    version: "0.1.0",
    tag_name: "v0.1.0",
    name: "AI Vision 0.1.0",
    body,
    url: "https://github.com/antgroup/ai-vision/releases/tag/v0.1.0",
    published_at: "2026-10-31T09:00:00Z",
  })
}

// Load the real page, its helpers and design-system components. Only browser
// boundaries (fetch/clipboard) and the compile-time build constant are supplied.
function load(
  file: string,
  build: unknown,
  cache = new Map<string, unknown>(),
  currentUser: () => string = () => "version-page-test",
  retryUser?: () => Promise<void>
) {
  const path = resolve(sourceRoot, file)
  if (cache.has(path)) return cache.get(path) as Record<string, unknown>
  const exports: Record<string, unknown> = {}
  cache.set(path, exports)
  const code = ts.transpileModule(readFileSync(path, "utf8"), {
    fileName: path,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText
  new Function("require", "exports", "__AIVISION_BUILD_INFO__", code)(
    (name: string) => {
      if (name === "@/contexts/UserContext") {
        return {
          useUser: () => ({
            user: currentUser() ? { user_uuid: currentUser() } : null,
            loading: false,
            refreshUser: retryUser,
          }),
        }
      }
      if (name.startsWith("@/") || name.startsWith(".")) {
        const candidate = name.startsWith("@/")
          ? resolve(sourceRoot, name.slice(2))
          : resolve(dirname(path), name)
        const actual = [candidate, candidate + ".ts", candidate + ".tsx"].find(
          (p) => existsSync(p)
        )
        if (!actual) throw Error(`Missing source module: ${name}`)
        return load(actual, build, cache, currentUser, retryUser)
      }
      return require(name)
    },
    exports,
    build
  )
  return exports
}

async function fixture(
  options: {
    build?: unknown
    fetch?: typeof fetch
    releaseFetch?: typeof fetch
    retryUser?: () => Promise<void>
    locale?: string
    seedStorage?: (storage: Storage) => void
    storageQuota?: number
    catalogLock?: (update: () => void) => Promise<void>
    autoOff?: boolean
    width?: number
    search?: string
    copy?: (text: string) => Promise<void>
  } = {}
) {
  const dom = new JSDOM("<div id='root'></div>", {
    url: "https://aivision.example/about",
    storageQuota: options.storageQuota,
  })
  if (options.catalogLock)
    Object.defineProperty(dom.window.navigator, "locks", {
      value: {
        request: (_name: string, update: () => void) =>
          options.catalogLock!(update),
      },
    })
  Object.defineProperty(dom.window, "innerWidth", {
    value: options.width ?? 1024,
  })
  dom.window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width") && dom.window.innerWidth < 768,
    addEventListener() {},
    removeEventListener() {},
  })) as typeof dom.window.matchMedia
  if (options.autoOff)
    dom.window.localStorage.setItem(
      "ai-vision:release-updates:v1:version-page-test:auto",
      "off"
    )
  options.seedStorage?.(dom.window.localStorage)
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [name, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/v1/releases?view=history"
        ? (options.releaseFetch ?? (async () => releaseResponse()))(input, init)
        : (options.fetch ?? (async () => response()))(input, init),
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    })
  }
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: options.copy ?? (async () => {}) },
  })
  const i18n = createInstance()
  const locale = options.locale ?? "en-US"
  await i18n.init({
    lng: locale,
    fallbackLng: locale,
    resources: {
      [locale]: {
        translation: JSON.parse(
          readFileSync(
            resolve(sourceRoot, `i18n/locales/${locale}.json`),
            "utf8"
          )
        ),
      },
    },
    interpolation: { escapeValue: false },
  })
  let user = "version-page-test"
  const page = load(
    "pages/about/AboutPage.tsx",
    options.build ?? frontend,
    new Map(),
    () => user,
    options.retryUser
  ).default as ComponentType
  const element = dom.window.document.getElementById("root")!
  const root = createRoot(element)
  async function renderPage() {
    await act(async () =>
      root.render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            MemoryRouter,
            { initialEntries: ["/about" + (options.search ?? "")] },
            createElement(page)
          )
        )
      )
    )
  }
  await renderPage()
  return {
    element,
    hide: async () => {
      await act(async () => root.render(null))
    },
    show: renderPage,
    async setUser(id: string) {
      user = id
      await renderPage()
    },
    text: () => element.textContent ?? "",
    region: (label: string) => element.querySelector(`[aria-label="${label}"]`),
    async click(label: string) {
      const button = [...element.querySelectorAll("button")].find(
        (candidate) => candidate.textContent?.trim() === label
      )
      assert.ok(button, `Missing action: ${label}`)
      await act(async () => button.click())
    },
    async cleanup() {
      await act(async () => root.unmount())
      dom.window.close()
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

test("build identities stay in collapsed diagnostics and preserve report copy", async () => {
  const requests: { url: string; options?: RequestInit }[] = []
  const f = await fixture({
    fetch: async (input, options) => {
      requests.push({ url: String(input), options })
      return response()
    },
  })
  try {
    assert.match(
      f.region("Browser frontend")?.textContent ?? "",
      /frontend-build-17/
    )
    assert.match(
      f.region("Responding backend")?.textContent ?? "",
      /backend-build-17/
    )
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Sampled builds match the installed release/
    )
    const details = f.element.querySelector("details")
    assert.ok(details)
    assert.equal(details.open, false)
    assert.match(
      details.querySelector("summary")?.textContent ?? "",
      /Diagnostic information/
    )
    assert.doesNotMatch(f.text(), /AgentLens|Release manifest not connected/)
    assert.deepEqual(
      requests.map((request) => request.url),
      ["/api/v1/version"]
    )
    assert.equal(requests[0].options?.credentials, "same-origin")
    assert.equal(requests[0].options?.cache, "no-store")
  } finally {
    await f.cleanup()
  }
})

for (const version of ["latest", "00.0.1", "0.1.0-rc..1", "0.0.1\n"]) {
  test(`invalid versions become unknown in both cards and copied report: ${JSON.stringify(version)}`, async () => {
    let copied = ""
    const invalid = { product_version: version, component_version: version }
    const f = await fixture({
      build: { ...frontend, ...invalid },
      fetch: async () => response({ ...backend, ...invalid }),
      copy: async (text) => {
        copied = text
      },
    })
    try {
      assert.match(
        f.region("Version comparison")?.textContent ?? "",
        /Insufficient information/
      )
      for (const region of ["Browser frontend", "Responding backend"]) {
        assert.match(f.region(region)?.textContent ?? "", /Unknown/)
      }
      await f.click("Copy version report")
      const report = JSON.parse(copied)
      for (const component of [report.frontend, report.backend]) {
        assert.equal(component.product_version, null)
        assert.equal(component.component_version, null)
      }
    } finally {
      await f.cleanup()
    }
  })
}

for (const builtAt of [
  "2026-02-30T00:00:00Z",
  "1900-02-29T00:00:00Z",
  "0000-01-01T00:00:00Z",
  "2026-10-16T24:00:00Z",
]) {
  test(`invalid calendar timestamps become unknown in both cards and report: ${builtAt}`, async () => {
    let copied = ""
    const f = await fixture({
      build: { ...frontend, built_at: builtAt },
      fetch: async () => response({ ...backend, built_at: builtAt }),
      copy: async (text) => {
        copied = text
      },
    })
    try {
      assert.ok(!f.text().includes(builtAt))
      await f.click("Copy version report")
      const report = JSON.parse(copied)
      assert.equal(report.frontend.built_at, null)
      assert.equal(report.backend.built_at, null)
    } finally {
      await f.cleanup()
    }
  })
}

test("an invalid observation calendar time cannot claim a backend observation", async () => {
  const f = await fixture({
    fetch: async () => response(backend, "2026-02-30T00:00:00Z"),
  })
  try {
    assert.match(
      f.region("Responding backend")?.textContent ?? "",
      /Unavailable/
    )
  } finally {
    await f.cleanup()
  }
})

test("valid leap date and prerelease identity survive rendering and copying", async () => {
  let copied = ""
  const fields = {
    product_version: "0.1.0-dev.20261016.1",
    component_version: "0.1.0-dev.20261016.1",
    built_at: "2024-02-29T23:59:59.123456+08:00",
  }
  const f = await fixture({
    build: { ...frontend, ...fields },
    fetch: async () =>
      response(
        { ...backend, ...fields },
        undefined,
        installedRelease({
          components: {
            "aivision-fe": { ...frontend, ...fields },
            "aivision-be": { ...backend, ...fields },
          },
        })
      ),
    copy: async (text) => {
      copied = text
    },
  })
  try {
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Sampled builds match the installed release/
    )
    assert.ok(f.text().includes(fields.built_at))
    await f.click("Copy version report")
    const report = JSON.parse(copied)
    for (const component of [report.frontend, report.backend]) {
      assert.equal(component.product_version, fields.product_version)
      assert.equal(component.component_version, fields.component_version)
      assert.equal(component.built_at, fields.built_at)
    }
  } finally {
    await f.cleanup()
  }
})

test("a cached frontend retains its own version when the backend is newer", async () => {
  const f = await fixture({
    fetch: async () =>
      response({
        ...backend,
        product_version: "0.1.0",
        component_version: "0.1.0",
      }),
  })
  try {
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Different versions/
    )
    assert.match(f.region("Browser frontend")?.textContent ?? "", /0\.0\.1/)
    assert.doesNotMatch(
      f.region("Browser frontend")?.textContent ?? "",
      /0\.1\.0/
    )
    assert.match(f.region("Responding backend")?.textContent ?? "", /0\.1\.0/)
  } finally {
    await f.cleanup()
  }
})

test("different source commits are mixed even when product versions match", async () => {
  const f = await fixture({
    fetch: async () => response({ ...backend, source_sha: "b".repeat(64) }),
  })
  try {
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Different versions/
    )
    assert.match(
      f.region("Responding backend")?.textContent ?? "",
      new RegExp("b".repeat(64))
    )
  } finally {
    await f.cleanup()
  }
})

test("unknown frontend metadata cannot borrow the backend identity", async () => {
  const f = await fixture({ build: {} })
  try {
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Insufficient information/
    )
    assert.match(f.region("Browser frontend")?.textContent ?? "", /Unknown/)
    assert.doesNotMatch(
      f.region("Browser frontend")?.textContent ?? "",
      /backend-build|0\.0\.1/
    )
    assert.match(
      f.region("Responding backend")?.textContent ?? "",
      /backend-build-17/
    )
  } finally {
    await f.cleanup()
  }
})

test("dirty metadata is visible and does not imply identical release artifacts", async () => {
  const f = await fixture({ build: { ...frontend, dirty: true } })
  try {
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Local or modified build/
    )
    assert.match(
      f.region("Browser frontend")?.textContent ?? "",
      /Uncommitted changes/
    )
  } finally {
    await f.cleanup()
  }
})

test("loading preserves frontend identity and resolves the backend independently", async () => {
  let resolveResponse!: (value: Response) => void
  const pending = new Promise<Response>((resolve) => {
    resolveResponse = resolve
  })
  const f = await fixture({ fetch: () => pending })
  try {
    assert.match(f.region("Responding backend")?.textContent ?? "", /Loading/)
    assert.match(
      f.region("Browser frontend")?.textContent ?? "",
      /frontend-build-17/
    )
    await act(async () => resolveResponse(response()))
    assert.match(
      f.region("Responding backend")?.textContent ?? "",
      /backend-build-17/
    )
  } finally {
    await f.cleanup()
  }
})

test("failed fetch keeps the frontend visible and refresh recovers", async () => {
  let attempt = 0
  const f = await fixture({
    fetch: async () =>
      ++attempt === 1
        ? new Response("private server detail", { status: 503 })
        : response(),
  })
  try {
    assert.match(
      f.region("Responding backend")?.textContent ?? "",
      /Unavailable/
    )
    assert.match(
      f.region("Browser frontend")?.textContent ?? "",
      /frontend-build-17/
    )
    assert.doesNotMatch(f.text(), /private server detail/)
    await f.click("Refresh backend")
    assert.match(
      f.region("Responding backend")?.textContent ?? "",
      /backend-build-17/
    )
  } finally {
    await f.cleanup()
  }
})

test("invalid API metadata is not accepted as an observed backend build", async () => {
  const f = await fixture({
    fetch: async () => response({ ...backend, component: "another-service" }),
  })
  try {
    assert.match(
      f.region("Responding backend")?.textContent ?? "",
      /Unavailable/
    )
    assert.doesNotMatch(f.text(), /another-service/)
  } finally {
    await f.cleanup()
  }
})

test("copy exports only the sanitized version report and confirms success", async () => {
  let copied = ""
  const f = await fixture({
    build: { ...frontend, secret: "frontend-secret" },
    fetch: async () =>
      response({
        ...backend,
        token: "backend-secret",
        env: { PASSWORD: "private" },
      }),
    copy: async (text) => {
      copied = text
    },
  })
  try {
    await f.click("Copy version report")
    const report = JSON.parse(copied)
    assert.equal(report.frontend.build_id, "frontend-build-17")
    assert.equal(report.backend.build_id, "backend-build-17")
    assert.deepEqual(report.expected, installedRelease())
    assert.equal(report.scope, "responding_instance")
    assert.deepEqual(
      Object.keys(report.frontend).sort(),
      [
        "schema_version",
        "component",
        "product_version",
        "component_version",
        "source_sha",
        "build_id",
        "built_at",
        "target_channel",
        "dirty",
      ].sort()
    )
    assert.doesNotMatch(
      copied,
      /frontend-secret|backend-secret|PASSWORD|private\.example/
    )
    assert.match(
      f.element.querySelector('[role="status"]')?.textContent ?? "",
      /Version report copied/
    )
  } finally {
    await f.cleanup()
  }
})

test("clipboard rejection is surfaced without a false success message", async () => {
  const f = await fixture({
    copy: async () => {
      throw Error("denied")
    },
  })
  try {
    await f.click("Copy version report")
    assert.match(
      f.element.querySelector('[role="status"]')?.textContent ?? "",
      /Could not copy/
    )
    assert.doesNotMatch(f.text(), /Version report copied/)
  } finally {
    await f.cleanup()
  }
})

test("the page renders Chinese status and actions", async () => {
  const f = await fixture({ locale: "zh-CN" })
  try {
    assert.match(f.element.querySelector("h1")?.textContent ?? "", /版本与更新/)
    assert.match(f.text(), /当前安装版本/)
    await f.click("检查更新")
    await f.click("复制版本报告")
    assert.match(
      f.element.querySelector('[role="status"]')?.textContent ?? "",
      /版本报告已复制/
    )
  } finally {
    await f.cleanup()
  }
})

test("opening the page waits for deployment policy before checking the release history", async () => {
  const requests: string[] = []
  let finish: (data: Response) => void = () => {
    throw Error("Missing version request")
  }
  const f = await fixture({
    fetch: () =>
      new Promise<Response>((resolve) => {
        finish = resolve
      }),
    releaseFetch: async (input) => {
      requests.push(String(input))
      return newerRelease()
    },
  })
  try {
    assert.match(f.region("Current version")?.textContent ?? "", /Unknown/)
    assert.deepEqual(requests, [])
    await act(async () => finish(response()))
    assert.deepEqual(requests, ["/api/v1/releases?view=history"])
    assert.match(
      f.region("Release notes")?.textContent ?? "",
      /Faster trace search/
    )
  } finally {
    await f.cleanup()
  }
})

test("a clean stable build matching the latest release is up to date", async () => {
  const f = await fixture()
  try {
    assert.match(f.region("Update status")?.textContent ?? "", /Up to date/)
    assert.match(
      f.region("Release notes")?.textContent ?? "",
      /Faster trace search/
    )
    assert.ok(f.element.querySelector("li"))
    const fullNotes = [...f.element.querySelectorAll("a")].find(
      (a) => a.textContent === "View full release notes"
    )
    assert.equal(
      fullNotes?.getAttribute("href"),
      "https://github.com/antgroup/ai-vision/releases/tag/v0.0.1"
    )
  } finally {
    await f.cleanup()
  }
})

test("the historical release URL falls back to public release history", async () => {
  const url = "https://github.com/ob-labs/ai-vision-ob/releases/tag/v0.0.1"
  const f = await fixture({
    releaseFetch: async () => releaseResponse({ ...stableRelease, url }),
  })
  try {
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Unable to check for updates/
    )
    assert.equal(f.region("Release notes"), null)
    assert.equal(f.element.querySelector(`a[href="${url}"]`), null)
    assert.ok(
      f.element.querySelector(
        'a[href="https://github.com/antgroup/ai-vision/releases"]'
      )
    )
  } finally {
    await f.cleanup()
  }
})

test("version ordering compares numeric Pride version parts", async () => {
  const f = await fixture({
    fetch: async () =>
      response(
        backend,
        undefined,
        installedRelease({ product_version: "0.10.0" })
      ),
    releaseFetch: async () =>
      releaseResponse({
        version: "0.2.0",
        tag_name: "v0.2.0",
        name: "AI Vision 0.2.0",
        body: "Changes",
        url: "https://github.com/antgroup/ai-vision/releases/tag/v0.2.0",
        published_at: "2026-11-30T09:00:00Z",
      }),
  })
  try {
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /ahead of the latest release/
    )
    assert.doesNotMatch(
      f.region("Update status")?.textContent ?? "",
      /Update available|Up to date/
    )
  } finally {
    await f.cleanup()
  }
})

for (const fields of [
  { channel: "dev" },
  { channel: "daily" },
  { channel: "rc" },
]) {
  test(`preview installed releases do not claim a matching stable release: ${JSON.stringify(fields)}`, async () => {
    const f = await fixture({
      fetch: async () => response(backend, undefined, installedRelease(fields)),
    })
    try {
      assert.match(
        f.region("Update status")?.textContent ?? "",
        /Development or preview build/
      )
      assert.doesNotMatch(
        f.region("Update status")?.textContent ?? "",
        /Up to date/
      )
    } finally {
      await f.cleanup()
    }
  })
}

test("an unknown frontend identity does not erase the installed release", async () => {
  const f = await fixture({ build: {} })
  try {
    assert.match(f.region("Current version")?.textContent ?? "", /0\.0\.1/)
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Insufficient information/
    )
    assert.match(f.region("Browser frontend")?.textContent ?? "", /Unknown/)
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /matches the latest published release/
    )
    assert.match(f.text(), /Some component build details are missing/)
    assert.doesNotMatch(
      f.region("Update status")?.textContent ?? "",
      /Up to date/
    )
  } finally {
    await f.cleanup()
  }
})

test("a failed release check can recover through Check for updates", async () => {
  let attempt = 0
  const f = await fixture({
    releaseFetch: async () =>
      ++attempt === 1
        ? new Response("private provider detail", { status: 503 })
        : newerRelease(),
  })
  try {
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Unable to check for updates/
    )
    assert.doesNotMatch(f.text(), /private provider detail/)
    await f.click("Check for updates")
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Update available/
    )
    assert.match(f.region("Release notes")?.textContent ?? "", /0\.1\.0/)
  } finally {
    await f.cleanup()
  }
})

for (const [status, message] of [
  ["no_release", /No release information is available for this channel yet/],
  ["disabled", /Update checks are disabled/],
  ["unavailable", /Unable to check for updates/],
] as const) {
  test(`${status} does not claim that the current version is latest`, async () => {
    const f = await fixture({
      releaseFetch: async () => releaseResponse(null, status),
    })
    try {
      assert.match(f.region("Update status")?.textContent ?? "", message)
      assert.doesNotMatch(
        f.region("Update status")?.textContent ?? "",
        /Up to date/
      )
      assert.ok(
        f.element.querySelector(
          'a[href="https://github.com/antgroup/ai-vision/releases"]'
        )
      )
    } finally {
      await f.cleanup()
    }
  })
}

test("bilingual release notes and contributor links render without raw HTML, images, or unsafe links", async () => {
  const f = await fixture({
    releaseFetch: async () =>
      newerRelease(
        '## English\n\n### Component updates\n\n- **AgentLens** diagnostics\n\n## 中文\n\n### 组件更新\n\n- **AgentLens** 诊断功能\n\n## Contributors / 贡献者\n\n- [Example contributor](https://github.com/example-contributor)\n\n[Docs](https://example.com/docs)\n\n[Unsafe](javascript:alert%281%29)\n\n![tracking](https://example.com/pixel.png)\n\n<script>window.releaseInjection = true</script>\n\n<img src="https://example.com/hidden.png">'
      ),
  })
  try {
    const notes = f.region("Release notes")!
    assert.match(notes.textContent ?? "", /English/)
    assert.match(notes.textContent ?? "", /Component updates/)
    assert.match(notes.textContent ?? "", /AgentLens diagnostics/)
    assert.match(notes.textContent ?? "", /中文/)
    assert.match(notes.textContent ?? "", /组件更新/)
    assert.match(notes.textContent ?? "", /AgentLens 诊断功能/)
    assert.match(notes.textContent ?? "", /Contributors \/ 贡献者/)
    const contributors = notes.querySelectorAll(
      'a[href="https://github.com/example-contributor"]'
    )
    assert.equal(contributors.length, 1)
    assert.equal(contributors[0]?.textContent, "Example contributor")
    assert.equal(contributors[0]?.getAttribute("target"), "_blank")
    assert.match(contributors[0]?.getAttribute("rel") ?? "", /noreferrer/)
    assert.equal(notes.querySelectorAll("img, script").length, 0)
    const docs = [...notes.querySelectorAll("a")].find(
      (a) => a.textContent === "Docs"
    )
    assert.equal(docs?.getAttribute("href"), "https://example.com/docs")
    assert.equal(docs?.getAttribute("target"), "_blank")
    assert.match(docs?.getAttribute("rel") ?? "", /noreferrer/)
    assert.ok(
      ![...notes.querySelectorAll("a")].some((a) =>
        /^javascript:/i.test(a.getAttribute("href") ?? "")
      )
    )
  } finally {
    await f.cleanup()
  }
})

for (const fields of [
  { version: "0.1.0-rc.1", tag_name: "v0.1.0-rc.1" },
  {
    url: "https://github.com.evil.example/antgroup/ai-vision/releases/tag/v0.1.0",
  },
  { url: "https://github.com/antgroup/ai-vision/releases/tag/v0.2.0" },
  { url: "javascript:alert(1)" },
  { published_at: "2026-02-30T10:00:00Z" },
]) {
  test(`invalid release metadata cannot supply update links or notes: ${JSON.stringify(fields)}`, async () => {
    const f = await fixture({
      releaseFetch: async () =>
        releaseResponse({
          version: "0.1.0",
          tag_name: "v0.1.0",
          name: "AI Vision 0.1.0",
          body: "unverified release notes",
          url: "https://github.com/antgroup/ai-vision/releases/tag/v0.1.0",
          published_at: "2026-10-31T09:00:00Z",
          ...fields,
        }),
    })
    try {
      assert.match(
        f.region("Update status")?.textContent ?? "",
        /Unable to check for updates/
      )
      assert.equal(f.region("Release notes"), null)
      assert.doesNotMatch(f.text(), /unverified release notes/)
    } finally {
      await f.cleanup()
    }
  })
}

test("the installed release is independent of unchanged component builds", async () => {
  let copied = ""
  const historicalBackend = {
    ...backend,
    product_version: "0.0.1-dev.20261015.2",
    source_sha: "b".repeat(40),
    target_channel: "dev",
  }
  const expected = installedRelease({
    product_version: "0.1.0",
    components: { "aivision-fe": frontend, "aivision-be": historicalBackend },
    secret: "release-secret",
  })
  const f = await fixture({
    fetch: async () => response(historicalBackend, undefined, expected),
    releaseFetch: async () => newerRelease(),
    copy: async (text) => {
      copied = text
    },
  })
  try {
    assert.match(f.region("Current version")?.textContent ?? "", /0\.1\.0/)
    assert.match(f.region("Update status")?.textContent ?? "", /Up to date/)
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Sampled builds match the installed release/
    )
    assert.doesNotMatch(f.text(), /Reload the page/)
    await f.click("Copy version report")
    const report = JSON.parse(copied)
    assert.equal(report.expected.product_version, "0.1.0")
    assert.equal(report.expected.source_sha, "c".repeat(40))
    assert.equal(report.frontend.product_version, "0.0.1")
    assert.equal(
      report.backend.product_version,
      historicalBackend.product_version
    )
    assert.equal(report.backend.source_sha, historicalBackend.source_sha)
    assert.doesNotMatch(copied, /release-secret|private\.example/)
  } finally {
    await f.cleanup()
  }
})

for (const expected of [null, undefined]) {
  test(`a missing installed release stays unknown despite matching builds: ${expected}`, async () => {
    const f = await fixture({
      fetch: async () => {
        const result = await response()
        const payload = await result.json()
        if (expected === undefined) delete payload.data.expected
        else payload.data.expected = expected
        return new Response(JSON.stringify(payload))
      },
    })
    try {
      assert.match(f.region("Current version")?.textContent ?? "", /Unknown/)
      assert.match(f.text(), /The installed release could not be verified/)
      assert.match(
        f.region("Version comparison")?.textContent ?? "",
        /Insufficient information/
      )
      assert.match(f.region("Browser frontend")?.textContent ?? "", /0\.0\.1/)
      assert.match(f.region("Responding backend")?.textContent ?? "", /0\.0\.1/)
      assert.doesNotMatch(
        f.region("Update status")?.textContent ?? "",
        /Up to date/
      )
    } finally {
      await f.cleanup()
    }
  })
}

for (const fields of [
  { build_id: "stale-browser-build" },
  { target_channel: "dev" },
  { component_version: "0.0.2" },
  { built_at: "2026-10-15T08:00:00Z" },
]) {
  test(`an observed component differing from its release identity is mixed: ${JSON.stringify(fields)}`, async () => {
    const f = await fixture({ build: { ...frontend, ...fields } })
    try {
      assert.match(
        f.region("Version comparison")?.textContent ?? "",
        /Different versions/
      )
      assert.match(f.text(), /does not match the installed release/)
      assert.doesNotMatch(
        f.region("Update status")?.textContent ?? "",
        /Up to date/
      )
    } finally {
      await f.cleanup()
    }
  })
}

test("unversioned independent components can match their recorded build identities", async () => {
  const fe = { ...frontend, component_version: null }
  const be = { ...backend, component_version: null }
  const f = await fixture({
    build: fe,
    fetch: async () =>
      response(
        be,
        undefined,
        installedRelease({
          components: { "aivision-fe": fe, "aivision-be": be },
        })
      ),
  })
  try {
    assert.match(
      f.region("Version comparison")?.textContent ?? "",
      /Sampled builds match the installed release/
    )
    assert.match(f.region("Update status")?.textContent ?? "", /Up to date/)
  } finally {
    await f.cleanup()
  }
})

function listedRelease(version: string, channel: "daily" | "rc" | "stable") {
  return {
    ...stableRelease,
    version,
    channel,
    tag_name: "v" + version,
    name: version,
    body: "Notes for " + version,
    url: "https://github.com/antgroup/ai-vision/releases/tag/v" + version,
  }
}
const firstDaily = listedRelease("0.0.2-daily.20261130", "daily")
const nextDaily = listedRelease("0.0.2-daily.20261201", "daily")
function catalogResponse(...releases: ReturnType<typeof listedRelease>[]) {
  return new Response(
    JSON.stringify({
      code: 0,
      data: {
        status: "available",
        checked_at: stableRelease.published_at,
        latest: stableRelease,
        releases,
        truncated: false,
      },
    })
  )
}

test("a known Daily with partial history identifies what the update check could not determine", async () => {
  const f = await fixture({
    locale: "zh-CN",
    fetch: async () =>
      response(
        backend,
        undefined,
        installedRelease({
          product_version: firstDaily.version,
          channel: "daily",
        })
      ),
    releaseFetch: async () => {
      const catalog = await catalogResponse(firstDaily).json()
      catalog.data.truncated = true
      return new Response(JSON.stringify(catalog))
    },
  })
  try {
    assert.match(
      f.region("更新状态")?.textContent ?? "",
      /已安装 0\.0\.2-daily\.20261130。当前发布记录不足，暂时无法判断是否有更新/
    )
    assert.doesNotMatch(f.text(), /暂时无法确定当前版本/)
  } finally {
    await f.cleanup()
  }
})

test("a component mismatch accompanies the available update in the agent and manual instructions", async () => {
  let copied = ""
  const f = await fixture({
    build: { ...frontend, build_id: "stale-browser-build" },
    releaseFetch: async () => newerRelease(),
    copy: async (text) => {
      copied = text
    },
  })
  try {
    const warning = f
      .region("Current version")!
      .querySelector('[role="note"]')!.textContent!
    assert.match(warning, /does not match the installed release/)
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Update available/
    )
    await f.click("Open upgrade guide")
    await f.click("Copy prompt")
    assert.ok(copied.includes(warning))
    const mode = f.element.querySelector<HTMLSelectElement>("select")!
    await act(async () => {
      mode.value = "docker"
      mode.dispatchEvent(new window.Event("change", { bubbles: true }))
    })
    await f.click("Manual steps")
    await f.click("Copy steps")
    assert.ok(copied.includes(warning))
  } finally {
    await f.cleanup()
  }
})

test("Daily history defaults to the installed channel and both notes actions open the right record on mobile", async () => {
  const f = await fixture({
    width: 390,
    fetch: async () =>
      response(
        backend,
        undefined,
        installedRelease({
          product_version: firstDaily.version,
          channel: "daily",
        })
      ),
    releaseFetch: async () => catalogResponse(nextDaily, firstDaily),
  })
  try {
    const tab = (name: string) =>
      [
        ...f.region("Filter by release channel")!.querySelectorAll("button"),
      ].find((button) => button.textContent === name)
    assert.equal(tab("Daily")?.getAttribute("aria-pressed"), "true")
    assert.match(f.region("Update status")?.textContent ?? "", /20261201/)
    await f.click("Notes for this version")
    const notes = () => f.region("Release notes")!
    assert.match(notes().textContent ?? "", /Notes for 0\.0\.2-daily\.20261130/)
    assert.equal(
      notes().previousElementSibling?.getAttribute("aria-pressed"),
      "true"
    )
    assert.equal(notes().ownerDocument.activeElement, notes())
    await f.click("View update notes")
    assert.match(notes().textContent ?? "", /Notes for 0\.0\.2-daily\.20261201/)
    await f.click("RC")
    assert.equal(notes(), null)
    assert.match(f.text(), /No published RC releases/)
    await f.click("All")
    assert.equal(
      f.region("Versions")?.querySelectorAll(":scope > button").length,
      3
    )
    assert.ok(
      f.element.querySelector(
        'a[href="https://github.com/antgroup/ai-vision/releases"]'
      )
    )
  } finally {
    await f.cleanup()
  }
})

test("RC graduation opens the stable release notes even when the list omitted the designated latest", async () => {
  const rc = listedRelease("0.0.1-rc.1", "rc")
  const f = await fixture({
    fetch: async () =>
      response(
        backend,
        undefined,
        installedRelease({ product_version: rc.version, channel: "rc" })
      ),
    releaseFetch: async () => catalogResponse(rc),
  })
  try {
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Stable 0\.0\.1 is available/
    )
    await f.click("View update notes")
    assert.match(
      f.region("Release notes")?.textContent ?? "",
      /Faster trace search/
    )
    assert.equal(
      f
        .region("Filter by release channel")
        ?.querySelector('[aria-pressed="true"]')?.textContent,
      "Stable"
    )
  } finally {
    await f.cleanup()
  }
})

test("the help link can open a specific release across channels for a stable installation", async () => {
  const f = await fixture({
    search: "?release=" + firstDaily.version,
    releaseFetch: async () => catalogResponse(nextDaily, firstDaily),
  })
  try {
    assert.match(
      f.region("Release notes")?.textContent ?? "",
      /Notes for 0\.0\.2-daily\.20261130/
    )
    assert.equal(
      f
        .region("Filter by release channel")
        ?.querySelector('[aria-pressed="true"]')?.textContent,
      "Daily"
    )
  } finally {
    await f.cleanup()
  }
})

test("administrator policy blocks automatic and manual requests while the installed version stays visible", async () => {
  let count = 0
  const f = await fixture({
    fetch: async () => {
      const payload = await response().json()
      payload.data.update_check_enabled = false
      return new Response(JSON.stringify(payload))
    },
    releaseFetch: async () => {
      count++
      return releaseResponse()
    },
  })
  try {
    assert.equal(count, 0)
    const toggle =
      f.element.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.equal(toggle.disabled, true)
    assert.equal(toggle.getAttribute("aria-checked"), "false")
    assert.match(f.region("Current version")?.textContent ?? "", /0\.0\.1/)
    await f.click("Check for updates")
    assert.equal(count, 0)
  } finally {
    await f.cleanup()
  }
})

test("a saved opt-out survives opening the page and still permits manual checks", async () => {
  let count = 0
  const f = await fixture({
    autoOff: true,
    releaseFetch: async () => {
      count++
      return newerRelease()
    },
  })
  try {
    const toggle =
      f.element.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.equal(toggle.getAttribute("aria-checked"), "false")
    assert.equal(count, 0)
    await f.click("Check for updates")
    assert.equal(count, 1)
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Update available/
    )
    await act(async () => toggle.click())
    assert.equal(toggle.getAttribute("aria-checked"), "true")
    assert.equal(count, 1)
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"))
      document.dispatchEvent(new window.Event("visibilitychange"))
    })
    assert.equal(count, 1)
    await f.click("Check for updates")
    assert.equal(count, 2)
  } finally {
    await f.cleanup()
  }
})

const storagePrefix = "ai-vision:release-updates:v1:version-page-test:"
function newestCatalogKey(storage: Storage) {
  return (
    Object.keys(storage)
      .filter((key) => key.startsWith(storagePrefix + "catalog:"))
      .sort()
      .at(-1) ?? storagePrefix + "result"
  )
}

test("yesterday's successful check remains readable but cannot declare the installation up to date", async () => {
  let calls = 0
  const day = new Date()
  day.setDate(day.getDate() - 1)
  const f = await fixture({
    autoOff: true,
    seedStorage: (storage) => {
      storage.setItem(
        storagePrefix + "result",
        JSON.stringify({
          day: day.toDateString(),
          release: {
            status: "available",
            latest: stableRelease,
            checked_at: stableRelease.published_at,
          },
        })
      )
    },
    releaseFetch: async () => {
      calls++
      return newerRelease()
    },
  })
  try {
    assert.equal(calls, 0)
    assert.doesNotMatch(
      f.region("Update status")?.textContent ?? "",
      /Up to date|Update available/
    )
    assert.match(
      f.region("Release notes")?.textContent ?? "",
      /Faster trace search/
    )
    assert.match(f.text(), /last available release history/)
    await f.click("Check for updates")
    assert.equal(calls, 1)
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Update available/
    )
  } finally {
    await f.cleanup()
  }
})

test("returning to the page synchronizes opt-out from another tab before another automatic check", async () => {
  let calls = 0
  const f = await fixture({
    releaseFetch: async () => {
      calls++
      return releaseResponse()
    },
  })
  try {
    await f.hide()
    window.localStorage.setItem(storagePrefix + "auto", "off")
    const saved = JSON.parse(
      window.localStorage.getItem(newestCatalogKey(window.localStorage))!
    )
    saved.day = new Date(2000, 0, 1).toDateString()
    window.localStorage.setItem(
      newestCatalogKey(window.localStorage),
      JSON.stringify(saved)
    )
    await f.show()
    assert.equal(
      f.element.querySelector('[role="switch"]')?.getAttribute("aria-checked"),
      "false"
    )
    assert.equal(calls, 1)
    assert.doesNotMatch(
      f.region("Update status")?.textContent ?? "",
      /Up to date/
    )
  } finally {
    await f.cleanup()
  }
})

test("readable storage which rejects preference writes preserves the in-memory opt-out on resubscription", async () => {
  const f = await fixture({
    seedStorage: (storage) => storage.setItem(storagePrefix + "auto", "on"),
  })
  try {
    const storageProto = Object.getPrototypeOf(window.localStorage)
    storageProto.setItem = () => {
      throw Error("Storage quota exceeded")
    }
    const toggle = () =>
      f.element.querySelector<HTMLButtonElement>('[role="switch"]')!
    await act(async () => toggle().click())
    await f.hide()
    await f.show()
    assert.equal(toggle().getAttribute("aria-checked"), "false")
  } finally {
    await f.cleanup()
  }
})

test("a previous disabled response from a legacy backend allows a manual policy recheck", async () => {
  let calls = 0
  const f = await fixture({
    autoOff: true,
    releaseFetch: async () => {
      calls++
      return calls === 1 ? releaseResponse(null, "disabled") : newerRelease()
    },
  })
  try {
    await f.click("Check for updates")
    assert.match(f.region("Update status")?.textContent ?? "", /disabled/)
    await f.hide()
    await f.show()
    await f.click("Check for updates")
    assert.equal(calls, 2)
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Update available/
    )
  } finally {
    await f.cleanup()
  }
})

test("a delayed check from a previous account session cannot overwrite the account's newer result", async () => {
  let calls = 0
  let finish: (value: Response) => void = () => {
    throw Error("No pending request")
  }
  let signal: AbortSignal | null | undefined
  const f = await fixture({
    seedStorage: (storage) =>
      storage.setItem("ai-vision:release-updates:v1:other-account:auto", "off"),
    releaseFetch: async (_input, init) => {
      calls++
      if (calls === 1) {
        signal = init?.signal
        return new Promise<Response>((resolve) => {
          finish = resolve
        })
      }
      return newerRelease()
    },
  })
  try {
    await f.setUser("other-account")
    assert.equal(signal?.aborted, true)
    assert.equal(
      f.element.querySelector('[role="switch"]')?.getAttribute("aria-checked"),
      "false"
    )
    await f.setUser("version-page-test")
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Update available/
    )
    await act(async () => finish(releaseResponse()))
    assert.equal(calls, 2)
    assert.equal(
      JSON.parse(
        window.localStorage.getItem(newestCatalogKey(window.localStorage))!
      ).release.latest.version,
      "0.1.0"
    )
  } finally {
    await f.cleanup()
  }
})

test("returning to a visible tab on the next day expires a result even with automatic checks off", async (context) => {
  context.mock.timers.enable({
    apis: ["Date"],
    now: new Date(2026, 11, 2, 12).getTime(),
  })
  let calls = 0
  const f = await fixture({
    releaseFetch: async () => {
      calls++
      return releaseResponse()
    },
  })
  try {
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    })
    const toggle =
      f.element.querySelector<HTMLButtonElement>('[role="switch"]')!
    await act(async () => toggle.click())
    assert.match(f.region("Update status")?.textContent ?? "", /Up to date/)
    context.mock.timers.tick(86400000)
    await act(async () => window.dispatchEvent(new window.Event("focus")))
    assert.equal(calls, 1)
    assert.doesNotMatch(
      f.region("Update status")?.textContent ?? "",
      /Up to date/
    )
    assert.match(
      f.region("Release notes")?.textContent ?? "",
      /Faster trace search/
    )
    await act(async () => toggle.click())
    assert.equal(calls, 2)
    assert.match(f.region("Update status")?.textContent ?? "", /Up to date/)
  } finally {
    await f.cleanup()
  }
})

test("a failed account lookup offers an explicit retry without losing the installed version", async () => {
  let retries = 0
  const f = await fixture({
    retryUser: async () => {
      retries++
    },
  })
  try {
    await f.setUser("")
    assert.equal(
      f.element.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled,
      true
    )
    assert.match(f.region("Current version")?.textContent ?? "", /0\.0\.1/)
    await f.click("Retry account lookup")
    assert.equal(retries, 1)
  } finally {
    await f.cleanup()
  }
})

test("a verified cached Daily has both offline upgrade methods, while older releases link to their own deployment docs", async () => {
  const f = await fixture({
    autoOff: true,
    seedStorage: (storage) =>
      storage.setItem(
        storagePrefix + "result",
        JSON.stringify({
          day: "Tue Jan 01 2000",
          release: {
            status: "available",
            latest: stableRelease,
            releases: [nextDaily, firstDaily],
            checked_at: firstDaily.published_at,
          },
        })
      ),
    fetch: async () =>
      response(
        backend,
        undefined,
        installedRelease({
          channel: "daily",
          product_version: firstDaily.version,
        })
      ),
    releaseFetch: async () => {
      throw Error("Offline")
    },
  })
  try {
    await f.click("Check for updates")
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Unable to check for updates/
    )
    await f.click("Open upgrade guide")
    const summary = [...f.element.querySelectorAll("summary")].find((s) =>
      s.textContent?.includes("Saved guide for " + nextDaily.version)
    )!
    assert.equal(summary.parentElement!.hasAttribute("open"), true)
    assert.equal(summary.ownerDocument.activeElement, summary)
    assert.match(
      f.element.querySelector("textarea")!.value,
      /Confirm the intended version/
    )
    await f.click("Manual steps")
    assert.match(f.text(), /Select the existing deployment method/)
    await f.click("Notes for this version")
    const link = [...f.region("Release notes")!.querySelectorAll("a")].find(
      (a) => a.textContent === "Deployment docs for this version"
    )
    assert.equal(
      link?.getAttribute("href"),
      "https://github.com/antgroup/ai-vision/blob/" +
        firstDaily.tag_name +
        "/docs/deployment/README.md"
    )
    assert.doesNotMatch(
      f.region("Release notes")!.textContent ?? "",
      /Open upgrade guide/
    )
  } finally {
    await f.cleanup()
  }
})

test("a late successful check cannot roll back a newer API timestamp from another tab", async () => {
  let finish!: (response: Response) => void
  const newer = (await newerRelease().json()).data
  newer.checked_at = "2026-12-02T13:00:00.000002Z"
  const older = (await releaseResponse().json()).data
  older.checked_at = "2026-12-02T14:00:00.000001+01:00"
  const f = await fixture({
    autoOff: true,
    releaseFetch: () =>
      new Promise<Response>((resolve) => {
        finish = resolve
      }),
  })
  try {
    await f.click("Check for updates")
    window.localStorage.setItem(
      storagePrefix + "result",
      JSON.stringify({ day: new Date().toDateString(), release: newer })
    )
    await act(async () => {
      finish(new Response(JSON.stringify({ code: 0, data: older })))
    })
    assert.match(f.region("Update status")!.textContent!, /Update available/)
    await f.hide()
    await f.show()
    assert.match(f.region("Update status")!.textContent!, /Update available/)
  } finally {
    await f.cleanup()
  }
})

test("simultaneous writes converge when the newer success lands between a stale tab's read and write", async () => {
  const instant = "2026-12-02T13:00:00Z"
  const full = (await newerRelease().json()).data
  full.releases = [full.latest]
  full.checked_at = instant
  const other = await fixture({
    releaseFetch: async () =>
      new Response(JSON.stringify({ code: 0, data: full })),
  })
  let concurrentKey: string
  let concurrentValue: string
  try {
    concurrentKey = newestCatalogKey(window.localStorage)
    concurrentValue = window.localStorage.getItem(concurrentKey)!
  } finally {
    await other.cleanup()
  }

  // Use the same instant with an offset, but a stable-only payload from an older backend.
  const partial = (await releaseResponse().json()).data
  partial.checked_at = "2026-12-02T14:00:00+01:00"
  const f = await fixture({
    autoOff: true,
    releaseFetch: async () =>
      new Response(JSON.stringify({ code: 0, data: partial })),
  })
  try {
    const proto = Object.getPrototypeOf(window.localStorage)
    const setItem = proto.setItem
    let raced = false
    proto.setItem = function (key: string, value: string) {
      if (!raced && key.startsWith(storagePrefix + "catalog:")) {
        raced = true
        setItem.call(this, concurrentKey, concurrentValue)
      }
      return setItem.call(this, key, value)
    }
    await f.click("Check for updates")
    assert.equal(raced, true)
    assert.match(f.region("Update status")!.textContent!, /Update available/)
    assert.deepEqual(
      Object.keys(window.localStorage).filter((key) =>
        key.startsWith(storagePrefix + "catalog:")
      ),
      [concurrentKey]
    )
    await f.hide()
    await f.show()
    assert.match(f.region("Update status")!.textContent!, /Update available/)
  } finally {
    await f.cleanup()
  }
})

test("a one-catalog quota persists refreshed full history and keeps it when a larger replacement cannot fit", async () => {
  const quota = 5 * 1024 * 1024
  const filler = "f".repeat(2 * 1024 * 1024)
  const full = async (revision: number, count: number) => {
    const rows = Array.from({ length: count }, (_, index) => ({
      ...listedRelease(`0.${revision}.${index}`, "stable"),
      body: "Notes " + revision + "-" + index + " " + "x".repeat(110_000),
    }))
    const catalog = (await catalogResponse(...rows).json()).data
    catalog.latest = { ...rows.at(-1), body: "Newest " + revision }
    catalog.checked_at = `2026-12-02T13:00:0${revision}Z`
    return new Response(JSON.stringify({ code: 0, data: catalog }))
  }
  let calls = 0
  const first = await fixture({
    autoOff: true,
    storageQuota: quota,
    catalogLock: async (update) => {
      // Start with a revision-keyed catalog from a tab without a writer lock.
      if (calls === 1) throw Error("Locks unavailable")
      update()
    },
    seedStorage: (storage) => storage.setItem("unrelated", filler),
    releaseFetch: () => full(++calls, calls === 3 ? 32 : 17),
  })
  let snapshot: [string, string][]
  try {
    await first.click("Check for updates")
    await first.click("Check for updates")
    assert.match(first.region("Update status")!.textContent!, /0\.2\.16/)
    await first.click("Check for updates")
    assert.match(first.region("Update status")!.textContent!, /0\.3\.31/)
    snapshot = Object.entries(window.localStorage)
    assert.equal(
      window.localStorage.getItem("unrelated")?.length,
      filler.length
    )
  } finally {
    await first.cleanup()
  }
  const reopened = await fixture({
    storageQuota: quota,
    seedStorage: (storage) => {
      for (const [key, value] of snapshot) storage.setItem(key, value)
    },
    releaseFetch: () => {
      throw Error("offline")
    },
    search: "?release=0.2.5",
  })
  try {
    assert.match(reopened.region("Update status")!.textContent!, /0\.2\.16/)
    assert.equal(
      reopened
        .region("Release notes")!
        .textContent!.includes("Notes 2-5 " + "x".repeat(110_000)),
      true
    )
  } finally {
    await reopened.cleanup()
  }
})

test("a writer waiting for the catalog lock rechecks the winning timestamp before replacing a single slot", async () => {
  let enter!: () => void
  const older = (await releaseResponse().json()).data
  const newer = (await newerRelease().json()).data
  newer.checked_at = "2026-12-02T13:00:01Z"
  const f = await fixture({
    autoOff: true,
    catalogLock: (write) =>
      new Promise<void>((resolve) => {
        enter = () => {
          write()
          resolve()
        }
      }),
    releaseFetch: async () =>
      new Response(JSON.stringify({ code: 0, data: older })),
  })
  try {
    await f.click("Check for updates")
    const key = storagePrefix + "result"
    const encoded = JSON.stringify({
      day: new Date().toDateString(),
      revision: "other-tab",
      release: newer,
    })
    window.localStorage.setItem(key, encoded)
    await act(async () => enter())
    assert.equal(window.localStorage.getItem(key), encoded)
    assert.match(f.region("Update status")!.textContent!, /Update available/)
  } finally {
    await f.cleanup()
  }
})

test("a delayed failure keeps a successful release catalog written by another tab", async () => {
  let finish!: (response: Response) => void
  const f = await fixture({
    autoOff: true,
    releaseFetch: () =>
      new Promise<Response>((resolve) => {
        finish = resolve
      }),
  })
  try {
    await f.click("Check for updates")
    const catalog = (await newerRelease().json()).data
    const encoded = JSON.stringify({
      day: new Date().toDateString(),
      release: catalog,
    })
    window.localStorage.setItem(storagePrefix + "result", encoded)
    await act(async () => {
      window.dispatchEvent(
        new window.StorageEvent("storage", { key: storagePrefix + "result" })
      )
      finish(new Response(null, { status: 503 }))
    })
    assert.match(f.region("Update status")!.textContent!, /Update available/)
    assert.equal(window.localStorage.getItem(storagePrefix + "result"), encoded)
    await f.hide()
    await f.show()
    assert.match(f.region("Update status")!.textContent!, /Update available/)
  } finally {
    await f.cleanup()
  }
})

test("selected upgradeable history has its own copyable guide without changing the recommendation", async () => {
  let copied = ""
  const middle = {
    ...listedRelease("0.0.3", "stable"),
    assets: [
      "SHA256SUMS",
      "release-manifest.json",
      "release-seekdb.vars.yaml",
      "aiv-linux-x64.tar.gz",
    ],
  }
  const newest = listedRelease("0.0.4", "stable")
  const f = await fixture({
    search: "?release=" + middle.version,
    copy: async (text) => {
      copied = text
    },
    releaseFetch: async () => {
      const catalog = await catalogResponse(newest, middle).json()
      catalog.data.latest = newest
      return new Response(JSON.stringify(catalog))
    },
  })
  try {
    assert.match(f.region("Update status")!.textContent!, /0\.0\.4/)
    const notes = f.region("Release notes")!
    const guide = notes.querySelector("details")!
    assert.ok(guide, "copyable guide for the selected historical release")
    assert.match(guide.querySelector("summary")!.textContent!, /0\.0\.3/)
    const copyButton = [...guide.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Copy prompt"
    )!
    await act(async () => copyButton.click())
    assert.match(copied, /0\.0\.3/)
    assert.doesNotMatch(copied, /0\.0\.4/)
  } finally {
    await f.cleanup()
  }
})

test("a cached Stable guide uses the designated latest release after a failed check and reload", async () => {
  const designated = listedRelease("0.0.2", "stable")
  const other = listedRelease("0.1.0", "stable")
  const f = await fixture({
    autoOff: true,
    seedStorage: (storage) =>
      storage.setItem(
        storagePrefix + "result",
        JSON.stringify({
          day: new Date().toDateString(),
          release: {
            status: "unavailable",
            latest: null,
            checked_at: stableRelease.published_at,
          },
          history: {
            status: "available",
            latest: designated,
            releases: [other, designated],
            checked_at: stableRelease.published_at,
          },
        })
      ),
  })
  try {
    assert.match(f.text(), /Saved guide for 0\.0\.2/)
    assert.doesNotMatch(f.text(), /Saved guide for 0\.1\.0/)
    assert.match(
      f.region("Update status")?.textContent ?? "",
      /Unable to check for updates/
    )
  } finally {
    await f.cleanup()
  }
})

test("release notes compact bare project links while retaining each original target, descriptive label and change", async () => {
  const repo = "https://github.com/antgroup/ai-vision"
  const first = "v0.6.1-daily.20261130"
  const last = "v0.6.1-daily.20261201"
  const tagged = repo + "/pull/122#discussion_r100"
  const external = "https://github.com/example/another-project/pull/122"
  const body = [
    "* fix(vfe): Preserve custom schedules when editing diagnosis jobs by @knqiufan in " +
      repo +
      "/pull/122",
    "* [Original PR description](" + repo + '/pull/123 "Review notes")',
    "* [**Keep this label**](" + repo + "/pull/124)",
    "* " + tagged,
    "* " + external,
    "",
    "**Full Changelog**: " + repo + "/compare/" + first + "..." + last,
    "",
    "`" + repo + "/pull/122`",
  ].join("\n")
  const f = await fixture({ releaseFetch: async () => newerRelease(body) })
  try {
    const notes = f.region("Release notes")!
    const readLink = (href: string) =>
      notes.querySelector<HTMLAnchorElement>('a[href="' + href + '"]')!
    assert.equal(notes.querySelectorAll("li").length, 5)
    assert.equal(readLink(repo + "/pull/122").textContent, "#122")
    assert.equal(readLink(repo + "/pull/122").target, "_blank")
    assert.equal(
      readLink(repo + "/pull/123").textContent,
      "Original PR description"
    )
    assert.equal(readLink(repo + "/pull/123").title, "Review notes")
    assert.equal(
      readLink(repo + "/pull/124").querySelector("strong")?.textContent,
      "Keep this label"
    )
    assert.equal(readLink(tagged).textContent, tagged)
    assert.equal(readLink(external).textContent, external)
    assert.equal(
      readLink(repo + "/compare/" + first + "..." + last).textContent,
      first + " → " + last
    )
    assert.equal(notes.querySelector("code")?.textContent, repo + "/pull/122")
  } finally {
    await f.cleanup()
  }
})
