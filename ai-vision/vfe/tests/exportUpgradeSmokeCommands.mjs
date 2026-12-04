import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { castCommands } from "../src/pages/about/upgradePreflight.ts"
import { verificationCommands } from "../src/pages/about/upgradeVerification.ts"

// The retained-release smoke upgrades the published Docker/seekdb v0.6.0 instance.
const destination = process.argv[2]
const target = "0.6.1"
mkdirSync(destination, { mode: 0o700 })
writeFileSync(
  join(destination, "cast.sh"),
  castCommands("docker", target, false, "seekdb")
)
writeFileSync(join(destination, "verify.sh"), verificationCommands(target))
