import { PageBody, PageHeader } from "@/components/page-header"
import { AiGuide } from "../api-keys/api-docs"

export default function AiPage() {
  return (
    <>
      <PageHeader title="AI (MCP)" />
      <PageBody>
        <AiGuide />
      </PageBody>
    </>
  )
}
