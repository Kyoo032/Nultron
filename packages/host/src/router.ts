import { ApiError, isServerMode } from "@agentforge/core";
// Phase 4: installs the hosted tenant-state backend as an import side effect. It lives here, on the
// one module every request goes through, rather than under `settings-store.ts`, because importing
// `@agentforge/db` opens the database and `settings-store.ts` is reached from unit tests that have
// no database. Without it server mode refuses to read or write a tenant's settings at all.
import "./tenant-state-db";
// Phase 5 lane B: installs the entitlement backend the same way and for the same reason — the
// allowance check sits inside `requireGatewayAllowed`, which every gateway route calls, and with
// no connection installed server mode refuses rather than letting a call through uncounted.
import "./entitlement-db";
// Phase 6: installs the storage accounting backend the same way. The per-tenant quota is checked
// on the upload path against `tenant_storage`, and with no connection installed the accounting
// refuses rather than quietly not counting — a quota that stops counting is not a quota.
import "./tenant-storage-db";
// Phase 8: installs the connection the readiness route reads. Same seam, same reason; without it
// the database check reports "did not answer" rather than a silent ok.
import "./health-db";
// 2026-11-11: installs the sink the generation tools report real calls to, so a model a key was refused
// stops being offered (`model-availability.ts`). Importing it is the install; it holds no connection.
import "./model-availability";
// F2: installs the audit-event sink's database writer — the same import-is-install seam; without
// it `reportAuditEvent` is a no-op and the desk has no activity log.
import "./audit/install";
// F6 (B6+B2): installs the per-agent allowlist lookup and the judge's usage sink —
// import-is-install, same seam as the audit writer.
import "./agent-tool-allowlist";
import { hostAuthRoutes, hostPortalCheck, hostSessionStore, isSessionExemptPath, requireSessionFor } from "./auth";
import type { PortalSessionCheck, SessionStore } from "./auth";
import { jsonError, jsonOk } from "./errors";
import { assertNoRouteConflicts } from "./route-conflicts";
import { sessionLocale } from "./locale-boot";
import { withLogContext } from "./log";
import { withRequestLocale } from "./run-context";
import { withAssignedGatewayEndpoint } from "./gateway-endpoint-scope";
import { withRequestSession } from "./tenant-scope";
import { clearedWorkspaceCookie } from "./workspace";
import { API_KEY_FORBIDDEN_ROUTES, isApiKeyActor, roleDenied, routeGate } from "./role-policy";
import { getTenant } from "./tenant";
import {
  handleGetAgent,
  handleGetAgentCapabilities,
  handleGetAgentThreads,
  handleGetWorkspaceAgents,
  handlePostAgentGenerateDefaults,
  handlePostAgentProductModes,
  handlePostAgentPublish,
  handlePostAgentShare,
  handlePostAgentSoul,
  handlePostAgentTools,
  handlePostWorkspaceAgents,
} from "./handlers/agents";
import {
  handleCreateUnifiedAgent,
  handleDeleteUnifiedAgent,
  handleInstallUnifiedAgents,
  handleListUnifiedAgents,
  handlePatchUnifiedAgent,
  handleProposeUnifiedAgents,
} from "./handlers/unified-agents";
import {
  handleDeleteArtifact,
  handleGetArtifact,
  handleGetArtifactFile,
  handleGetArtifacts,
} from "./handlers/artifacts";
import { DESK_FILE_ROUTES } from "./desk-files/routes";
import {
  handleGetApiKeys,
  handlePostApiKeyRevoke,
  handlePostApiKeyRotate,
  handlePostApiKeys,
} from "./handlers/api-keys";
import { dispatchPublicApi, isPublicApiPath } from "./public-api/routes";
import { FOLDER_ROUTES } from "./folder-root";
import {
  handleDeleteConversation,
  handleDeleteWhatsApp,
  handleGetConversation,
  handleGetConversations,
  handleGetCustomersSummary,
  handleGetWhatsApp,
  handlePostConversationRead,
  handlePostConversationReply,
  handlePostConversationState,
  handlePostWhatsApp,
} from "./handlers/customers";
import { handleWhatsAppWebhookGet, handleWhatsAppWebhookPost } from "./inbox/webhook";
import { WHATSAPP_WEBHOOK_PATH } from "./inbox/webhook-path";
import { EMAIL_WEBHOOK_PATH } from "./channels/email/path";
import { handleEmailWebhook } from "./channels/email/inbound";
import { emailStore } from "./channels/email/db";
import {
  handleAddEmailAllowlist,
  handleCreateEmailChannel,
  handleDeleteEmailChannel,
  handleListEmailAllowlist,
  handleListEmailChannels,
  handleRemoveEmailAllowlist,
} from "./channels/email/routes";
import {
  handleDeleteChannel,
  handleDeleteTelegramBot,
  handleGetChannel,
  handleGetChannelMessages,
  handleGetChannels,
  handleGetTelegramBot,
  handlePostChannelSend,
  handlePostChannels,
  handlePostTelegramBot,
  handlePostTelegramPoll,
} from "./handlers/channels";
import {
  handleGetBillingPlan,
  handleGetBillingPlans,
  handlePostBillingTopUp,
  handlePostBillingWebhook,
} from "./handlers/billing";
import { handleGetChat } from "./handlers/chat";
import { handleGetVirtualAgents } from "./handlers/virtual-agents";
import { handleGetTeam, handlePostTeamHire, handlePostTeamPropose, handlePostTeamRelease } from "./handlers/team";
import { handlePostChatDocument } from "./chat-documents/handler";
import { handlePostChatDocumentSave } from "./chat-documents/save-handler";
import { handleGetHealth } from "./handlers/health";
import { handleGetComponents, handlePostComponentInstallStream } from "./handlers/components";
import { handleDeleteDataset, handleGetDataset, handleGetDatasets, handlePostDatasets } from "./handlers/datasets";
import {
  handleGetEditDoctor,
  handleGetEditEvents,
  handleGetEditExportFile,
  handleGetEditJob,
  handleGetEditMetrics,
  handleGetEditProject,
  handleGetEditProjects,
  handlePostEditAgent,
  handlePostEditExport,
  handlePostEditGenerate,
  handlePostEditImport,
  handlePostEditJobCancel,
  handlePostEditJobs,
  handlePostEditKeep,
  handlePostEditOps,
  handlePostEditParity,
  handlePostEditProjects,
  handlePostEditUndo,
  handlePostEditUnplacedDiscard,
  handlePostEditUnplacedPlace,
} from "./handlers/edit";
import { handlePostEnhancePrompt } from "./handlers/enhance-prompt";
import {
  handlePostFinance,
  handlePostFinanceDocx,
  handlePostFinanceParse,
  handlePostFinanceRegen,
  handlePostFinanceStream,
} from "./handlers/finance";
import { handlePostFinanceAuto } from "./handlers/finance-auto";
import { handlePostFinanceExport } from "./handlers/finance-export";
import { handlePostFinanceImport } from "./handlers/finance-import";
import {
  handlePostMarket,
  handlePostMarketBoard,
  handlePostMarketDocx,
  handlePostMarketRegen,
  handlePostMarketStream,
} from "./handlers/market";
import {
  handleGetImages,
  handleGetMusic,
  handleGetVideos,
  handlePostData,
  handlePostDataStream,
  handlePostDocuments,
  handlePostDocumentsDocx,
  handlePostDocumentsRegen,
  handlePostImages,
  handlePostPresentations,
  handlePostPresentationsPptx,
  handlePostPresentationsStream,
  handlePostPresentationsRegen,
  handlePostResearch,
  handlePostResearchStream,
  handlePostMusic,
  handlePostMusicLyrics,
  handlePostVideos,
} from "./handlers/jobs";
import { handlePostDocumentsCheck } from "./handlers/documents-check";
import { handleGetPresentationDecks, handlePostPresentationDeck } from "./handlers/presentation-decks";
import {
  handleGetOpenSlideDecks,
  handlePostOpenSlide,
  handlePostOpenSlideDeck,
  handlePostOpenSlideStream,
  handlePostOpenSlidePptx,
} from "./handlers/open-slide";
import {
  handlePostEducationBook,
  handlePostEducationExam,
  handlePostEducationLesson,
  handlePostEducationPresenter,
} from "./handlers/education";
import {
  handleDeleteKnowledgeMemory,
  handleDeleteKnowledgeSource,
  handleGetKnowledge,
  handleGetKnowledgeContext,
  handleGetKnowledgeGraph,
  handlePostKnowledgeMap,
  handlePostKnowledgeMemory,
  handlePostKnowledgeReindex,
  handlePostKnowledgeSource,
  handlePostKnowledgeSourceReindex,
  handlePostKnowledgeSourceUrl,
  handlePostKnowledgeVerify,
  handlePutKnowledgeModels,
  handlePutKnowledgeSoul,
  handlePutKnowledgeBackend,
  handlePostKnowledgeBackendReindex,
} from "./handlers/knowledge";
import {
  handleDeleteLegalMatter,
  handleDeleteLegalMatterFile,
  handleGetLegalMatter,
  handleGetLegalMatters,
  handleGetLegalPlaybooks,
  handleGetLegalRun,
  handlePatchLegalMatter,
  handlePostLegalMatterFile,
  handlePostLegalMatters,
  handlePostLegalRunStream,
} from "./handlers/legal";
import {
  handleGetLegalAsks,
  handleGetLegalExtract,
  handlePostLegalAskStream,
  handlePostLegalExtractComments,
  handlePostLegalExtractStream,
  handlePutLegalExtractEdits,
} from "./handlers/legal-extract";
import { handleDeleteMedia, handleGetMediaFile, handlePostMedia } from "./handlers/media";
import {
  handlePostMeetingTranscriptFile,
  handlePostMeetingTranslateStream,
  handlePutMeetingMinutesEdit,
} from "./handlers/meeting-extra";
import {
  handleDeleteMeeting,
  handleGetMeeting,
  handleGetMeetings,
  handlePostMeetingMinutes,
  handlePostMeetingRecording,
  handlePostMeetingRunStream,
  handlePostMeetingTranscribe,
  handlePostMeetingTranscript,
  handlePostMeetings,
} from "./handlers/meetings";
import {
  handleGetContext,
  handleGetOrganizations,
  handleGetTemplates,
  handleGetTools,
  handlePing,
} from "./handlers/misc";
import { handleGetModels, handlePostModels } from "./handlers/models";
import {
  handleGetSettingsMfa,
  handlePostSettingsMfaCancel,
  handlePostSettingsMfaConfirm,
  handlePostSettingsMfaDisable,
  handlePostSettingsMfaSetup,
} from "./handlers/mfa";
import { handleRun } from "./handlers/runs";
import { handlePostGuide } from "./handlers/guide";
import { handlePostKeyLater } from "./handlers/key-later";
import { handleGetAuditEvents, handleGetAuditExport, handleGetPortalAuthActivity, handlePostAuditVerify } from "./handlers/audit";
import {
  handleApplyLocale,
  handleCancelReset,
  handleGatewayCheck,
  handleGatewayRollback,
  handleGetSettings,
  handlePostSettings,
  handlePutSettingsPolicy,
  handleResetApp,
  handleSendActionStepUpCode,
} from "./handlers/settings";
import {
  handleDeleteThread,
  handleGetThread,
  handleGetThreads,
  handleGetThreadSubagents,
  handlePostThreads,
} from "./handlers/threads";
import { handlePostVoiceSession, handlePostVoiceSessionEnd } from "./handlers/voice";
import {
  handleDeleteMcpConnector,
  handleGetMcpConnectors,
  handlePostMcpConnector,
  handlePostMcpConnectorTest,
} from "./handlers/mcp";
import "./data-sources/install";
import {
  handleDeleteDataSourceCredentials,
  handleGetDataSources,
  handlePostDataSourceDisable,
  handlePostDataSourceSync,
  handlePostDataSourceTest,
  handlePostDataSources,
} from "./handlers/data-sources";
import { handleGetUsage } from "./handlers/usage";
import { handleGetStorageUsage } from "./handlers/storage";
import { handleGetVideoExampleFile, handleGetVideoExamples } from "./handlers/video-examples";
import {
  handleDeleteWorkspace,
  handleGetWorkspaces,
  handlePatchWorkspace,
  handlePostWorkspaces,
  handleSelectWorkspace,
} from "./handlers/workspaces";
import type { HostHandler, HostRequest, HostResult, HostSession } from "./types";

