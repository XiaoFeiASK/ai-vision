import { expect, test, type Page } from "@playwright/test"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

import {
  guideFixture,
  guideSpace,
  type FixtureState,
} from "./productGuide.fixtures"
import { prepare } from "./traceLabs.fixtures"

// The local API fixture intentionally has only Linux amd64 CLI and Personal assets.
const assets = [
  "SHA256SUMS",
  "release-manifest.json",
  "release-images.vars.yaml",
  "aiv-linux-x64.tar.gz",
  "install-aiv.sh",
  "install-all-in-one.py",
  "all-in-one-manifest.json",
  "aiv-all-in-one-linux-amd64.tar.gz",
]
async function mockVersionUpdates(
  page: Page,
  notes = "Changes",
  rc = false,
  includeSeekdb = false
) {
  const target = rc ? "0.6.1-rc.1" : "0.6.1"
  const installed = rc ? "0.6.1-beta.2" : "0.6.0"
  const channel = rc ? "rc" : "stable"
  await prepare(page)
  const state: FixtureState = { runs: 0, unexpected: [], guidePending: false }
  const catalogRequests: string[] = []
  const sha = "a".repeat(40)
  const time = "2026-10-16T08:00:00Z"
  const frontend = {
    schema_version: 1,
    component: "aivision-fe",
    product_version: installed,
    component_version: installed,
    source_sha: sha,
    build_id: "frontend-1",
    built_at: time,
    target_channel: channel,
    dirty: false,
  }
  const backend = {
    ...frontend,
    component: "aivision-be",
    build_id: "backend-1",
  }
  const latest = {
    version: target,
    tag_name: "v" + target,
    channel,
    name: target,
    body: notes,
    url: "https://github.com/antgroup/ai-vision/releases/tag/v" + target,
    published_at: time,
    assets: includeSeekdb ? [...assets, "release-seekdb.vars.yaml"] : assets,
  }
  const previous = {
    ...latest,
    version: installed,
    tag_name: "v" + installed,
    name: installed,
    url: "https://github.com/antgroup/ai-vision/releases/tag/v" + installed,
    published_at: "2026-10-15T08:00:00Z",
  }
  const observation = {
    update_check_enabled: true,
    backend,
    observed_at: time,
    scope: "responding_instance",
    expected: {
      product_version: installed,
      channel,
      source_sha: sha,
      build_id: "release-1",
      components: { "aivision-fe": frontend, "aivision-be": backend },
    },
  }
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const { pathname, search, searchParams } = new URL(request.url())
    if (request.method() !== "GET")
      throw new Error("Unexpected write: " + pathname)
    if (pathname === "/api/v1/version") {
      await route.fulfill({ json: { code: 0, data: observation } })
      return
    }
    if (pathname === "/api/v1/releases") {
      catalogRequests.push(search)
      await route.fulfill({
        json: {
          code: 0,
          data: {
            status: "available",
            latest: rc ? null : latest,
            releases: [latest, previous],
            checked_at: time,
          },
        },
      })
      return
    }
    const result = guideFixture(pathname, "GET", null, state, searchParams)
    await route.fulfill({ status: result.status, json: result.body })
  })
  return { catalogRequests, state }
}

async function openGuide(page: Page, rc = false, includeSeekdb = false) {
  await mockVersionUpdates(page, "Changes", rc, includeSeekdb)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          document.documentElement.dataset.copied = value
        },
      },
    })
  })
  await page.goto("/about")
  await page
    .getByText(rc ? "Upgrade to 0.6.1-rc.1" : "Upgrade to 0.6.1", {
      exact: true,
    })
    .click()
}

test("the workbench update hint opens the target release without checking again", async ({
  page,
}) => {
  const { catalogRequests, state } = await mockVersionUpdates(page)
  await page.goto(`/access?spaceId=${guideSpace}`)
  await page
    .getByRole("button", { name: "Help, version 0.6.1 is available" })
    .click()
  await page
    .getByRole("menuitem", { name: /Versions and updates.*0\.6\.1/ })
    .click()
  await expect(page).toHaveURL(/\/about\?release=0\.6\.1$/)
  await expect(
    page.getByText("Upgrade to 0.6.1", { exact: true })
  ).toBeVisible()
  expect(catalogRequests).toEqual(["?view=history"])
  expect(state.unexpected).toEqual([])
})

test("selecting a desktop release opens its notes at the top", async ({
  page,
}) => {
  const notesBody = Array.from(
    { length: 60 },
    (_, index) => `Release note paragraph ${index + 1}`
  ).join("\n\n")
  await mockVersionUpdates(page, notesBody)
  await page.goto("/about")
  const notes = page.getByRole("article", { name: "Release notes" })
  await expect(notes.getByRole("heading", { name: "0.6.1" })).toBeVisible()
  await notes.hover()
  await page.mouse.wheel(0, 1000)
  const scrollTop = () => notes.evaluate((panel) => panel.scrollTop)
  await expect.poll(scrollTop).toBeGreaterThan(500)

  await page
    .getByRole("group", { name: "Versions" })
    .getByRole("button", { name: /^0\.6\.0/ })
    .click()
  await expect(notes.getByRole("heading", { name: "0.6.0" })).toBeInViewport()
  await expect.poll(scrollTop).toBe(0)
  await expect(
    notes.getByRole("link", { name: "Deployment docs for this version" })
  ).toBeInViewport()
})

