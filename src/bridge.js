import { realpath } from "node:fs/promises"
import { postHeld, postStatus, safePayload } from "./transport.js"

const OUTCOMES = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
])

export function eventBelongsToLocation(event, location) {
  if (!event?.location) return false
  return event.location.directory === location.directory &&
    event.location.workspaceID === location.workspaceID
}

export function createBridge({ context, config, location, sendHeld = postHeld, sendStatus = postStatus, timeoutMs = 55_000 }) {
  const pending = new Map()
  const resolving = new Set()
  let disposed = false
  const sameDirectory = async (left, right) => {
    if (typeof left !== "string" || typeof right !== "string") return false
    const [a, b] = await Promise.all([
      realpath(left).catch(() => left),
      realpath(right).catch(() => right),
    ])
    return a === b
  }
  const sameLocation = async (eventLocation) =>
    !!eventLocation &&
    eventLocation.workspaceID === location.workspaceID &&
    await sameDirectory(eventLocation.directory, location.directory)
  const locationDirectoryFor = async (event, sessionID) => {
    if (event?.location) {
      return await sameLocation(event.location) ? event.location.directory : undefined
    }
    if (!sessionID) return undefined
    // Permission events in some V2 server builds omit Event.location. The public
    // Session.Info API carries the active location (not the project canonical root).
    try {
      const session = await context.session.get({ sessionID })
      // Session.Info exposes LocationPublicRef.directory. It does not expose the
      // project's canonical root; compare only this exact active location.
      const directory = session?.location?.directory
      return await sameDirectory(directory, location.directory) ? directory : undefined
    } catch {
      return undefined
    }
  }
  const cancel = (request) => {
    request.cancelled = true
    request.controller.abort()
  }
  const cancelSession = (sessionID) => {
    for (const [key, request] of pending) {
      if (request.sessionID === sessionID) {
        cancel(request)
        pending.delete(key)
      }
    }
  }
  const onEvent = async (event) => {
    if (disposed) return
    if (event.type === "permission.asked") {
      const data = event.data
      if (!data?.sessionID || !data?.id) return
      const key = `${data.sessionID}:${data.id}`
      if (pending.has(key) || resolving.has(key)) return
      resolving.add(key)
      const directory = await locationDirectoryFor(event, data.sessionID)
      resolving.delete(key)
      if (disposed || !directory) return
      const payload = safePayload(event)
      // A card without complete, accurately displayable context must not be actionable.
      if (!payload) return
      if (pending.has(key)) return
      const request = {
        sessionID: data.sessionID,
        requestID: data.id,
        directory,
        cancelled: false,
        answering: false,
        controller: new AbortController(),
      }
      pending.set(key, request)
      Promise.resolve()
        .then(() => sendHeld(config, payload, timeoutMs, request.controller.signal))
        .then(async (decision) => {
          if (!decision || disposed || request.cancelled || pending.get(key) !== request) return
          request.answering = true
          try {
            await context.permission.reply({
              sessionID: request.sessionID,
              requestID: request.requestID,
              decision: decision === "allow" ? "once" : "reject",
            }, {
              headers: { "x-opencode-directory": encodeURIComponent(request.directory) },
            })
          } catch { /* The native permission UI may have won the race. */ }
        })
        .catch(() => {})
        .finally(() => { if (pending.get(key) === request) pending.delete(key) })
      return
    }

    if (event.type === "permission.replied") {
      const data = event.data
      if (!data?.sessionID || !data?.requestID) return
      if (!await locationDirectoryFor(event, data.sessionID)) return
      const key = `${data.sessionID}:${data.requestID}`
      const request = pending.get(key)
      if (request && !request.answering) {
        cancel(request)
        pending.delete(key)
      }
      // This matching request key dismisses only the card answered in the native UI.
      void Promise.resolve(sendStatus(config, {
        hook_event_name: "permission.replied",
        session_id: data.sessionID.slice(0, 200),
        request_id: data.requestID.slice(0, 200),
      }, 8000)).catch(() => {})
      return
    }

    if (!OUTCOMES.has(event.type)) return
    const sessionID = event.data?.sessionID
    if (!sessionID) return
    if (!await locationDirectoryFor(event, sessionID)) return
    cancelSession(sessionID)
    if (event.type === "session.deleted" || event.type === "session.execution.interrupted") return
    void Promise.resolve(sendStatus(config, {
      hook_event_name: event.type,
      session_id: sessionID.slice(0, 200),
    }, 8000)).catch(() => {})
  }
  const dispose = () => {
    disposed = true
    for (const request of pending.values()) cancel(request)
    pending.clear()
  }
  return { onEvent, dispose, pending }
}