type Route = {
  method: string;
  /** The literal registration, `:params` and all. Kept so the table can be read back — see below. */
  path: string;
  pattern: RegExp;
  keys: string[];
  handler: HostHandler;
};

function compile(method: string, path: string, handler: HostHandler): Route {
  const keys: string[] = [];
  const source = path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
    keys.push(key);
    return "([^/]+)";
  });
  return { method, path, pattern: new RegExp(`^${source}$`), keys, handler };
}

/** One route as the table declared it, with no handler attached. */
export type RouteRegistration = {
  readonly method: string;
  readonly path: string;
  /** The `:param` names in declaration order; empty for a route that takes none. */
  readonly keys: readonly string[];
};

/**
 * The route table, readable.
 *
 * Phase 3 lane E: `./tenancy-harness.test.ts` re-derives its list of by-id routes from here rather
 * than from a hand-kept copy, so a by-id route added without a tenancy test fails the harness's
 * completeness assertion instead of shipping unnoticed. Nothing in the running app calls this and
 * it hands out no handlers — a caller can read what is registered, never invoke it out of band.
 */
export function routeRegistrations(): readonly RouteRegistration[] {
  return routes.map((route) => ({ method: route.method, path: route.path, keys: [...route.keys] }));
}

/** True when a route's path carries at least one `:param` — the by-id surface lane E must cover. */
export function isByIdRoute(route: RouteRegistration): boolean {
  return route.keys.length > 0;
}