test("the agent can prepare the fixed RC without relying on Skill channel discovery", async ({
  page,
}) => {
  await openGuide(page, true)
  await expect(page.getByLabel("Existing deployment")).toHaveValue("auto")
  await expect(
    page.getByText("Verify v0.6.1-rc.1 and apply it", { exact: false })
  ).toBeVisible()
  await page.getByText("View the prompt", { exact: true }).click()
  const prompt = page.getByRole("textbox", { name: "Use an agent" })
  await page.getByRole("button", { name: "Copy prompt" }).click()
  const copied = await page.locator("html").getAttribute("data-copied")
  expect(copied).toBe(await prompt.inputValue())
  expect(copied).toContain("aiv release prepare --version v0.6.1-rc.1")
  expect(copied).toContain(
    "https://github.com/antgroup/ai-vision/releases/download/v0.6.1-rc.1"
  )
  expect(copied).toContain("SHA256SUMS")
  expect(copied).not.toContain("tar -xzf")
  const databasePin = "--var OB_IMAGE=<repository@sha256:digest>"
  expect(copied).toContain(databasePin)
  expect(copied).toContain("managed Ingress controller image")
  for (const mode of ["docker", "compose", "kubernetes"]) {
    await page.getByLabel("Existing deployment").selectOption(mode)
    await page.getByRole("button", { name: "Copy prompt" }).click()
    const selected = await page.locator("html").getAttribute("data-copied")
    if (mode === "kubernetes") {
      expect(selected).not.toContain(databasePin)
      expect(selected).toContain("live SigNoz connection")
      expect(selected).toContain("PVC mounted by SigNoz")
    } else {
      expect(selected).toContain(databasePin)
      expect(selected).toContain(
        "application, Trace and diagnosis database connections"
      )
      expect(selected).toContain("both gauge and cast")
      expect(selected).toContain("target image ID and platform")
    }
  }
  await page.getByLabel("Existing deployment").selectOption("auto")
  await page.getByRole("button", { name: "Manual steps" }).click()
  await expect(
    page.getByText(
      "Select the existing deployment method to see its manual steps."
    )
  ).toBeVisible()
  await expect(page.getByRole("button", { name: "Copy steps" })).toHaveCount(0)
})

