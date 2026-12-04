export function isHermesRelayScope(
  attributes: Record<string, unknown> | undefined
): boolean {
  return (
    attributes?.["hermes.relay.schema_version"] === "hermes.relay.runtime.v1"
  )
}

export function stripHermesSkillsNotice(content: string): string {
  return content.replace(
    /(?:\r?\n\r?\n)?\[System: The skills available in this conversation changed after its system prompt was built\.(?: The skills listed in the system prompt are accurate again; earlier skill-change notes are superseded\.|\nNow available \(load with skill_view\(name\) when relevant, like the skills listed in the system prompt\):(?:\n {4}- [^\r\n]+)+(?:\nNo longer available: [^\r\n]*)?|\nNo longer available: [^\r\n]*)\]/g,
    ""
  )
}
