const INVITATION_ERROR_MESSAGE_KEYS = new Map<string, string>([
  ["ALREADY_MEMBER", "spaceSettings.invite.errors.alreadyMember"],
  ["INVITATION_ALREADY_PENDING", "spaceSettings.invite.errors.alreadyPending"],
  ["INVITATION_INVALID", "spaceSettings.invite.errors.invalid"],
  ["VALIDATION_ERROR", "spaceSettings.invite.errors.invalidInput"],
  [
    "PERSONAL_SPACE_SINGLE_USER_ONLY",
    "spaceSettings.invite.errors.personalSpaceOnly",
  ],
  ["RATE_LIMITED", "spaceSettings.invite.errors.rateLimited"],
  ["SESSION_INVALID", "spaceSettings.invite.errors.sessionExpired"],
  ["SPACE_NOT_FOUND", "spaceSettings.invite.errors.spaceNotFound"],
  ["SPACE_PERMISSION_DENIED", "spaceSettings.invite.errors.permissionDenied"],
  ["SPACE_OWNER_REQUIRED", "spaceSettings.owner.errors.SPACE_OWNER_REQUIRED"],
  ["SPACE_OWNER_PROTECTED", "spaceSettings.owner.errors.SPACE_OWNER_PROTECTED"],
  [
    "SPACE_OWNER_TRANSFER_REQUIRED",
    "spaceSettings.owner.errors.SPACE_OWNER_TRANSFER_REQUIRED",
  ],
  [
    "SPACE_OWNER_UNRESOLVED",
    "spaceSettings.owner.errors.SPACE_OWNER_UNRESOLVED",
  ],
  [
    "INVITATION_AUTHORITY_LOST",
    "spaceSettings.owner.errors.INVITATION_AUTHORITY_LOST",
  ],
  ["INVALID_OWNER_TARGET", "spaceSettings.owner.errors.INVALID_OWNER_TARGET"],
])

function embeddedResponseBody(message: string): unknown {
  const match = message.match(/-- (.+)$/)
  if (!match) return null
  try {
    return JSON.parse(match[1])
  } catch {
    return null
  }
}

function errorKeyCandidates(reason: unknown): unknown[] {
  if (typeof reason === "string") return [reason]
  if (!reason || typeof reason !== "object") return []

  const error = reason as {
    data?: unknown
    errorCode?: unknown
    message?: unknown
  }
  const candidates: unknown[] = [error.errorCode]
  const addBody = (body: unknown) => {
    if (!body || typeof body !== "object") return
    const response = body as {
      data?: unknown
      error_code?: unknown
      error_key?: unknown
      message?: unknown
    }
    candidates.push(response.message, response.error_key, response.error_code)
    if (response.data && typeof response.data === "object") {
      const data = response.data as {
        error_code?: unknown
        error_key?: unknown
      }
      candidates.push(data.error_key, data.error_code)
    }
  }

  addBody(error.data)
  if (typeof error.message === "string") {
    candidates.push(error.message)
    addBody(embeddedResponseBody(error.message))
  }
  return candidates
}

export function invitationErrorTranslationKey(
  reason: unknown,
  fallbackKey: string
): string {
  for (const candidate of errorKeyCandidates(reason)) {
    if (typeof candidate !== "string") continue
    const translationKey = INVITATION_ERROR_MESSAGE_KEYS.get(candidate)
    if (translationKey) return translationKey
  }
  return fallbackKey
}