test("managed upgrades copy just the selected preparation and preserve the original configuration", async ({
  page,
}) => {
  await openGuide(page)
  const mode = page.getByLabel("Existing deployment")
  await mode.selectOption("docker")
  await page.getByRole("button", { name: "Manual steps" }).click()
  const config = page.getByLabel("Configuration source")
  const prepare = page.locator("pre").filter({ hasText: "aiv release prepare" })
  const command = page.locator("pre").filter({ hasText: "--target docker" })
  await expect(prepare).toContainText(
    "aiv release prepare --version 'v0.6.1' --database ce"
  )
  await expect(prepare).not.toContainText("--base-vars")
  await expect(command).toContainText("upgrade.vars.yaml")
  await expect(command).not.toContainText("AIV_PRIVATE_VARS")
  await config.selectOption("file")
  await expect(prepare).toContainText('--base-vars "${AIV_BASE_VARS:?}"')
  async function copyBlock(marker: string) {
    const block = page.locator("pre").filter({ hasText: marker })
    await block
      .locator("..")
      .getByRole("button", { name: "Copy commands" })
      .click()
    const copied = await page.locator("html").getAttribute("data-copied")
    expect(copied).toBe(await block.textContent())
    return copied
  }
  const preparedInstall = await copyBlock("install-prepared-cli.sh")
  const freshCheck = await copyBlock('resolved="$(command -v aiv)"')
  expect(freshCheck).toContain(`test "$reported" = 'aiv 0.6.1'`)
  await expect(
    page.locator("pre").filter({ hasText: "/api/v1/version" })
  ).toContainText("aivision-be")
  await page.getByRole("button", { name: "Copy steps" }).click()
  const modern = await page.locator("html").getAttribute("data-copied")
  expect(modern).toContain("upgrade.vars.yaml")
  expect(modern).not.toContain("tar -xzf")
  await page.getByLabel("aiv on the deployment host").selectOption("legacy")
  await expect(prepare).toHaveCount(0)
  const stage = page
    .locator("pre")
    .filter({ hasText: "upgrade-pins.args" })
    .first()
  await expect(stage).toContainText("Linux/x86_64) cli=aiv-linux-x64.tar.gz")
  await expect(stage).not.toContainText("cli=aiv-linux-arm64.tar.gz")
  await expect(stage).toHaveAttribute("tabindex", "0")
  await expect(command).not.toContainText("AIV_BASE_VARS")
  await expect(command).toContainText(
    '--reset-vars --vars-file "$plan/saved.json"'
  )
  await expect(command).toContainText('config+=(--var "$pin")')
  await expect(command).toContainText('unset "$key"')
  await command
    .locator("..")
    .getByRole("button", { name: "Copy commands" })
    .click()
  expect(await page.locator("html").getAttribute("data-copied")).toBe(
    await command.textContent()
  )
  await config.selectOption("saved")
  await expect(command).toContainText(
    '--reset-vars --vars-file "$plan/saved.json"'
  )
  await page.getByRole("button", { name: "Copy steps" }).click()
  const legacy = await page.locator("html").getAttribute("data-copied")
  expect(legacy).toContain('tar -xzf "$cli" aiv')
  expect(legacy).not.toContain("install-prepared-cli.sh")
  const legacyInstall = await copyBlock("aiv.previous.")
  execFileSync(
    "python3",
    [resolve("tests/fixtures/upgrade-host.py"), "install"],
    {
      input: JSON.stringify({
        prepared: preparedInstall,
        legacy: legacyInstall,
        fresh: freshCheck,
      }),
    }
  )
  await page
    .getByText("Install aiv for the first time (Linux / macOS)", {
      exact: true,
    })
    .click()
  const install = page.locator("pre").filter({ hasText: "install-aiv.sh" })
  await expect(install).toContainText("--version 'v0.6.1'")
  await expect(install).toContainText("sha256sum -c installer.sha256")
  await page.getByLabel("Existing database").selectOption("seekdb")
  await expect(page.locator("pre")).toHaveCount(1)
  await expect(page.locator("pre")).toContainText("gh release view 'v0.6.1'")
  await mode.selectOption("kubernetes")
  const cluster = page.locator("pre").filter({ hasText: "--target kubernetes" })
  await expect(cluster).toContainText("--context")
  await expect(cluster).not.toContainText("--file")
  await expect(cluster).toContainText("kube-system")
  await expect(cluster).not.toContainText("--workdir")
  await expect(page.getByText(/OB Operator/)).toContainText(
    "the original database image (OB_IMAGE)"
  )
})
test("personal guides keep the live volume and offer only a separate supported trial", async ({
  page,
}) => {
  await openGuide(page)
  await page.getByLabel("Existing deployment").selectOption("personal")
  await page.getByRole("button", { name: "Manual steps" }).click()
  const installer = page
    .locator("pre")
    .filter({ hasText: "install-all-in-one.py" })
  await expect(installer).toContainText("Linux/x86_64)")
  await expect(installer).not.toContainText("Linux/arm64)")
  await expect(installer).toContainText("AIV_NEW_NAME")
  await expect(installer).toContainText('setup_dir="$AIV_RELEASE_DIR"')
  await expect(installer).toContainText("manifest.sha256")
  await expect(installer).toContainText("AIV_NEW_WEB_PORT")
  await expect(installer).toContainText("AIV_NEW_OTLP_PORT")
  await expect(installer).not.toContainText("docker rm")
  await expect(
    page.getByText(/For a cross-version migration with existing data/)
  ).toBeVisible()
})

for (const mode of ["docker", "compose", "kubernetes"]) {
  for (const cli of ["prepare", "legacy"]) {
    test(`copied ${mode} upgrade using ${cli} requires original settings and persistent resources`, async ({
      page,
    }) => {
      test.setTimeout(240_000)
      await openGuide(page, false, mode !== "kubernetes")
      await page.getByLabel("Existing deployment").selectOption(mode)
      await page.getByRole("button", { name: "Manual steps" }).click()
      const command = page
        .locator("pre")
        .filter({ hasText: "--target " + mode })
      await page.getByLabel("aiv on the deployment host").selectOption(cli)
      for (const db of mode === "kubernetes" ? ["ce"] : ["ce", "seekdb"]) {
        if (mode !== "kubernetes")
          await page.getByLabel("Existing database").selectOption(db)
        await command
          .locator("..")
          .getByRole("button", { name: "Copy commands" })
          .click()
        const copied = await page.locator("html").getAttribute("data-copied")
        expect(copied).toBe(await command.textContent())
        const batches = db === "ce" ? [["1/2"], ["2/2"]] : [[]]
        for (const batch of batches) {
          execFileSync(
            "python3",
            [resolve("tests/fixtures/upgrade-host.py"), mode, db, ...batch],
            { input: copied!, timeout: 90_000 }
          )
        }
        if (mode === "docker" && db === "ce") {
          execFileSync(
            "python3",
            [resolve("tests/fixtures/upgrade-host.py"), mode, "inputs"],
            {
              input: copied!,
              timeout: 45_000,
            }
          )
        }
      }
    })
  }
}
