import { SHELL_LAYOUT } from "@agentforge/core/product-modes";
import { useSearchParams } from "@/lib/nav";
import { AgentChatPane } from "@/components/agent-chat-pane";
import { ChatSession } from "@/components/chat-session";

export function ChatPage() {
  const params = useSearchParams();
  const thread = params.get("thread") ?? undefined;
  if (SHELL_LAYOUT === "chat-first") {
    // Every unified agent, including legacy `tb-*` rows and mode shorthand, uses the same pane.
    return <AgentChatPane agentHandle={params.get("agent")} threadId={thread} />;
  }
  // Every Chat session lives in the left rail since 2026-09-17, so the pane owns the whole width.
  return (
    <div className="flex h-full min-h-0 overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <ChatSession initialThreadId={thread} />
      </div>
    </div>
  );
}