const routes: Route[] = [
  compile("GET", "/api/v1/ping", () => handlePing()),
  // Phase 2, hosted only: the browser session. Exempt from the session gate below, by definition.
  // Phase 9 adds the first hop: `/auth/start` mints the login `state` and hands back the portal's
  // authorize URL. It sits under the same prefix, so it is session-exempt and in the tight auth
  // rate bucket (`rate-limit.ts` AUTH_PATH_PREFIX) without either of them naming it.
  compile("GET", "/api/v1/auth/start", (req) => hostAuthRoutes().handleStart(req)),
  compile("POST", "/api/v1/auth/login", (req) => hostAuthRoutes().handleLogin(req)),
  compile("POST", "/api/v1/auth/logout", (req) => hostAuthRoutes().handleLogout(req)),
  compile("GET", "/api/v1/auth/session", (req) => hostAuthRoutes().handleSession(req)),
  compile("POST", "/api/v1/auth/refresh", (req) => hostAuthRoutes().handleRefresh(req)),
  compile("GET", "/api/v1/edit/doctor", handleGetEditDoctor),
  compile("GET", "/api/v1/edit/metrics", handleGetEditMetrics),
  compile("GET", "/api/v1/edit/projects", handleGetEditProjects),
  compile("POST", "/api/v1/edit/projects", handlePostEditProjects),
  compile("GET", "/api/v1/edit/projects/:projectId", handleGetEditProject),
  compile("POST", "/api/v1/edit/projects/:projectId/ops", handlePostEditOps),
  compile("POST", "/api/v1/edit/projects/:projectId/undo", handlePostEditUndo),
  compile("POST", "/api/v1/edit/projects/:projectId/cards/:cardId/keep", handlePostEditKeep),
  compile("POST", "/api/v1/edit/projects/:projectId/import", handlePostEditImport),
  compile("POST", "/api/v1/edit/projects/:projectId/generate", handlePostEditGenerate),
  compile("POST", "/api/v1/edit/projects/:projectId/agent", handlePostEditAgent),
  compile("GET", "/api/v1/edit/projects/:projectId/events", handleGetEditEvents),
  compile("POST", "/api/v1/edit/projects/:projectId/jobs", handlePostEditJobs),
  compile("GET", "/api/v1/edit/projects/:projectId/jobs/:jobId", handleGetEditJob),
  compile("POST", "/api/v1/edit/projects/:projectId/jobs/:jobId/cancel", handlePostEditJobCancel),
  compile("POST", "/api/v1/edit/projects/:projectId/export", handlePostEditExport),
  compile("GET", "/api/v1/edit/projects/:projectId/export/:jobId/file", handleGetEditExportFile),
  compile("POST", "/api/v1/edit/projects/:projectId/unplaced/:itemId/place", handlePostEditUnplacedPlace),
  compile("POST", "/api/v1/edit/projects/:projectId/unplaced/:itemId/discard", handlePostEditUnplacedDiscard),
  compile("POST", "/api/v1/edit/projects/:projectId/parity", handlePostEditParity),
  compile("GET", "/api/v1/settings", handleGetSettings),
  compile("POST", "/api/v1/settings", handlePostSettings),
  compile("POST", "/api/v1/settings/step-up/send", handleSendActionStepUpCode),
  compile("GET", "/api/v1/settings/mfa", handleGetSettingsMfa),
  compile("POST", "/api/v1/settings/mfa/setup", handlePostSettingsMfaSetup),
  compile("POST", "/api/v1/settings/mfa/confirm", handlePostSettingsMfaConfirm),
  compile("POST", "/api/v1/settings/mfa/disable", handlePostSettingsMfaDisable),
  compile("POST", "/api/v1/settings/mfa/cancel", handlePostSettingsMfaCancel),
  // SEC-03: dedicated owner-only security & spend policy endpoint (refuses apikey-*).
  compile("PUT", "/api/v1/settings/policy", handlePutSettingsPolicy),
  // F5a: desk API-key management. Owner/Admin only — see role-policy.ts ADMINISTER_ROUTES.
  compile("GET", "/api/v1/api-keys", handleGetApiKeys),
  compile("POST", "/api/v1/api-keys", handlePostApiKeys),
  compile("POST", "/api/v1/api-keys/:id/revoke", handlePostApiKeyRevoke),
  compile("POST", "/api/v1/api-keys/:id/rotate", handlePostApiKeyRotate),
  compile("POST", "/api/v1/settings/apply-locale", handleApplyLocale),
  compile("POST", "/api/v1/settings/gateway/check", handleGatewayCheck),
  // SEC-02: restore retained previous gateway key within 7-day window (administer, refuses apikey-*).
  compile("POST", "/api/v1/settings/gateway/rollback", handleGatewayRollback),
  compile("POST", "/api/v1/settings/guide", handlePostGuide),
  // Enterprise only: 404 off server mode. A preference about the screen, never a gate decision.
  compile("POST", "/api/v1/settings/key-later", handlePostKeyLater),
  compile("POST", "/api/v1/settings/reset", handleResetApp),
  compile("DELETE", "/api/v1/settings/reset", handleCancelReset),
  compile("GET", "/api/v1/usage", handleGetUsage),
  // F2 Activity Log: metadata only, `canAudit` in role-policy (owner or auditor). There is no edit
  // or delete route and never will be — the SQLite triggers refuse both at the storage layer.
  compile("GET", "/api/v1/audit/events", handleGetAuditEvents),
  compile("GET", "/api/v1/audit/portal-auth", handleGetPortalAuthActivity),
  compile("POST", "/api/v1/audit/verify", handlePostAuditVerify),
  compile("GET", "/api/v1/audit/export", handleGetAuditExport),
  // Phase 6: what this tenant is holding and what it is allowed to hold.
  compile("GET", "/api/v1/storage/usage", handleGetStorageUsage),
  // Phase 8, readiness. Session-gated like everything else under /api; the UNAUTHENTICATED
  // liveness probe is `GET /healthz`, which never reaches this table because `dispatch` only
  // serves `/api` — see handlers/health.ts and http-adapter.ts.
  compile("GET", "/api/v1/health", handleGetHealth),
  // Phase 5 lane B, hosted only. The webhook is exempt from the session gate below and from the
  // CSRF rule in `http-adapter.ts`, and authenticates on a shared secret instead — no browser
  // calls it. The other two ARE session-gated and are deliberately NOT behind
  // `requireGatewayAllowed()`: a tenant the plan has blocked must still be able to read why and
  // pay, or the block is a dead end (decision doc §3(b)).
  compile("POST", "/api/v1/billing/webhook", handlePostBillingWebhook),
  compile("GET", "/api/v1/billing/plan", handleGetBillingPlan),
  // Phase 9: the plan catalog plus this tenant's current tier. Session-gated in server mode like
  // its neighbour, off the gateway gate for the same reason, and answered off server mode too so a
  // desk can render the pricing page.
  compile("GET", "/api/v1/billing/plans", handleGetBillingPlans),
  compile("POST", "/api/v1/billing/top-up", handlePostBillingTopUp),
  // Deliberately NOT behind `requireGatewayAllowed()`: a component installs during onboarding,
  // before a key exists, and never touches the gateway. See handlers/components.ts.
  compile("GET", "/api/v1/components", handleGetComponents),
  compile("POST", "/api/v1/components/install/stream", handlePostComponentInstallStream),
  compile("GET", "/api/v1/chat", handleGetChat),
  // Tester code: the desk's virtual agents. Reads the desk and its agent rows; no gateway call.
  compile("GET", "/api/v1/virtual-agents", handleGetVirtualAgents),
  // Tester code: the team `delegate` may ask — hired modes plus the desk's team bots.
  compile("GET", "/api/v1/team", handleGetTeam),
  compile("POST", "/api/v1/team/propose", handlePostTeamPropose),
  compile("POST", "/api/v1/team/hire", handlePostTeamHire),
  compile("POST", "/api/v1/team/release", handlePostTeamRelease),
  // One attached document, read on this machine. No gateway call, so no gate (maps/chat-documents.md).
  compile("POST", "/api/v1/chat/documents", handlePostChatDocument),
  compile("POST", "/api/v1/chat/documents/save", handlePostChatDocumentSave),
  compile("GET", "/api/v1/workspaces", handleGetWorkspaces),
  compile("POST", "/api/v1/workspaces", handlePostWorkspaces),
  compile("POST", "/api/v1/workspaces/:workspaceId/select", handleSelectWorkspace),
  compile("PATCH", "/api/v1/workspaces/:workspaceId", handlePatchWorkspace),
  compile("DELETE", "/api/v1/workspaces/:workspaceId", handleDeleteWorkspace),
  compile("GET", "/api/v1/workspaces/:workspaceId/agents", handleGetWorkspaceAgents),
  compile("POST", "/api/v1/workspaces/:workspaceId/agents", handlePostWorkspaceAgents),
  compile("GET", "/api/v1/threads", handleGetThreads),
  compile("POST", "/api/v1/threads", handlePostThreads),
  compile("GET", "/api/v1/threads/:threadId", handleGetThread),
  compile("GET", "/api/v1/threads/:threadId/subagents", handleGetThreadSubagents),
  compile("DELETE", "/api/v1/threads/:threadId", handleDeleteThread),
  compile("POST", "/api/v1/voice/sessions", handlePostVoiceSession),
  compile("POST", "/api/v1/voice/sessions/:id/end", handlePostVoiceSessionEnd),
  compile("GET", "/api/v1/mcp/connectors", handleGetMcpConnectors),
  compile("POST", "/api/v1/mcp/connectors/:connectorId", (req) => handlePostMcpConnector(req)),
  compile("DELETE", "/api/v1/mcp/connectors/:connectorId", handleDeleteMcpConnector),
  compile("POST", "/api/v1/mcp/connectors/:connectorId/test", (req) => handlePostMcpConnectorTest(req)),
  compile("GET", "/api/v1/data-sources", handleGetDataSources),
  compile("POST", "/api/v1/data-sources", handlePostDataSources),
  compile("POST", "/api/v1/data-sources/:id/test", handlePostDataSourceTest),
  compile("POST", "/api/v1/data-sources/:id/sync", handlePostDataSourceSync),
  compile("POST", "/api/v1/data-sources/:id/disable", handlePostDataSourceDisable),
  compile("DELETE", "/api/v1/data-sources/:id/credentials", handleDeleteDataSourceCredentials),
  compile("POST", "/api/v1/threads/:threadId/runs/text", (req) => handleRun(req, "text")),
  compile("POST", "/api/v1/threads/:threadId/runs/image", (req) => handleRun(req, "image")),
  compile("POST", "/api/v1/threads/:threadId/runs/video", (req) => handleRun(req, "video")),
  compile("GET", "/api/v1/models", handleGetModels),
  compile("POST", "/api/v1/models", handlePostModels),
  compile("POST", "/api/v1/media", handlePostMedia),
  compile("GET", "/api/v1/media/:mediaId/file", handleGetMediaFile),
  // Phase 8: the door out of a full account. Deliberately NOT behind `requireGatewayAllowed()` —
  // a tenant the plan or the quota has blocked must still be able to free space, or the block is
  // a dead end in exactly the case it exists for. See handlers/media.ts.
  compile("DELETE", "/api/v1/media/:mediaId", handleDeleteMedia),
  compile("GET", "/api/v1/images", handleGetImages),
  compile("POST", "/api/v1/images", handlePostImages),
  compile("GET", "/api/v1/videos", handleGetVideos),
  compile("POST", "/api/v1/videos", handlePostVideos),
  compile("GET", "/api/v1/videos/examples", handleGetVideoExamples),
  compile("GET", "/api/v1/videos/examples/:name/file", handleGetVideoExampleFile),
  compile("GET", "/api/v1/music", handleGetMusic),
  compile("POST", "/api/v1/music", handlePostMusic),
  compile("POST", "/api/v1/music/lyrics", handlePostMusicLyrics),
  compile("POST", "/api/v1/documents", handlePostDocuments),
  compile("POST", "/api/v1/documents/regenerate", handlePostDocumentsRegen),
  compile("POST", "/api/v1/documents/docx", handlePostDocumentsDocx),
  compile("POST", "/api/v1/documents/check", handlePostDocumentsCheck),
  compile("POST", "/api/v1/presentations", handlePostPresentations),
  compile("POST", "/api/v1/presentations/stream", handlePostPresentationsStream),
  compile("POST", "/api/v1/presentations/regenerate", handlePostPresentationsRegen),
  compile("POST", "/api/v1/presentations/pptx", handlePostPresentationsPptx),
  compile("POST", "/api/v1/presentations/open-slide", handlePostOpenSlide),
  compile("POST", "/api/v1/presentations/open-slide/stream", handlePostOpenSlideStream),
  compile("POST", "/api/v1/presentations/open-slide/pptx", handlePostOpenSlidePptx),
  compile("GET", "/api/v1/presentations/open-slide/decks", handleGetOpenSlideDecks),
  compile("POST", "/api/v1/presentations/open-slide/decks", handlePostOpenSlideDeck),
  compile("GET", "/api/v1/presentations/decks", handleGetPresentationDecks),
  compile("POST", "/api/v1/presentations/decks", handlePostPresentationDeck),
  compile("POST", "/api/v1/education/lesson", handlePostEducationLesson),
  compile("POST", "/api/v1/education/exam", handlePostEducationExam),
  compile("POST", "/api/v1/education/book", handlePostEducationBook),
  compile("POST", "/api/v1/education/presenter", handlePostEducationPresenter),
  compile("POST", "/api/v1/research", handlePostResearch),
  compile("POST", "/api/v1/research/stream", handlePostResearchStream),
  compile("POST", "/api/v1/finance", handlePostFinance),
  compile("POST", "/api/v1/finance/stream", handlePostFinanceStream),
  compile("POST", "/api/v1/finance/parse", handlePostFinanceParse),
  compile("POST", "/api/v1/finance/regenerate", handlePostFinanceRegen),
  compile("POST", "/api/v1/finance/docx", handlePostFinanceDocx),
  compile("POST", "/api/v1/finance/export", handlePostFinanceExport),
  compile("POST", "/api/v1/finance/import", handlePostFinanceImport),
  // Doc flow (docs/internal/doc-flow-plan.md): code only, so NOT behind the gateway gate, like
  // `/finance/import`. The paid write-up is the existing `/finance/stream`, behind a Run press.
  compile("POST", "/api/v1/finance/auto", handlePostFinanceAuto),
  compile("POST", "/api/v1/market", handlePostMarket),
  compile("POST", "/api/v1/market/board", handlePostMarketBoard),
  compile("POST", "/api/v1/market/stream", handlePostMarketStream),
  compile("POST", "/api/v1/market/regenerate", handlePostMarketRegen),
  compile("POST", "/api/v1/market/docx", handlePostMarketDocx),
  compile("POST", "/api/v1/data", handlePostData),
  compile("POST", "/api/v1/data/stream", handlePostDataStream),
  compile("GET", "/api/v1/datasets", handleGetDatasets),
  compile("POST", "/api/v1/datasets", handlePostDatasets),
  compile("GET", "/api/v1/datasets/:datasetId", handleGetDataset),
  compile("DELETE", "/api/v1/datasets/:datasetId", handleDeleteDataset),
  // Channels (docs/internal/telegram-channels-plan.md). The two-segment `telegram/*` paths sit
  // above `:channelId` in the table, and cannot be shadowed by it either way: a route pattern
  // matches one path segment.
  compile("GET", "/api/v1/channels/telegram/bot", handleGetTelegramBot),
  compile("POST", "/api/v1/channels/telegram/bot", (req) => handlePostTelegramBot(req)),
  compile("DELETE", "/api/v1/channels/telegram/bot", handleDeleteTelegramBot),
  compile("POST", "/api/v1/channels/telegram/poll", (req) => handlePostTelegramPoll(req)),
  compile("GET", "/api/v1/channels", handleGetChannels),
  compile("POST", "/api/v1/channels", (req) => handlePostChannels(req)),
  // The customer inbox (docs/internal/whatsapp-omnichannel-plan.md). The webhook is the one route a
  // stranger can reach: it is exempt from the session gate and the CSRF rule (`UNGATED_GETS`,
  // `UNGATED_POSTS`, `CSRF_EXEMPT_PATHS`) and authenticates by Meta's signature instead. It is a
  // literal path, listed before the `:channelId` routes so `whatsapp` is never read as a channel id.
  compile("GET", WHATSAPP_WEBHOOK_PATH, async (req) => handleWhatsAppWebhookGet(req)),
  compile("POST", WHATSAPP_WEBHOOK_PATH, (req) => handleWhatsAppWebhookPost(req)),
  // The email channel (F5b): one webhook a stranger can POST to, held to the provider's signature
  // instead of the session gate — the same contract as WhatsApp's above. Session routes manage the
  // channel and its allowlist; the literal `email/*` paths sit above `:channelId` so `email` is
  // never read as a channel id.
  compile("POST", EMAIL_WEBHOOK_PATH, (req) => handleEmailWebhook(req, { store: emailStore() })),
  compile("GET", "/api/v1/channels/email", handleListEmailChannels),
  compile("POST", "/api/v1/channels/email", handleCreateEmailChannel),
  compile("DELETE", "/api/v1/channels/email/:channelId", handleDeleteEmailChannel),
  compile("GET", "/api/v1/channels/email/:channelId/allowlist", handleListEmailAllowlist),
  compile("POST", "/api/v1/channels/email/:channelId/allowlist", handleAddEmailAllowlist),
  compile("DELETE", "/api/v1/channels/email/:channelId/allowlist/:entryId", handleRemoveEmailAllowlist),
  compile("GET", "/api/v1/channels/:channelId", handleGetChannel),
  compile("DELETE", "/api/v1/channels/:channelId", handleDeleteChannel),
  compile("GET", "/api/v1/channels/:channelId/messages", handleGetChannelMessages),
  compile("POST", "/api/v1/channels/:channelId/send", (req) => handlePostChannelSend(req)),
  compile("GET", "/api/v1/customers/whatsapp", (req) => handleGetWhatsApp(req)),
  compile("POST", "/api/v1/customers/whatsapp", (req) => handlePostWhatsApp(req)),
  compile("DELETE", "/api/v1/customers/whatsapp", (req) => handleDeleteWhatsApp(req)),
  compile("GET", "/api/v1/customers/summary", (req) => handleGetCustomersSummary(req)),
  compile("GET", "/api/v1/customers/conversations", (req) => handleGetConversations(req)),
  compile("GET", "/api/v1/customers/conversations/:conversationId", (req) => handleGetConversation(req)),
  compile("POST", "/api/v1/customers/conversations/:conversationId/read", (req) => handlePostConversationRead(req)),
  compile("POST", "/api/v1/customers/conversations/:conversationId/reply", (req) => handlePostConversationReply(req)),
  compile("POST", "/api/v1/customers/conversations/:conversationId/state", (req) => handlePostConversationState(req)),
  compile("DELETE", "/api/v1/customers/conversations/:conversationId", (req) => handleDeleteConversation(req)),
  compile("GET", "/api/v1/legal/playbooks", handleGetLegalPlaybooks),
  compile("GET", "/api/v1/legal/matters", handleGetLegalMatters),
  compile("POST", "/api/v1/legal/matters", handlePostLegalMatters),
  compile("GET", "/api/v1/legal/matters/:matterId", handleGetLegalMatter),
  compile("PATCH", "/api/v1/legal/matters/:matterId", handlePatchLegalMatter),
  compile("DELETE", "/api/v1/legal/matters/:matterId", handleDeleteLegalMatter),
  compile("POST", "/api/v1/legal/matters/:matterId/files", handlePostLegalMatterFile),
  compile("DELETE", "/api/v1/legal/matters/:matterId/files/:docId", handleDeleteLegalMatterFile),
  compile("POST", "/api/v1/legal/matters/:matterId/run/stream", handlePostLegalRunStream),
  compile("GET", "/api/v1/legal/matters/:matterId/runs/:runId", handleGetLegalRun),
  // Doc flow (docs/internal/doc-flow-plan.md sections 2 and 7a). Each looks the matter up in the
  // caller's own tenant first; only the two `/stream` presses are behind the gateway gate. The
  // edits and comments are the owner's own words about the extract, so they stay free.
  compile("POST", "/api/v1/legal/matters/:matterId/extract/stream", handlePostLegalExtractStream),
  compile("GET", "/api/v1/legal/matters/:matterId/extract", handleGetLegalExtract),
  compile("PUT", "/api/v1/legal/matters/:matterId/extract/edits", handlePutLegalExtractEdits),
  compile("POST", "/api/v1/legal/matters/:matterId/extract/comments", handlePostLegalExtractComments),
  compile("POST", "/api/v1/legal/matters/:matterId/ask/stream", handlePostLegalAskStream),
  compile("GET", "/api/v1/legal/matters/:matterId/asks", handleGetLegalAsks),
  compile("GET", "/api/v1/meetings", handleGetMeetings),
  compile("POST", "/api/v1/meetings", handlePostMeetings),
  compile("GET", "/api/v1/meetings/:meetingId", handleGetMeeting),
  compile("DELETE", "/api/v1/meetings/:meetingId", handleDeleteMeeting),
  compile("POST", "/api/v1/meetings/:meetingId/recording", handlePostMeetingRecording),
  compile("POST", "/api/v1/meetings/:meetingId/transcript", handlePostMeetingTranscript),
  compile("POST", "/api/v1/meetings/:meetingId/transcribe/stream", handlePostMeetingTranscribe),
  compile("POST", "/api/v1/meetings/:meetingId/minutes/stream", handlePostMeetingMinutes),
  compile("POST", "/api/v1/meetings/:meetingId/run/stream", handlePostMeetingRunStream),
  // Doc flow (docs/internal/doc-flow-plan.md section 4): translating is an opt-in press and gated;
  // a transcript file is read on the machine and is not.
  compile("POST", "/api/v1/meetings/:meetingId/translate/stream", handlePostMeetingTranslateStream),
  compile("POST", "/api/v1/meetings/:meetingId/transcript/file", handlePostMeetingTranscriptFile),
  compile("PUT", "/api/v1/meetings/:meetingId/minutes/edits", handlePutMeetingMinutesEdit),
  compile("POST", "/api/v1/prompts/enhance", handlePostEnhancePrompt),
  compile("GET", "/api/v1/artifacts", handleGetArtifacts),
  compile("GET", "/api/v1/artifacts/:artifactId", handleGetArtifact),
  compile("DELETE", "/api/v1/artifacts/:artifactId", handleDeleteArtifact),
  compile("GET", "/api/v1/artifacts/:artifactId/file", handleGetArtifactFile),
  ...DESK_FILE_ROUTES.map(([method, path, handler]) => compile(method, path, handler)),
  ...FOLDER_ROUTES.map(([method, path, handler]) => compile(method, path, handler)),
  compile("GET", "/api/v1/knowledge", handleGetKnowledge),
  compile("GET", "/api/v1/knowledge/context", handleGetKnowledgeContext),
  compile("GET", "/api/v1/knowledge/graph", handleGetKnowledgeGraph),
  compile("PUT", "/api/v1/knowledge/backend", handlePutKnowledgeBackend),
  compile("POST", "/api/v1/knowledge/backend/reindex", handlePostKnowledgeBackendReindex),
  compile("POST", "/api/v1/knowledge/verify", handlePostKnowledgeVerify),
  compile("PUT", "/api/v1/knowledge/models", handlePutKnowledgeModels),
  compile("POST", "/api/v1/knowledge/map", handlePostKnowledgeMap),
  compile("PUT", "/api/v1/knowledge/soul", handlePutKnowledgeSoul),
  compile("POST", "/api/v1/knowledge/memories", handlePostKnowledgeMemory),
  compile("DELETE", "/api/v1/knowledge/memories/:memoryId", handleDeleteKnowledgeMemory),
  compile("POST", "/api/v1/knowledge/sources", handlePostKnowledgeSource),
  compile("POST", "/api/v1/knowledge/sources/url", handlePostKnowledgeSourceUrl),
  compile("POST", "/api/v1/knowledge/sources/:sourceId/reindex", handlePostKnowledgeSourceReindex),
  compile("POST", "/api/v1/knowledge/reindex", handlePostKnowledgeReindex),
  compile("DELETE", "/api/v1/knowledge/sources/:sourceId", handleDeleteKnowledgeSource),
  compile("GET", "/api/v1/agents", handleListUnifiedAgents),
  compile("POST", "/api/v1/agents", handleCreateUnifiedAgent),
  compile("POST", "/api/v1/agents/propose", handleProposeUnifiedAgents),
  compile("POST", "/api/v1/agents/install", handleInstallUnifiedAgents),
  compile("PATCH", "/api/v1/agents/:agentId", handlePatchUnifiedAgent),
  compile("DELETE", "/api/v1/agents/:agentId", handleDeleteUnifiedAgent),
  compile("GET", "/api/v1/agents/:agentId", handleGetAgent),

  compile("GET", "/api/v1/agents/:agentId/capabilities", handleGetAgentCapabilities),
  compile("GET", "/api/v1/agents/:agentId/threads", handleGetAgentThreads),
  compile("POST", "/api/v1/agents/:agentId/tools", handlePostAgentTools),
  compile("POST", "/api/v1/agents/:agentId/soul", handlePostAgentSoul),
  compile("POST", "/api/v1/agents/:agentId/publish", handlePostAgentPublish),
  compile("POST", "/api/v1/agents/:agentId/share", handlePostAgentShare),
  compile("POST", "/api/v1/agents/:agentId/product-modes", handlePostAgentProductModes),
  compile("POST", "/api/v1/agents/:agentId/generate-defaults", handlePostAgentGenerateDefaults),
  compile("GET", "/api/v1/tools", handleGetTools),
  compile("GET", "/api/v1/context", handleGetContext),
  compile("GET", "/api/v1/templates", handleGetTemplates),
  compile("GET", "/api/v1/organizations", handleGetOrganizations),
];
assertNoRouteConflicts(routes, "host router");

