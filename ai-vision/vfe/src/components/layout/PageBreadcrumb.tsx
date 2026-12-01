import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { useAgent, type Agent } from "@/contexts/AgentContext"
import {
  resolveAgentDisplayName,
  resolveAgentInstanceDisplayName,
} from "@/agents/lib/agent-display"
import { isImageIcon } from "@/agents/lib/agentProducts"
import { cn } from "@/lib/utils"

type PageBreadcrumbProps = {
  pageTitle: string
  compact?: boolean
} & (
  | { agent: Agent | null; agentProduct?: never }
  | { agent?: never; agentProduct: string }
)

export function PageBreadcrumb({
  pageTitle,
  agent,
  agentProduct,
  compact = false,
}: PageBreadcrumbProps) {
  const { agentTypes } = useAgent()

  const product =
    agent?.agent_product || agent?.agent_name || agentProduct || ""
  const agentIcon =
    agentTypes.find((agentType) => agentType.agent_product === product)?.icon ??
    null
  const agentLabel = agent
    ? resolveAgentInstanceDisplayName(agent, agentTypes)
    : resolveAgentDisplayName(product, agentTypes)
  const wrapInstanceLabel = agent !== undefined && !compact

  return (
    <Breadcrumb
      className={wrapInstanceLabel ? "max-w-full min-w-0" : undefined}
    >
      <BreadcrumbList
        className={cn("min-h-8 text-base", compact && "flex-nowrap")}
      >
        <BreadcrumbItem>
          <BreadcrumbPage className="font-semibold">{pageTitle}</BreadcrumbPage>
        </BreadcrumbItem>
        <BreadcrumbSeparator
          className={compact ? "max-sm:hidden" : undefined}
        />
        <BreadcrumbItem
          className={cn(
            compact && "min-w-0 max-sm:hidden",
            wrapInstanceLabel && "max-w-full min-w-0"
          )}
        >
          <BreadcrumbPage
            className={cn(
              "flex items-center gap-1.5 font-normal text-muted-foreground",
              (compact || wrapInstanceLabel) && "min-w-0"
            )}
          >
            {isImageIcon(agentIcon) ? (
              <img
                src={agentIcon!}
                alt={agentLabel}
                className="size-4 shrink-0 rounded object-contain"
              />
            ) : agentIcon ? (
              // Catalog icons may be emoji glyphs (seeded catalogs), which an
              // <img> would render as a broken-image placeholder.
              <span className="text-sm leading-none">{agentIcon}</span>
            ) : null}
            {compact || wrapInstanceLabel ? (
              <span
                className={compact ? "truncate" : "min-w-0 wrap-anywhere"}
                title={compact ? agentLabel : undefined}
              >
                {agentLabel}
              </span>
            ) : (
              agentLabel
            )}
          </BreadcrumbPage>
        </BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  )
}
