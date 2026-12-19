import { Plugin } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { createBridge } from "./bridge.js"
import { decodeSetupCode } from "./transport.js"

const EVENT_TYPES = [
  "permission.asked",
  "permission.replied",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
] as const

export default Plugin.define({
  id: "maggy.opencode",
  async setup(ctx) {
    let config
    try {
      const raw = await readFile(join(homedir(), ".config/maggy/opencode-plugin/setup-code"), "utf8")
      config = decodeSetupCode(raw.trim())
    } catch {
      return
    }

    const bridge = createBridge({ context: ctx, config, location: ctx.location })
    const controller = new AbortController()
    const stream = async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: [...EVENT_TYPES], signal: controller.signal })) {
          void bridge.onEvent(event).catch(() => {})
        }
      } catch { /* Server shutdown and plugin reload are normal stream endings. */ }
    }
    void stream()
    return () => {
      controller.abort()
      bridge.dispose()
    }
  },
})