const API_PREFIX = "/api/";

/**
 * Injected so a test never has to touch `process.env` or the real database
 * (docs/internal/web-security-spec.md row T1). Defaults are the hosted server's.
 */
export type DispatchOptions = {
  serverMode?: boolean;
  sessionStore?: SessionStore;
  now?: () => number;
  /** The portal re-check the gate runs on a due session (./auth/portal-check.ts). */
  portalCheck?: PortalSessionCheck;
};

type GateVerdict =
  | { readonly ok: true; readonly session?: HostSession }
  | { readonly ok: false; readonly result: HostResult };

/**
 * The hosted session gate: **every** `/api` call needs a verified session, whatever the method.
 * A read is not safe here — a GET returns settings, threads, artifact bytes and event streams — so
 * only `isSessionExemptPath` decides, never the method on its own.
 *
 * Verified means the host's own row AND the portal's word on it no older than ten minutes: a due
 * session is checked with the portal first, and a session the portal has ended is refused with the
 * portal's reason (./auth/portal-check.ts). An unanswered portal never refuses anybody.
 *
 * Off server mode this is never reached, so the desktop IPC path and webdev behave exactly as they
 * did before Phase 2: neither of them has a session to present.
 */
async function gate(
  request: HostRequest,
  method: string,
  path: string,
  options: DispatchOptions,
): Promise<GateVerdict> {
  if (!path.startsWith(API_PREFIX) || isSessionExemptPath(method, path)) {
    return { ok: true };
  }
  try {
    const store = options.sessionStore ?? hostSessionStore();
    const session = await requireSessionFor(request, {
      store,
      now: options.now,
      portalCheck: options.portalCheck ?? hostPortalCheck(),
    });
    // The bearer key for the assigned endpoint lives sealed on the row and is opened per request
    // (DFIND-155); only the MAC-verified endpoint above can reach this line, and the key opens only
    // as that endpoint's — so an endpoint rewritten in sqlite gets neither.
    // Bind the key to the endpoint this request uses: a rotation between the two reads never
    // pairs the session's (older) endpoint with the row's newer key.
    const gatewayEndpointKey = session.gatewayEndpoint
      ? await store.readEndpointKey(session.id, session.gatewayEndpoint)
      : null;
    const verifiedAt = options.now ? options.now() : Date.now();
    return {
      ok: true,
      session: {
        id: session.id,
        tenantId: session.tenantId,
        orgId: session.orgId,
        userId: session.userId,
        createdAt: session.createdAt,
        verifiedAt,
        ...(session.gatewayEndpoint
          ? { gatewayEndpoint: session.gatewayEndpoint, gatewayEndpointKey }
          : {}),
      } as HostSession,
    };
  } catch (error) {
    // Answered before the route table is consulted: an unauthenticated caller learns nothing about
    // which paths exist.
    return { ok: false, result: jsonError(error) };
  }
}

export async function dispatch(request: HostRequest, options: DispatchOptions = {}): Promise<HostResult> {
  const method = request.method.toUpperCase();
  const path = request.path.replace(/\/+$/, "") || "/";
  // Read per request, never once at module load: a process that is told it is a server after this
  // module was imported (and every test that stubs the variable) still gets the gate.
  const serverMode = options.serverMode ?? isServerMode();
  // F5a: `/api/public/v1/*` and `/v1/chat/completions` are bearer-key paths, resolved by
  // their own table BEFORE the session gate — a key never meets `requireSessionFor`, and
  // the gate never sees a service identity. Every other path keeps the gate's behaviour.
  if (isPublicApiPath(path)) {
    return dispatchPublicApi(request);
  }
  let session: HostSession | undefined;
  if (serverMode) {
    const verdict = await gate(request, method, path, options);
    if (!verdict.ok) {
      return verdict.result;
    }
    session = verdict.session;
  }
  for (const route of routes) {
    if (route.method !== method) {
      continue;
    }
    const match = route.pattern.exec(path);
    if (!match) {
      continue;
    }
    const params: Record<string, string> = { ...request.params };
    route.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1] ?? "");
    });
    // A new request object every time: the caller's own is never written to. `session` is dropped
    // first and only ever re-added from the gate above, so an invented one can never reach a
    // handler as identity.
    const { session: _invented, ...rest } = request;
    const scoped = session ? { ...rest, params, path, session } : { ...rest, params, path };
    if (!session) {
      return route.handler(scoped);
    }
    // The OPC role gate (./role-policy.ts): the membership role the portal's word resolves to is
    // checked against the route's class before the handler ever runs — an auditor's run or content
    // read, and a member's administer change, are refused here with one 403 shape. Fails closed
    // whenever a session exists and membership/tenant cannot be resolved.
    try {
      const routeKey = `${method} ${route.path}`;
      if (isApiKeyActor(session.userId) && API_KEY_FORBIDDEN_ROUTES.has(routeKey)) {
        return jsonError(new ApiError("forbidden", "API keys cannot access this route.", 403));
      }
      const denial = roleDenied((await getTenant({ session })).role, routeGate(method, route.path));
      if (denial) {
        return jsonError(new ApiError("forbidden", denial, 403));
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        return jsonError(error);
      }
      return jsonError(new ApiError("forbidden", "Unable to verify workspace membership.", 403));
    }
    // Phase 3 lane C: the verified session is the tenant, for this handler and for everything it
    // awaits. Lane E swept every host call site to `getTenant(request)`, so the session now reaches
    // `getTenant` on the request itself; the store stays as the backstop for a handler added later
    // that passes a bare workspace id (see ./tenant-scope.ts).
    //
    // Phase 3 lane E, security spec row L1: the same scope stamps the tenant id on every log line
    // written under this handler. The id is the *session's*, never the client's workspace cookie.
    //
    // And the same scope carries the person's own language (Phase 4), so `localeForRun()` answers
    // in it in every mode rather than only in Chat. Read lazily, from the session's tenant and user
    // only; off server mode nothing is set and the boot locale stands (./run-context.ts).
    const { tenantId, userId, gatewayEndpoint, gatewayEndpointKey } = session;
    const result = await withLogContext({ tenantId, route: route.path }, () =>
      withRequestSession(session, () =>
        withAssignedGatewayEndpoint(
          gatewayEndpoint ?? null,
          () =>
            withRequestLocale(
              // The browser's own language joins the person's stored choice, for someone who never chose
              // (`./locale-boot.ts`). Forwarded by the HTTP adapter on the hosted server only.
              () => sessionLocale({ tenantId, userId }, request.headers["accept-language"]),
              () => route.handler(scoped),
            ),
          // The issued key binds with its endpoint in one scope (DFIND-155).
          gatewayEndpointKey ?? null,
        ),
      ),
    );
    return clearStaleWorkspaceCookie(result);
  }
  return jsonOk({ error: { code: "not_found", message: "Not found" } }, 404);
}

/**
 * A `WORKSPACE_COOKIE` naming a desk the caller's tenant does not own answers 404 (spec §3d) — and
 * the cookie goes with it, so the next request resolves the session's home desk instead of 404ing
 * forever. Only the code `getTenant` throws for a foreign desk is matched, so a handler's own
 * "not found" (a thread, an artifact) never clears a desk selection.
 */
function clearStaleWorkspaceCookie(result: HostResult): HostResult {
  if (result.type !== "json" || result.status !== 404) {
    return result;
  }
  const envelope = (result.body as { error?: { code?: unknown } } | null | undefined)?.error;
  if (envelope?.code !== "workspace_not_found") {
    return result;
  }
  return { ...result, cookies: [...(result.cookies ?? []), clearedWorkspaceCookie()] };
}
