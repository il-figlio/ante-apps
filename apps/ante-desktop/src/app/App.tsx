import { chooseAnother, isRetiredHarness, retiredNotice } from "../features/sessions/model/retiredHarnesses";
import { chatIsGone } from "../features/sessions/model/unsentDrafts";
import { alsoGone } from "../features/sessions/model/deletedChats";
import {
  closingChatsConfirmed,
  unsentChats,
  unsentQuestion,
} from "../features/sessions/model/unsentChats";
import { askFirst } from "../platform/tauri/askFirst";
import { createPhoneCommandHandler } from "./phone/phoneCommandHandler";
import { delegatedApprovals } from "../features/sessions/model/delegatedApprovals";
import { fleetLaunchFailure } from "../features/parallel/model/fleetLaunch";
import { groupRunsEnabled, groupRunsUnavailable, previewSteering } from "../features/parallel/model/groupRuns";
import { continuedTask, missingText, proposalResend, submissionDelegate, submissionIntent, type Resend } from "../features/sessions/model/turnIntent";
import { canContinueFromSaved, continueFromSaved } from "../features/sessions/model/continueFromSaved";
import {
  hasSavedConversation,
  ResumeStateMissingError,
  withSavedContextOffer,
} from "../integrations/harness/core/resumeState";
import { PreviewDock } from "../features/preview/ui/PreviewDock";
import { PluginPanelDock } from "../features/plugins/ui/PluginPanelDock";
import { FreezeRecoveryNotice } from "../features/preview/ui/FreezeRecoveryNotice";
import { DiagnosticsMenuHost } from "../features/diagnostics";
import { AgentAppConfirmDialog } from "../features/agent-app/ui/AgentAppConfirmDialog";
import { ProjectFilesDialog } from "../features/agent-app/ui/ProjectFilesDialog";
import { listProjectFilesOnce } from "../integrations/harness/core/projectFiles";
import { openPluginPanel } from "../features/plugins/model/plugins";
import { useLaunchedSessionViews } from "../features/antes/hooks/useLaunchedSessionViews";
import { anteDocumentCards } from "../features/antes/model/anteDocuments";
import { launcherOf } from "../features/sessions/model/sessionLineage";
import {
  revealLaunchCard,
  type SessionLauncherLink,
} from "../features/sessions/ui/SessionLauncherChip";
import { sessionPreview } from "../features/preview/model/agentPreviewOutputs";
import { requestPreview } from "../features/preview/model/previewStore";
import { usePluginRuntime } from "../features/plugins/model/usePluginRuntime";
import {
  applyAppViewIntent,
  type AppViewIntent,
} from "../features/workspace/model/appViewMenuActions";
import type { NotesFocus } from "../features/notes/ui/NotesView";
import type { AutomationsFocus } from "../features/automations/ui/AutomationsView";
import { MenuBarActionError } from "../features/menubar/MenuBarActionError";
import { useMenuBarActions } from "../features/menubar/useMenuBarActions";
import { OPEN_SESSION_LINK_EVENT } from "../features/preview/model/openLink";
import { callPluginAction } from "../features/plugins/model/plugins";
import { paletteCommands } from "../features/agent-app/model/appTools";
import { createAppReceipts } from "../features/agent-app/model/appReceipts";
import {
  armApprovalReplay,
  type ApprovedRun,
} from "../features/agent-app/model/agentChief";
import { PhoneToolApprovals, submissionRequestCards } from "../features/mobile/model/phoneToolApprovals";
import {
  claimApproval,
  finishApproval,
  getApproval,
  onApprovalDecided,
  requestApproval,
  withdrawApproval,
} from "../features/mobile/model/operatorLink";
import { appCatalog } from "../features/agent-app/model/agentAppCatalog";
import { sessionConversationPage } from "../features/agent-app/model/sessionConversation";
import { useMobileWorkspace } from "../features/mobile/hooks/useMobileWorkspace";
import { commandEvidence } from "../features/mobile/model/mobileCommandStatus";
import { mobileProjectPaths } from "../features/mobile/model/mobileWorkspace";
import { readAnteConversation } from "../features/antes/model/anteConversation";
import {
  resumeAnteUsageLimit,
  switchAnteUsageLimitAccount,
} from "../features/antes/model/anteUsageLimit";
import {
  acknowledgeAnteMessage,
  enqueueAnteMessage,
} from "../features/antes/model/anteMessaging";
import {
  dismissQueuedAnteSessionCompletion,
  enqueueAnteSessionCompletion,
  anteSessionCompletionResult,
  AnteSessionCompletionBatches,
} from "../features/antes/model/anteSessionCompletion";
import { acceptQuickLaunch } from "./model/quickLaunchSession";
import { useWorkspaceNavigation } from "./hooks/useWorkspaceNavigation";
import { useIdleSessionDetach } from "./hooks/useIdleSessionDetach";
import { HarnessEventQueue } from "./model/harnessFlush";
import { noteStreamApplied } from "../features/sessions/model/streamingPerformance";
import { updateSessionState } from "./model/sessionState";
import { closingConfirmed } from "../features/files/model/closingFiles";
import { createChatHolds, type ChatHold } from "../features/sessions/model/chatHolds";
import { addWaiting, endWaiting, isWaiting, resendUnderWay, resumedQueue, withoutContinue, withoutDraft, withoutWaiting } from "../features/sessions/model/waitingMessage";
import { beginTabSwitch, commitTabSwitch } from "./model/navigationPerformance";
import {
  SessionStateContext,
  useWorkspaceSessionState,
} from "../features/sessions/model/sessionStateStore";
import {
  handleAgentApp,
  canAccessAgentAppProject,
  type AppSessionListing,
  type AppSessionPlacement,
} from "../features/agent-app/model/agentApp";
import { decideAccessScope } from "../features/agent-app/model/outputAccessScope";
import {
  effectiveTurnOrigin,
  phoneSafeHarness,
  TurnGrants,
  resumeOrigin,
  phoneMaySteerInto,
  launchOrigins,
  draftWorktreeAction,
  phoneCap,
  phoneTurnMode,
  savedShownMode,
  shownModeOf,
  steeredAuthority,
  submissionAuthority,
  workerAuthority,
  type InputAuthority,
  submitOrigin,
  turnRuntimeMode,
  type PhoneTurnContext,
} from "../features/antes/model/turnOrigin";
import {
  refreshPhoneSandbox,
  watchPhoneSandbox,
  sandboxClaim,
  reportTurnBoundary,
} from "../features/mobile/model/phoneSandbox";
import { phoneBaseContext } from "../features/antes/model/phonePaths";
import { primePhonePaths } from "../features/mobile/model/primePhonePaths";
import { chiefAnteId, createAntesHost } from "../features/antes/model/chiefAnte";
import { submitWithSettlement } from "./model/managedSubmission";
import {
  submitAfterProjectSync,
  type SubmissionAcceptance,
} from "./model/submissionAcceptance";
import type { CiRepairRequest } from "../features/inbox/model/ciRepair";
import { ciRepairSessions } from "../features/inbox/model/ciRepairSessions";
import {
  rebaseCiRepairs,
  trackCiRepair,
} from "../features/inbox/model/ciRepairTracking";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  orchestrationCheckoutCwd,
  orchestrationProjectCwd,
  orchestrator,
  shellPath,
  workspaceIdentity,
  type ControlOutcome,
} from "../features/orchestration/model/orchestration";
import { modelChipName, modelsFor } from "../features/sessions/model/models";
import {
  interruptedRetryPrompt,
  withInterruptedRetryApplied,
} from "../features/sessions/model/interruptedRetry";
import { isHarnessAvailable } from "../integrations/harness/core/availability";
import { appLog } from "../integrations/harness/core/appLog";
import {
  TurnNotReadyError,
  isHarnessInterrupted,
} from "../integrations/harness/core/types";
import type { TurnSlotPolicy } from "../integrations/harness/core/turnScheduler";
import { configureTurnSlots } from "../integrations/harness/core/turnSlots";
import {
  completeOrchestrationProposal,
  completeOrRepairOrchestrationProposal,
  orchestrationPlanningPrompt,
  orchestrationRepairPrompt,
  proposalBlock,
  clampWorkerBudget,
  validateOrchestrationSettings,
  withOrchestrationProposal,
  type OrchestrationProposal,
} from "../features/orchestration/model/orchestrationPlan";
import { discoverOrchestrationSettings } from "../features/orchestration/model/orchestrationCatalog";
import {
  parallelController,
  harnessIntentFor,
  READ_ONLY_COUNCIL,
} from "../features/parallel/model/parallelController";
import { useParallelBridge } from "../features/parallel/model/useParallelBridge";
import {
  attachOrchestrationWorkers,
  consolidateOrchestrationTabs,
  prepareOrchestrationWorkerDetails,
  releaseOrchestrationWorker,
} from "../features/orchestration/model/orchestrationWorkspace";
import {
  OrchestrationActions,
  OrchestrationWorkers,
  type OrchestrationWorkerDetail,
} from "../features/orchestration/ui/OrchestrationActions";
import { flushSync } from "react-dom";
import { emit, listen } from "@tauri-apps/api/event";
import { ErrorBoundary } from "../shared/ui/ErrorBoundary";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, message } from "@tauri-apps/plugin-dialog";
import type { CleanupFixRequest } from "../features/inbox/ui/CleanupView";
import {
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useStableValue } from "../shared/hooks/useStableValue";
import { useDragResize } from "../shared/hooks/useDragResize";
import { beginLayoutTransition } from "../shared/lib/layoutTransition";
import { noteProjectStep, Sidebar } from "./shell/sidebar/Sidebar";
import { ApprovalToasts } from "../features/sessions/ui/ApprovalToasts";
import { ResourcePressureNotice } from "../features/notifications/ui/ResourcePressureNotice";
import { useHarnessCatalogUpdates } from "../features/providers/ui/HarnessUpdateNotice";
import {
  loadWorkspaceRules,
  planWorkspaceRules,
} from "../features/workspace-files/model/workspaceRules";
import { WorktreeSetupNotice } from "../features/workspace-files/ui/WorktreeSetupNotice";
import { WhatsNewDialog } from "./shell/notices/WhatsNewDialog";
import { ProviderSignInDialog } from "../features/sessions/ui/ProviderSignInDialog";
import {
  AnteViewActions,
  TitleBar,
  type Tab as TitleTab,
} from "./shell/titlebar/TitleBar";
import {
  APP_VIEW_LABELS,
  appViewForTab,
  appViewTabId,
  isViewTab,
  anteForTab,
  anteTabId,
  nextDisplayedTabAfterClose,
  reconcileTitleTabOrder,
  type AppView,
} from "../features/workspace/model/appViewTabs";
import { AppViewSurface } from "../features/workspace/ui/AppViewSurface";
import { WindowControls } from "./shell/titlebar/WindowControls";
import {
  AnteOverview,
  type AnteOverviewTab,
} from "../features/antes/ui/AnteOverview";
import { AnteSettingsDialog } from "../features/antes/ui/AnteSettingsDialog";
import { AnteFilesReviewDialog } from "../features/antes/ui/AnteFilesReviewDialog";
import { AnteActivityView } from "../features/antes/ui/AnteActivityView";
import { noteSessionLaunch } from "../features/antes/model/sessionOwners";
import {
  anteSpawnedSessions,
  recordAnteSpawnedSession,
} from "../features/antes/model/anteSpawnedSessions";
import { groupAnteTurns } from "../features/sessions/model/transcriptActivity";
import {
  resolveAnteActivity,
  type AnteActivitySelection,
} from "../features/antes/model/anteActivity";
import { MenuBar } from "./shell/titlebar/MenuBar";
import { FilePicker } from "../features/files/ui/FilePicker";
import {
  DeleteSessionDialog,
  type SessionDeleteChoice,
} from "../features/sessions/ui/DeleteSessionDialog";
import {
  type WorktreeFocus,
  useWorktreeFocus,
  worktreeFocus,
} from "../features/source-control/model/worktreeFocus";
import { useProjectDiffStats } from "../features/source-control/hooks/useProjectDiffStats";
import {
  assertWorktreeFilesClosed,
  createOrchestrationWorktree,
  createWorktree,
  detachSessionWorktree,
  checkWorktreeRemoval,
  listWorktrees,
  namedWorktreeBranch,
  notIntegrated,
  orchestrationWorktreeBranchName,
  refuseIfItHoldsMore,
  removeOrchestrationBranch,
  removeOrchestrationWorktree,
  removeWorktree,
  renameWorktreeBranch,
  sessionInWorktree,
  moveWithSession,
  temporaryWorktreeBranchName,
  worktreeDeletedExternally,
  worktreeSessionIds,
  type Worktree,
} from "../features/source-control/model/worktrees";
import { UsageFooter } from "./shell/usage/UsageFooter";
import { useProjectBranches } from "../features/source-control/hooks/useProjectBranches";
import { useInboxActivity } from "../features/inbox/hooks/useInboxUnseen";
import {
  applyInsetLayout,
  loadWorkspaceLayout,
  loadProjectRailOpen,
  loadRightPanelOpen,
  loadRightPanelTab,
  loadRightPanelWidth,
  loadSessionSidebarOpen,
  RIGHT_PANEL_WIDTH_DEFAULT,
  RIGHT_PANEL_WIDTH_MAX,
  RIGHT_PANEL_WIDTH_MIN,
  saveRightPanelOpen,
  saveRightPanelTab,
  saveRightPanelWidth,
  subscribeInsetLayout,
  type RightPanelTab,
  saveProjectRailOpen,
  saveSessionSidebarOpen,
  type SidebarTabId,
} from "../features/settings/model/appearance";
import { useRoamStudio } from "../features/settings/ui/RoamStudio";
import { RoamEntryContext } from "../features/settings/model/roamEntry";
import {
  loadProjectSidebarTab,
  saveProjectSidebarTab,
} from "../features/settings/model/projectSidebarTab";
import { HAS_NATIVE_GLASS, IS_MAC } from "../platform/tauri/platform";
import { loadParallelState } from "../features/parallel/model/parallelStore";
import { isMainWindow } from "../platform/tauri/mainWindow";
import {
  applyUiScale,
  loadUiScale,
  saveUiScale,
  UI_SCALE_DEFAULT,
  zoomInUiScale,
  zoomOutUiScale,
} from "../features/settings/model/uiScale";
import { resolveZoomKeybinding } from "../features/settings/model/zoomKeybinding";
import { resolveAppShortcut } from "../features/settings/model/appShortcuts";
import { isHarnessSurfaceVisible, migrateShowOtherHarnesses } from "../features/settings/model/otherHarnesses";
import { appBrief } from "../features/agent-app/model/appBrief";
import {
  appAccessForTurn,
  appBriefAllowed,
  controlsAgentsForTurn,
  loadAppAccessPolicy,
  syncAppToolsMcp,
} from "../features/settings/model/appAccessPolicy";
import { runManualCheck } from "../features/updates/model/manualCheck";
import { getUpdateController } from "../features/updates/model/updatePlugin";
import { UpdateBanner } from "../features/updates/ui/UpdateBanner";
import {
  displayAttachments,
  prepareAttachments,
} from "../features/sessions/model/attachments";
import {
  basename,
  homeDir,
  notifyGitChanged,
  pickFolders,
  type GitFileDiffKind,
  type GitHistoryCommit,
} from "../platform/tauri/fs";
import {
  invalidateProjectFiles,
  prefetchProjectFiles,
  rememberOpenedFile,
  resolveFileOpenRequest,
  resolveOpenablePath,
} from "../features/files/model/fileIndex";
import {
  closeLeaf,
  closeSurfacePanes,
  findSurfacePane,
  firstLeafId,
  focusedFileTab,
  isolateTerminalPanes,
  isFilesystemTab,
  unsavedFiles,
  isCommitTab,
  isTerminalTab,
  leaf,
  leafIds,
  movePane,
  neighborLeafId,
  newEditorWorkspaceTab,
  newFileTab,
  newPlanTab,
  newTab,
  newTerminalFile,
  newTerminalWorkspaceTab,
  nextTerminalTitle,
  openChangesTab,
  openCommitTab,
  newAgentTab,
  openEditorTab,
  openSessionChangesTab,
  pinEditorFile,
  openWorkspaceFile,
  previewWorkspaceFile,
  openTerminalTab,
  removePane,
  resetTabToSession,
  replaceLeafId,
  setSplitRatio,
  siblingLeafId,
  splitPane,
  surfacePanes,
  updateTerminalTab,
  withSurfacePanes,
  type EditorPane,
  type FilePaneTab,
  type FocusDir,
  type PaneEdge,
  type SplitDir,
  type WorkspaceTab,
  rebasePane,
} from "../features/workspace/model/layout";
import {
  releaseNotesForVersion,
  releaseNotesTitle,
} from "./model/releaseNotes";
import { mergeOrderedSubset, orderByIds } from "../shared/lib/reorder";
import {
  addTerminalToDock,
  applyDockGridStyle,
  closeTerminalInDock,
  createProjectTerminal,
  findProjectTerminal,
  focusedDockTerminalId,
  isVerticalDock,
  mapProjectTerminal,
  nextDockTerminalTitle,
  patchProjectTerminals,
  reorderDockTerminals,
  selectDockTerminal,
  withDockOpen,
  withDockSide,
  withDockSize,
  type DockSide,
  type ProjectTerminalDock as ProjectTerminal,
} from "../features/projects/model/projectTerminal";
import {
  applyGroupedReorder,
  insertTabBesideActive,
  removeTabFromGroup,
  tabGroupProject,
} from "../features/workspace/model/tabGroups";
import { type WindowTransferPayload } from "./model/windowTransfer";
import {
  confirmCloseTerminal,
  confirmCloseTerminals,
} from "../features/terminal/model/terminalClose";
import {
  listRunningTerminals,
  newTerminalCwd,
  terminalTabLabel,
  type TerminalMetaPatch,
} from "../features/terminal/model/terminalTab";
import {
  applyHarnessEvent,
  applyHarnessEvents,
  appendUser,
  appendSteerUser,
  bindHarnessSession,
  transferHarnessSessionAccount,
  cancelHarnessTurn,
  canCompactHarnessContext,
  canRewindHarnessLastTurn,
  canSteerHarness,
  compactHarnessContext,
  rewindHarnessLastTurn,
  forgetHarnessSession,
  generateHarnessTitle,
  generateHarnessBranchName,
  migrateAnteCodexSession,
  isLiveHarness,
  latestTurnNeedsHarnessLogin,
  probeHarnessAvailability,
  refreshHarnessCatalogs,
  registerBuiltinHarnesses,
  promoteLastAssistantToPlan,
  respondHarnessApproval,
  respondHarnessQuestion,
  keepHarnessQuestionOpen,
  runHarnessTextPrompt,
  sendHarnessTurn,
  steerHarnessTurn,
  startHarnessBridge,
  stopHarnessSession,
  stopHarnessTurn,
  configureHarnessIdlePark,
  stopHarnessTextPrompts,
  stopStreaming,
  pickTextHarness,
  type ApprovalDecision,
  type HarnessEvent,
  type UserQuestionReply,
} from "../integrations/harness";
import { supportsHarnessLogin } from "../integrations/harness/core/authSupport";
import {
  appendPreparingHandoff,
  buildDeterministicHandoff,
  buildHandoffComposerCard,
  chooseHandoffBrief,
  completeHandoff,
  consumeHandoff,
  HANDOFF_TITLE,
  handoffTurnCard,
  isPreparingHandoff,
  pendingHandoff,
  pendingComposerSwitch,
  planComposerSwitch,
  sessionChildHarnesses,
  sessionThroughTurn,
  shouldAskOutgoingAgent,
  type HandoffComposerCard,
  userMessagesAfterHandoff,
  wrapHandoffPrompt,
} from "../features/sessions/model/handoff";
import { requestOutgoingHandoff } from "../features/sessions/model/handoffTurn";
import {
  applyBtwHarnessEvent,
  btwTurnHarness,
  buildBtwPrompt,
  replaceBtwThread,
  sealBtwResponseBlocks,
  supportsBtwHarness,
} from "../features/sessions/model/btw";

import { isEditTool } from "../integrations/harness/core/preview";
import { sessionEditPaths } from "../features/sessions/model/checkpointEdits";
import { useSessionChangeTotals } from "../features/sessions/ui/SessionReview";
import {
  createEditedResendAttempt,
  createEditedResendCoordinator,
  resendsAgentPrompt,
} from "../features/sessions/model/editLastTurn";
import {
  beginSessionTurn,
  finishSessionTurn,
  applySessionCheckpoint,
  captureSessionCheckpoint,
  forgetSessionCheckpoint,
  flushSessionCheckpoint,
  keepSessionChanges,
  notifyReviewChanged,
  prepareSessionCheckpoint,
  sessionCheckpointCleanupSafe,
} from "../features/sessions/model/checkpoint";
import { editCount, keepDraftsOf, noteFileMoved, unsavedOutsideTabs } from "../features/files/model/editorDrafts";
import { notifyDirsChanged } from "../features/files/model/fileTree";
import {
  invalidateWatchedFiles,
  nudgeWatchedFiles,
} from "../features/files/model/fileWatch";
import {
  type EditorNavigationTarget,
  type OpenFileFn,
} from "../features/search/model/search";
import {
  mergeModelSettings,
  nativeModelId,
  preferredModelSettings,
  resolveModel,
  saveLastModelSettings,
  saveRecentModelChoice,
} from "../features/sessions/model/models";

import {
  buildPlanPrompt,
  isProviderFailureText,
  planTitle,
  planTurnKey,
  planTurnPrompt,
} from "../features/sessions/model/plan";
import {
  displayPath,
  isEqualOrInside,
  pathKey,
  projectKey,
  projectName,
  resolveWorkspacePath,
} from "../shared/lib/paths";
import {
  rebaseProjectData,
  removeProjectData,
  type ProjectSessionsChoice,
  type RemoveProjectOptions,
} from "../features/projects/model/projectData";
import {
  forgetProjectLocation,
  rememberProjectLocation,
  synchronizeProjectLocation,
} from "../features/projects/model/projectLocation";
import {
  archiveProject,
  forgetProject,
  lastProjectPath,
  loadRecents,
  loadPinnedProjects,
  isLocalProject,
  isRemoteProjectPath,
  looksLikeProject,
  normalizeProjectPath,
  projectRailItems,
  rememberProject,
  replaceProjectPath,
  sameProjectPath,
} from "../features/projects/model/recents";
import {
  applyDetachPaneToTab,
  applyPlaceTabOnPane,
  applyPlaceSessionOnPane,
  filterTabsForProject,
  findOpenSessionTab,
  planWorkspaceTabClose,
  switchSessionInTab,
  workspaceTabCwd,
  workspaceTabWorktree,
  focusedWorkspaceTabCwd,
} from "../features/workspace/model/workspaceTabGroups";
import { applyAddToChatRequest } from "../features/sessions/model/addChatToWorkspace";
import { newWorkspaceSession } from "./model/newWorkspaceSession";
import {
  ADD_TO_CHAT_EVENT,
  type AddToChatRequest,
} from "../features/sessions/model/quoteDraft";
import { createSessionRemover } from "../features/sessions/model/sessionRemoval";
import {
  hasPromptTitle,
  retitleFromExchange,
  shouldGenerateSessionTitle,
} from "../features/sessions/model/sessionTitle";
import {
  DEFAULT_PROVIDER_ACCOUNT_ID,
  providerAccountExists,
  sameProviderAccountId,
  selectedProviderAccountId,
  supportsProviderAccounts,
  type ProviderAccountProvider,
} from "../features/providers/model/providerAccounts";
import {
  HARNESSES,
  HARNESS_LABEL,
  HARNESS_TITLE,
  canReplaceSessionTitle,
  formatSessionTitle,
  sessionNeedsInput,
  newDefaultSession,
  newSession,
  retargetSessionToProject,
  removeSessionDraft,
  sessionDisplayTitle,
  sessionDraftBlock,
  sessionWorkCwd,
  titleFromPrompt,
  type Attachment,
  type Block,
  type BtwThread,
  type ComposerTurnOptions,
  type HarnessId,
  type InputOrigin,
  type LinkedWorkItem,
  type ModelTarget,
  type PlanBuildTarget,
  type QueuedMessage,
  type RuntimeMode,
  type PlanStatus,
  type SecondOpinionMeta,
  type AnteSpawnedSession,
  type EditedResendRejection,
  type Session,
  type UsageLimit,
  type WorkspaceMode,
} from "../features/sessions/model/session";

import {
  canDispatchQueuedHead,
  canSteerQueued,
  canSteerQueuedHead,
  dequeueQueuedMessage,
  editedQueuedMessage,
  holdOpenEdit,
  withOpenEdit,
  queuedHead,
  queuedMessageForSubmit,
} from "../features/sessions/model/messageQueue";
import { deliverQueuedFollowUp } from "../features/sessions/model/queuedFollowUp";
import {
  followUpDelivery,
  holdRejectedMessage,
  requeueUndeliveredSteer,
  withoutUndeliveredSteer,
} from "../features/sessions/model/undeliveredMessage";
import {
  USAGE_LIMIT_RESUME_GRACE_MS,
  resumeUsageLimitedSession,
  usageLimitResumeDue,
  withUsageLimitAccount,
} from "../features/sessions/model/usageLimit";
import {
  fetchClaudeRateLimits,
  fetchCodexRateLimits,
} from "../features/providers/model/rateLimitsFetch";
import { exhaustedWindowResetAt } from "../features/providers/model/rateLimits";
import { dropContextWindow } from "../features/sessions/model/contextUsage";
import {
  isSaveRefused,
  keptAsRead,
  leaveCopy,
  releaseRefused,
  deleteSession,
  getSession,
  readSession,
  saveChat,
  repairSession,
  applySessionRepair,
  listLinkedSessions,
  listSessionsByProject,
  persistFingerprint,
  rebaseProjectSessions,
  replaceInFlightSessions,
  saveWorkspaceSnapshot,
  setSessionArchived,
  setSessionLinkedWorkItem,
  setSessionPinned,
  shouldPersistSession,
  upsertSession,
  flushSessionWrites,
  type SessionSummary,
  otherWriteSince,
} from "../features/sessions/data/sessionStore";
import { takeLoadedSession, rememberLoadedSession } from "../features/sessions/data/sessionCache";
import {
  TranscriptPool,
  TranscriptPoolOutlet,
} from "../features/sessions/ui/TranscriptPool";
import { syncDockBadge } from "../features/notifications/model/dockBadge";
import { exportChatAsMarkdown } from "../features/sessions/data/chatExportApi";
import { liveAgentsFromSessions } from "../features/sessions/model/liveAgents";
import { waitingForSessions } from "../features/sessions/model/waitingFor";
import { useAttentionChats } from "./shell/sidebar/attentionChats";
import { useAttentionInAllWindows } from "./shell/sidebar/windowAttention";
import { hiddenApprovalNotices } from "../features/notifications/model/approvalToast";
import { useSessionReminders } from "../features/notifications/hooks/useSessionReminders";
import { ReminderNotices } from "../features/sessions/ui/ReminderNotices";
import { useUnseenFinishedSessions } from "../features/sessions/hooks/useUnseenFinishedSessions";
import { useUnseenReplyCounts } from "../features/sessions/hooks/useUnseenReplyCounts";
import {
  loadNotificationsEnabled,
  NOTIFICATION_CLICK_EVENT,
  announceSessionFinished,
  probeNotificationPermission,
  setWindowFocused,
} from "../features/notifications/model/notifications";
import { useInputNotifications } from "../features/notifications/hooks/useInputNotifications";
import { archiveFocusedSession } from "../features/sessions/model/archiveShortcut";
import {
  adjacentItemId,
  deferUnhandledEscape,
  focusedBusyAgentSessionId,
  shouldHandleListNavigation,
  shouldStopFocusedTurnOnEscape,
  tabCommand,
  tabCommandForKeybinding,
  tabCommandKeybinding,
} from "../features/workspace/model/tabKeys";
import {
  canTabVisitBack,
  canTabVisitForward,
  emptyTabVisitHistory,
  pruneTabVisitHistory,
  recordTabVisit,
  tabVisitBack,
  tabVisitForward,
  type TabVisitHistory,
} from "../features/workspace/model/tabVisitHistory";
import { preparePrompt } from "../features/sessions/model/promptPreparation";
import {
  consumeOperatorCommand,
  operatorEnabledInThread,
} from "../features/sessions/model/operatorCommand";
import {
  ensureWorkspaceAgent,
  isWorkspaceAgent,
  createAnte,
  findAnte,
  anteWorksOn,
  isAnteSession,
  listAntes,
  loadOpenAnte,
  anteForSession,
  anteLook,
  antesSnapshot,
  anteState,
  removeAnte,
  saveOpenAnte,
  subscribeAntes,
  type AnteState,
} from "../features/antes/model/ante";
import {
  ASK_ANTE_EVENT,
  planWorkspaceContext,
  setWorkspaceSnapshot,
  workspaceAgentProjects,
} from "../features/antes/model/workspaceAgent";
import {
  loadAnteFiles,
  guardAnteFiles,
  ANTE_PROMPT_VERSION,
  DESKTOP_REPLY_GUIDE,
  planAgentContext,
  anteContext,
  anteTurn,
  readAgentFile,
  recordAgentContext,
  writeAgentFile,
} from "../features/antes/model/anteFiles";
import { useAnteHabits } from "./hooks/useAnteHabits";
import { useFloatingAnte } from "./hooks/useFloatingAnte";
import {
  dropRelays,
  habitPostsContext,
  habitRunAnte,
  isHabitRun,
  noteHabitRunLaunch,
  relayApproval,
  relayedApprovalCard,
  relayedApproval,
  relayForRun,
  loadHabits,
  unseenHabitPosts,
  updateHabits,
} from "../features/antes/model/anteHabits";
import {
  loadAnteRotation,
  planRotation,
  rotationReason,
  saveAnteRotation,
} from "../features/antes/model/anteRotation";
import {
  detachAnteTabs,
  ensureAnteSession,
  resetAnteSession,
} from "../features/antes/model/anteWorkspace";
import {
  warmNativeSkills,
  isNativeCommandPrompt,
} from "../features/skills/model/skills";
import { nativeSkillContextForSession } from "../features/sessions/model/sessionSkills";
import {
  loadSessionFolders,
  placeSessionInFolder,
  saveSessionFolders,
  type SessionFolderTarget,
} from "../features/sessions/model/sessionFolders";
import {
  ADD_NOTE_TO_CHAT_EVENT,
  NOTES_CHANGED_EVENT,
  composeNoteMessage,
  loadNotes,
  noteCardMeta,
  changeNote,
  createNoteWithId,
  type NoteComposerCard,
} from "../features/notes";
import { appItemTools } from "../features/notes/appItemTools";
import { useItemReminders } from "../features/notes/itemReminders";
import {
  getArtifact,
  saveArtifact,
  recordArtifactCard,
  removeArtifactCard,
  ARTIFACT_DELETED_EVENT,
} from "../features/artifacts/artifacts";
import type { AnteChangesRequest } from "../features/antes/ui/AnteChangesView";
import {
  claimDueAutomations,
  listAutomations,
  recoverAutomationRuns,
  updateAutomationRun,
  type Automation,
  type AutomationRun,
} from "../features/automations/model/automations";
import { useQuickComposerLaunches } from "../features/quick-composer/hooks/useQuickComposerLaunches";
import type { QuickLaunch } from "../features/quick-composer/model/quickComposer";
import { useMarketsGate } from "../features/markets/ui/useMarketsGate";
import { useMarketsAlertOpen } from "../features/markets/ui/useMarketsAlertOpen";
import type { MarketsFocus } from "../features/markets/ui/MarketsView";
import { cutTurnShort, resumesTurn } from "../features/sessions/model/cutShort";
import { handOverDraft, setComposerDraft } from "../features/sessions/model/draftCache";
import { claimInboxAutomationRuns } from "../features/automations/model/automationEvents";
import {
  SECOND_OPINION_TITLE,
  buildSecondOpinionRequest,
  harnessForTurn,
  turnEditedFiles,
  turnUserRequest,
} from "../features/sessions/model/secondOpinion";

import { PaneTree } from "../features/workspace/ui/PaneTree";
import { SessionPane } from "../features/sessions/ui/SessionPane";
import { SessionSurface } from "../features/sessions/ui/SessionSurface";
import { ProjectTerminalDock } from "../features/terminal/ui/ProjectTerminalDock";
import { lazySurface } from "../shared/ui/lazySurface";
import { preloadNavigationWhenIdle } from "./model/preloadNavigation";
import { requestTranscriptJump } from "../features/sessions/model/transcriptJump";
import type { SettingsAnchor } from "../features/settings/ui/SettingsView";
import {
  OPEN_CONNECTIONS_EVENT,
  OPEN_REMOTE_PROJECT_EVENT,
  REMOTE_HISTORY_UPDATED,
  cachedRemoteSessionSummary,
  pendingRemoteCommand,
  rememberRemotePendingWorktree,
  rememberRemoteSession,
  remotePendingWorktree,
  remoteTabCwd,
  remoteSessionFor,
} from "../features/connections/model/connections";
import { OPEN_ANTE_ACCOUNTS_EVENT } from "../features/ante/anteEvents";
import {
  buildRemotePlan,
  remoteSessionActions,
} from "../features/connections/model/remoteSessionActions";
import { remoteSessionState } from "../features/connections/model/remoteSessionState";
import { findRemoteSessionTab } from "../features/connections/model/remoteSessionTabs";
import {
  remotePath,
  remoteProjectFor,
  remoteSessionGitCwd,
} from "../features/connections/model/remoteProjects";
import type { HostSession } from "../features/connections/model/protocol";
import { AddRemoteProjectDialog } from "../features/connections/ui/AddRemoteProjectDialog";
import { useRemoteMachinesEnabled } from "../features/connections/model/remoteGate";
import type { ConnectableInboxSource } from "../features/inbox/model/inboxFilters";
import type { InboxSessionPortal } from "../features/inbox/ui/InboxDiscussionPanel";
import { inboxAskKey, inboxAskPrompt } from "../features/inbox/model/inboxAsk";
import {
  githubWorkItemThread,
  inboxComposerCard,
  type InboxItem,
} from "../features/inbox/model/githubTasks";
import {
  linkedWorkItemFromAutomationEvent,
  linkedWorkItemFromInboxItem,
  resolveLinkedWorkItem,
} from "../features/sessions/model/sessionWorkItem";
import {
  completeLinkedWorkItemUpdateCard,
  failLinkedWorkItemUpdateCard,
  pendingLinkedWorkItemUpdateCard,
  type LinkedWorkItemUpdateCard,
} from "../features/inbox/model/linkedWorkItemActivity";
import type { LinkedSessionUpdate } from "../features/inbox/model/linkedSessionUpdates";
import { markLinkedSessionUpdateSeen } from "../features/inbox/model/linkedSessionSeen";
import { inboxTrackerDescription } from "../features/inbox/model/inboxContext";
import {
  gitlabWorkItemDetails,
  peekGitlabWorkItemDetails,
} from "../features/inbox/model/gitlab";
import {
  azureDevOpsWorkItemDetails,
  peekAzureDevOpsWorkItemDetails,
} from "../features/inbox/model/azureDevOps";
import {
  loadCloseToTray,
  loadAutosave,
  loadCollapsedProjectRailMode,
  loadFileTabMode,
  loadLiveAgentsEnabled,
  loadNotesEnabled,
  loadAntesEnabled,
  subscribeAntesEnabled,
  loadDiffViewer,
  loadFollowUpBehavior,
  loadIdleAgentLimit,
  loadRunningAgentLimits,
  runningAgentTurnSlotLimits,
  loadKeybindingOverrides,
  loadSettingsSection,
  keybindingPressed,
  matchCustomKeybinding,
  saveSettingsSection,
  saveAutosave,
  subscribeLiveAgentsEnabled,
  subscribeNotesEnabled,
  type CollapsedProjectRailMode,
  type SettingsSectionId,
  type FollowUpBehavior,
} from "../features/settings/model/settings";
import {
  handleEditorFindKey,
  openFindInActiveEditor,
} from "../features/files/editor/editorSearch";

import {
  mergeHistorySummary,
  mergeProjectHistorySummary,
  replaceProjectHistory,
  historyWithLiveSessions,
  sameSessionSummaries,
  summaryFromSession,
} from "../features/sessions/data/sessionHistory";
import {
  CONTINUE_PROMPT,
  canAutoContinue,
  inFlightRefs,
  inFlightSnapshotKey,
  shouldWriteInFlightSnapshot,
} from "../features/sessions/model/inFlight";
import {
  isBlankSession,
  isDisposableSession,
  reconcileProjectReturn,
  type ProjectReturnMemory,
} from "../features/projects/model/projectReturn";
import {
  planProjectOpenRun,
  type ProjectOpenStep,
} from "../features/projects/model/projectOpenRun";
import {
  collectWorkspaceSnapshot,
  workspaceSnapshotKey,
} from "../features/workspace/model/workspaceSnapshot";
import {
  clearSaveFailure,
  errorText,
  saveFailed,
  startStreamCheckpoints,
  trackedSave,
} from "../features/sessions/model/saveHealth";
import { startSessionSaves } from "../features/sessions/model/sessionSaves";
import { noteSaved, unsavedChat, updateUnsaved } from "../features/sessions/model/unsavedChats";
import {
  ANTE_REPORT_EVENT,
  forwardAnteReport,
  isOpenInAnotherWindow,
  reportOpenSessions,
  revealInOtherWindow,
  noteClaimedElsewhere,
  SESSION_CLAIMED_EVENT,
  type ForwardedAnteReport,
  loadUnlessElsewhere,
  withSessionClaim,
} from "../features/sessions/model/windowSessions";
import { isAfterSubmit } from "../features/mobile/model/afterSubmit";
import { renameChat } from "../features/sessions/model/renameChat";
import { isAnteCopy } from "../features/sessions/model/refusedChats";
import { changedChatQuestion, discardRecord, mayReadAhead, refusedReason } from "../features/sessions/model/refusedGuards";
import { SaveFailureNotice } from "../features/sessions/ui/SaveFailureNotice";
import type { InstalledUpdate } from "./model/updateNotice";
import {
  bindResumedSessions,
  closeWorkspaceWindow,
  reloadWorkspaceWindow,
  hasInFlightSessions,
  hideCurrentWindow,
  isAppQuitting,
  persistLiveTranscripts,
  persistQuitState,
  reapWindowRuntime,
  setQuitWorkspace,
  type ResumedWorkspace,
} from "./model/appLifecycle";

const SearchView = lazySurface(
  async () => {
    const module = await import("../features/search/ui/SearchView");
    return { default: module.SearchView };
  },
  { suspense: false },
);
const SettingsView = lazySurface(
  async () => {
    const module = await import("../features/settings/ui/SettingsView");
    return { default: module.SettingsView };
  },
  { suspense: false },
);
const InboxView = lazySurface(
  async () => {
    const module = await import("../features/inbox/ui/InboxView");
    return { default: module.InboxView };
  },
  { suspense: false },
);
const LinkedWorkItemPanel = lazySurface(async () => {
  const module = await import("../features/inbox/ui/InboxView");
  return { default: module.LinkedWorkItemPanel };
});
const NotesView = lazySurface(
  async () => {
    const module = await import("../features/notes/ui/NotesView");
    return { default: module.NotesView };
  },
  { suspense: false },
);
const AutomationsView = lazySurface(
  async () => {
    const module = await import("../features/automations/ui/AutomationsView");
    return { default: module.AutomationsView };
  },
  { suspense: false },
);

const MarketsView = lazySurface(
  async () => {
    const module = await import("../features/markets/ui/MarketsView");
    return { default: module.MarketsView };
  },
  { suspense: false },
);

type LinkedWorkItemPanelState = {
  item: LinkedWorkItem;
  sessionId: string;
  cwd: string;
};

type SubmitOptions = ComposerTurnOptions & {
  ciRepair?: CiRepairRequest;
  /** Saved alongside the user turn; does not replace the submitted prompt. */
  ciContext?: string;
  secondOpinion?: SecondOpinionMeta;
  followUpBehavior?: FollowUpBehavior;
  noteCard?: NoteComposerCard;
  handoffCard?: HandoffComposerCard;
  queuedMessageId?: string;
  /** Where it waits in the queue until this submission takes it (`waitingMessage.ts`). */
  waitingId?: string;
  recovery?: "interrupted" | "saved";
  planBlockId?: string;
  buildTarget?: PlanBuildTarget;
  managed?: boolean;
  orchestrationRetry?: OrchestrationProposal;
  /**
   * An agent wrote the text. It is sent as it is: a mention adds no file, note or skill, which nobody
   * would have been shown, and a note may belong to a project the agent cannot open.
   */
  verbatim?: boolean;
  /** The app's own "Continue" for the turn before (`Block.continues`). */
  continues?: true;
  appRequestId?: string;
  /** A phone message: the mode the phone showed (`turnOrigin.ts`). */
  shownMode?: RuntimeMode;
  /** An app request that may arrive mid-turn, steering or queuing as one typed here would. */
  followsUp?: boolean;
  /**
   * Who submitted it: "phone" from the mobile router, "desktop" from a desktop
   * UI action. A submission with neither is clamped like a phone turn.
   */
  origin?: InputOrigin;
  anteSessionCompletion?: Block["anteSessionCompletion"];
  onSettled?: (outcome: ControlOutcome) => void;
  /** Generate a fresh title even when this is not the session's first turn. */
  refreshTitle?: boolean;
  /** Internal guard for the retry after resolving a renamed project. */
  projectLocationReady?: boolean;
  /**
   * Called with a specific sentence whenever the submission is rejected
   * (returns false); `code: "missing"` when the session is not loaded.
   */
  onRejected?: (reason: string, code?: "missing") => void;
};

export type Submit = (
  sessionId: string,
  text: string,
  attachments?: Attachment[],
  options?: SubmitOptions,
) => SubmissionAcceptance;
/**
 * The same for whoever needs the answer. Always a promise, never a boolean at one time and a promise at another.
 * Await it: TypeScript refuses `if (submit(…))` but not `if (!submit(…))`, where a promise reads as accepted;
 * `phoneStartRefusal.lint.test.ts` refuses that one. Rejects when the project is gone.
 */
export type AwaitedSubmit = (...args: Parameters<Submit>) => Promise<boolean>;

function withPlanStatus(
  session: Session,
  blockId: string,
  status: PlanStatus,
): Session {
  return {
    ...session,
    blocks: session.blocks.map((block) =>
      block.id === blockId && block.role === "plan"
        ? {
            ...block,
            plan: { ...(block.plan ?? { status: "ready" }), status },
          }
        : block,
    ),
  };
}

function lastAssistantTextInTurn(session: Session): string {
  for (let index = session.blocks.length - 1; index >= 0; index -= 1) {
    const block = session.blocks[index];
    if (session.queuedMessages?.some((message) => message.blockId === block.id))
      continue;
    if (block.role === "user") return "";
    if (block.role === "assistant" && block.text.trim()) return block.text;
  }
  return "";
}

function setsEqual<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function userTurnCards(
  noteCard: NoteComposerCard | undefined,
  secondOpinion?: SecondOpinionMeta,
) {
  if (!noteCard && !secondOpinion) return undefined;
  return {
    ...(secondOpinion ? { secondOpinion } : {}),
    ...(noteCard ? { noteCard: { ...noteCardMeta(noteCard), body: noteCard.body } } : {}),
  };
}

function withHarnessChoice(
  session: Session,
  harness: HarnessId,
  model: string,
  modelSettings: Record<string, string>,
): Session {
  return {
    ...session,
    harness,
    model,
    modelSettings,
    title:
      session.blocks.length === 0
        ? HARNESS_LABEL[harness]
        : formatSessionTitle(
            harness,
            sessionDisplayTitle(session.title, session.harness),
          ),
    ...(session.model === model
      ? {}
      : { context: dropContextWindow(session.context) }),
    ...(session.harness === harness
      ? {}
      : { providerSessionId: undefined, providerAccountId: undefined }),
  };
}

function withPlanBuildTarget(
  session: Session,
  target: PlanBuildTarget,
): Session {
  const resolved = resolveModel(target.harness, target.model);
  const modelSettings = mergeModelSettings(resolved, target.modelSettings);
  const plan = planComposerSwitch(session, target.harness);
  const next = withHarnessChoice(
    session,
    target.harness,
    resolved.id,
    modelSettings,
  );

  if (plan.kind === "arm") {
    return { ...next, pendingSwitch: plan.pending };
  }
  if (plan.kind === "revert") {
    return {
      ...next,
      pendingSwitch: undefined,
      ...(plan.restoreProviderSessionId
        ? { providerSessionId: plan.restoreProviderSessionId }
        : { providerSessionId: undefined }),
      ...(plan.restoreProviderAccountId
        ? { providerAccountId: plan.restoreProviderAccountId }
        : { providerAccountId: undefined }),
    };
  }
  if (plan.kind === "empty") {
    return { ...next, pendingSwitch: undefined };
  }
  return next;
}

function openSessionIds(tabs: WorkspaceTab[]): Set<string> {
  const ids = new Set<string>();
  for (const tab of tabs) {
    for (const id of leafIds(tab.layout)) ids.add(id);
  }
  return ids;
}

function filesInWorkspaceTabs(tabs: readonly WorkspaceTab[]): FilePaneTab[] {
  return tabs.flatMap((tab) => [
    ...tab.editorPanes.flatMap((pane) => pane.files),
    ...(tab.terminalPanes ?? []).flatMap((pane) => pane.files),
  ]);
}

/** Stable empty tab list for the title bar while an Ante is in full view. */
const NO_TITLE_TABS: [] = [];

/** Native sheet. */
function confirmDiscardUnsaved(message: string): Promise<boolean> {
  return ask(message, { title: "Ante Desktop", kind: "warning" });
}

function titleTabsEqual(a: TitleTab[], b: TitleTab[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((tab, index) => {
    const other = b[index];
    return (
      other != null &&
      tab.id === other.id &&
      tab.appView === other.appView &&
      tab.ante?.mascot === other.ante?.mascot &&
      tab.ante?.color === other.ante?.color &&
      tab.ante?.status === other.ante?.status &&
      tab.project === other.project &&
      tab.title === other.title &&
      tab.sessionCount === other.sessionCount &&
      tab.dirty === other.dirty &&
      tab.more.join("\u0000") === other.more.join("\u0000") &&
      tab.harnesses.join("\u0000") === other.harnesses.join("\u0000") &&
      tab.busyHarnesses.join("\u0000") === other.busyHarnesses.join("\u0000") &&
      (tab.doneHarnesses ?? []).join("\u0000") ===
        (other.doneHarnesses ?? []).join("\u0000") &&
      tab.files.join("\u0000") === other.files.join("\u0000") &&
      tab.multiPane === other.multiPane &&
      tab.fileFocused === other.fileFocused &&
      tab.blank === other.blank &&
      tab.terminal === other.terminal &&
      tab.previewFileId === other.previewFileId &&
      tab.groupId === other.groupId &&
      tab.model === other.model &&
      tab.projectKey === other.projectKey
    );
  });
}

// Register capabilities before composer hooks choose their discovery strategy.
registerBuiltinHarnesses();

type AppProps = {
  windowTransfer?: WindowTransferPayload | null;
  resumed?: ResumedWorkspace | null;
  /** Opened beside a live window: starts blank and reopens nothing. */
  fresh?: boolean;
  installedUpdate?: InstalledUpdate | null;
  history?: SessionSummary[];
  historyCwd?: string | null;
};

/** The worktree a project's workspace currently shows. */
function currentWorkspace(project: string): string {
  return worktreeFocus(project)?.path ?? project;
}

/** Opens Help › Export Diagnostics… in the focused window (error-boundary fallback). */
function exportDiagnostics() {
  void emit("help_export_diagnostics").catch(() => {});
}

export default function App(props: AppProps) {
  return (
    <Suspense fallback={null}>
      <Workspace {...props} />
    </Suspense>
  );
}

function Workspace({
  windowTransfer = null,
  resumed = null,
  fresh = false,
  installedUpdate = null,
  history: bootHistory = [],
  historyCwd: bootHistoryCwd = null,
}: AppProps) {
  useItemReminders();
  useEffect(() => {
    // Checks on launch, then every few hours (main window only; see updates.rs `updater_info`).
    void getUpdateController().start();
  }, []);
  const [projectCwd, setProjectCwd] = useState(
    () =>
      windowTransfer?.projectCwd ??
      resumed?.projectCwd ??
      lastProjectPath() ??
      "~",
  );
  const [recents, setRecents] = useState(() =>
    resumed?.projectCwd && looksLikeProject(resumed.projectCwd)
      ? rememberProject(resumed.projectCwd)
      : loadRecents(),
  );
  const [seed] = useState(() => {
    const cwd = lastProjectPath() ?? "~";
    const session = newDefaultSession(cwd);
    const tab = newTab(session.id);
    return { session, tab };
  });
  const { sessions, setSessions, sessionsRef, store: sessionState } =
    useWorkspaceSessionState(
      () => windowTransfer?.sessions ?? resumed?.sessions ?? [seed.session],
    );
  const [sessionDeleteDialog, setSessionDeleteDialog] = useState<{
    title: string;
    also: string;
    unusedWorktree: string;
    lost: string[];
    resolve: (choice: SessionDeleteChoice) => void;
  }>();
  const removingWorktreePaths = useRef(new Set<string>());
  /** The chats that may still go on by themselves after the start. */
  const continuing = useRef(new Set(resumed?.continues));
  /** The removal whose question about a worktree is open or coming: there is one dialog for them. */
  const deleteQuestion = useRef<ChatHold | null>(null);
  const [tabs, setTabs] = useState<WorkspaceTab[]>(
    () => windowTransfer?.tabs ?? resumed?.tabs ?? [seed.tab],
  );
  const [projectTerminals, setProjectTerminals] = useState<ProjectTerminal[]>(
    () => windowTransfer?.projectTerminals ?? resumed?.projectTerminals ?? [],
  );
  /** Dock side a brand-new project's terminal starts with, persisted in the workspace snapshot. */
  const [lastDockSide, setLastDockSide] = useState<DockSide | null>(
    () => resumed?.lastDockSide ?? null,
  );
  const lastDockSideRef = useRef(lastDockSide);
  lastDockSideRef.current = lastDockSide;
  const [projectTerminalFocused, setProjectTerminalFocused] = useState(false);
  const [activeTabId, setActiveTabIdState] = useState(
    () => windowTransfer?.activeTabId ?? resumed?.activeTabId ?? seed.tab.id,
  );
  const [anteViewId, setAnteViewId] = useState<string | null>(null);
  // An Ante opens with its overview beside the chat until it is hidden.
  const [anteOverviewOpen, setAnteOverviewOpen] = useState(true);
  const [anteOverviewTab, setAnteOverviewTab] =
    useState<AnteOverviewTab>("sessions");
  const anteOverviewOpenRef = useRef(anteOverviewOpen);
  anteOverviewOpenRef.current = anteOverviewOpen;
  const anteOverviewTabRef = useRef(anteOverviewTab);
  anteOverviewTabRef.current = anteOverviewTab;
  // The Ante whose settings dialog is open; another Ante's view closes it.
  const [anteSettingsFor, setAnteSettingsFor] = useState<string | null>(null);
  // A document opened from the chat shows on the overview's Documents tab,
  // the same page the tab opens it on.
  const onOpenAnteArtifact = useCallback((_sessionId: string, id: string) => {
    setAnteShownSession(null);
    setAnteOverviewDocument(id);
    setAnteOverviewTab("documents");
    setAnteOverviewOpen(true);
  }, []);
  // What the overview's Changes tab was last asked to show.
  const [anteChangesRequest, setAnteChangesRequest] =
    useState<AnteChangesRequest>({});
  // "Sandbox phone turns": read the owner's setting once (it fails closed to on).
  useEffect(() => {
    void refreshPhoneSandbox();
    // Another window may change it: every window re-reads it on that event.
    return watchPhoneSandbox();
  }, []);
  useEffect(() => {
    const listening = listen<string>(
      ARTIFACT_DELETED_EVENT,
      ({ payload: id }) => {
        const previous = sessionsRef.current;
        const updated = previous.map((session) =>
          removeArtifactCard(session, id),
        );
        if (updated.some((session, index) => session !== previous[index])) {
          sessionsRef.current = updated;
          setSessions(updated);
        }
        setAnteOverviewDocument((current) => (current === id ? null : current));
      },
    );
    return () => {
      void listening.then((unlisten) => unlisten());
    };
  }, []);
  const [anteActivity, setAnteActivity] =
    useState<AnteActivitySelection | null>(null);
  // A launched session or a document open over the overview's list. Hiding
  // the overview leaves them, so it opens on its list again.
  const [anteShownSession, setAnteShownSession] = useState<string | null>(null);
  const [anteOverviewDocument, setAnteOverviewDocument] = useState<
    string | null
  >(null);
  useEffect(() => {
    if (anteOverviewOpen) return;
    setAnteShownSession(null);
    setAnteOverviewDocument(null);
  }, [anteOverviewOpen]);
  // Whether the shown session, rather than the Ante's chat, holds focus.
  const [anteShownSessionFocused, setAnteShownSessionFocused] = useState(false);
  const shownAnteSessionId =
    anteViewId && anteOverviewOpen && anteShownSession
      ? anteShownSession
      : undefined;
  const shownAnteSessionIdRef = useRef(shownAnteSessionId);
  shownAnteSessionIdRef.current = shownAnteSessionId;
  // A turn's activity shows on the overview's Activity tab; picking the shown
  // one again clears it.
  const onShowAnteActivity = useCallback(
    (sessionId: string, turnId: string, blocks: Block[]) => {
      const shown =
        anteOverviewOpenRef.current &&
        anteOverviewTabRef.current === "activity";
      setAnteShownSession(null);
      setAnteOverviewDocument(null);
      setAnteOverviewTab("activity");
      setAnteOverviewOpen(true);
      setAnteActivity((previous) =>
        shown && previous?.sessionId === sessionId && previous.turnId === turnId
          ? null
          : { sessionId, turnId, blocks },
      );
    },
    [],
  );
  const anteViewIdRef = useRef(anteViewId);
  anteViewIdRef.current = anteViewId;
  const anteViewRequest = useRef(0);
  const closeAnteView = useCallback(() => {
    anteViewRequest.current += 1;
    anteViewIdRef.current = null;
    saveOpenAnte(undefined);
    setAnteViewId(null);
    setAnteActivity(null);
  }, []);
  const [composerFocused, setComposerFocused] = useState(() => {
    if (windowTransfer) return true;
    if (!resumed) return false;
    const tab =
      resumed.tabs.find((entry) => entry.id === resumed.activeTabId) ??
      resumed.tabs[0];
    return (
      !!tab && resumed.sessions.some((session) => session.id === tab.focusedId)
    );
  });
  const [composerFocusToken, setComposerFocusToken] = useState(0);
  /** Tab id -> project name, kept in sync with the rendered title tabs. */
  const tabProjectsRef = useRef(new Map<string, string>());
  const displayedTabNavigation = useRef<{
    tabs: readonly TitleTab[];
    activeId: string;
    select?: (id: string) => void;
  }>({ tabs: [], activeId: "" });
  const projectOfTab = useCallback(
    (id: string) => tabProjectsRef.current.get(id),
    [],
  );
  const [projectRailOpen, setProjectRailOpen] = useState(loadProjectRailOpen);
  const [sessionSidebarOpen, setSessionSidebarOpen] = useState(
    loadSessionSidebarOpen,
  );
  // Settings keep their own nav in the rail slot, so the sidebar toggles
  // collapse that nav instead of the project rail or the session sidebar.
  const [settingsRailOpen, setSettingsRailOpen] = useState(true);
  const tabCloseScope = "project" as const;
  const currentProjectDock = findProjectTerminal(projectTerminals, projectCwd);
  const dockVisible = !!currentProjectDock?.open;
  const [filesSearchOpen, setFilesSearchOpen] = useState(false);
  const [searchFocusToken, setSearchFocusToken] = useState(0);
  const [searchViewOpen, setSearchViewOpen] = useState(false);
  const [searchViewFocusToken, setSearchViewFocusToken] = useState(0);
  const [inboxViewOpen, setInboxViewOpen] = useState(false);
  const [linkedWorkItemPanels, setLinkedWorkItemPanels] = useState<
    ReadonlyMap<string, LinkedWorkItemPanelState>
  >(() => new Map());
  const linkedWorkItemPanelRequest = useRef(0);
  const closeLinkedWorkItemPanel = useCallback((sessionId: string) => {
    linkedWorkItemPanelRequest.current += 1;
    setLinkedWorkItemPanels((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Map(current);
      next.delete(sessionId);
      return next;
    });
  }, []);
  const [inboxAskPortal, setInboxAskPortal] =
    useState<InboxSessionPortal | null>(null);
  const openingInboxSessions = useRef(new Map<string, Promise<string>>());
  const [notesViewOpen, setNotesViewOpen] = useState(false);
  const [automationsViewOpen, setAutomationsViewOpen] = useState(false);
  const [marketsViewOpen, setMarketsViewOpen] = useState(false);
  // H-2: a clicked alert notification opens Markets at its coin/address.
  const [marketsFocus, setMarketsFocus] = useState<MarketsFocus | null>(null);
  // I-4 quick actions: what Notes / Automations should show when they open.
  const [notesFocus, setNotesFocus] = useState<NotesFocus | null>(null);
  const [automationsFocus, setAutomationsFocus] =
    useState<AutomationsFocus | null>(null);
  const [menuBarError, setMenuBarError] = useState<string | null>(null);
  // Markets is offered only while the `ante-markets` MCP server is configured.
  const marketsGate = useMarketsGate();
  const marketsNavigable = marketsGate.state === "enabled";
  const [openAppViews, setOpenAppViews] = useState<AppView[]>([]);
  // Antes open as title tabs in the inset layout, by Ante id.
  const [openAnteTabs, setOpenAnteTabs] = useState<string[]>([]);
  const [titleTabOrder, setTitleTabOrder] = useState(() =>
    tabs.map((tab) => tab.id),
  );
  const activeAppView: AppView | undefined = searchViewOpen
    ? "search"
    : inboxViewOpen
      ? "inbox"
      : notesViewOpen
        ? "notes"
        : automationsViewOpen
          ? "automations"
          : marketsViewOpen
            ? "markets"
            : undefined;
  const rememberAppView = useCallback((view: AppView) => {
    setOpenAppViews((current) =>
      current.includes(view) ? current : [...current, view],
    );
  }, []);
  const [inspectedWorkerId, setInspectedWorkerId] = useState<string | null>(
    null,
  );
  // Set while the lead's tab is still opening; the agent tab lands on the
  // commit that brings it in.
  const [workerDetailRequest, setWorkerDetailRequest] = useState<{
    leadId: string;
    workers: OrchestrationWorkerDetail[];
  } | null>(null);
  const orchestrationRuns = useSyncExternalStore(
    orchestrator.subscribe,
    orchestrator.snapshot,
    orchestrator.snapshot,
  );
  const notesEnabled = useSyncExternalStore(
    subscribeNotesEnabled,
    loadNotesEnabled,
    () => true,
  );
  const liveAgentsEnabled = useSyncExternalStore(
    subscribeLiveAgentsEnabled,
    loadLiveAgentsEnabled,
    () => true,
  );
  const [collapsedProjectRailMode, setCollapsedProjectRailMode] =
    useState<CollapsedProjectRailMode>(loadCollapsedProjectRailMode);
  const workspaceLayout = useSyncExternalStore(
    subscribeInsetLayout,
    loadWorkspaceLayout,
    () => "classic" as const,
  );
  const insetLayout = workspaceLayout !== "classic";
  const roam = workspaceLayout === "roam";
  const [insetRailHost, setInsetRailHost] = useState<HTMLDivElement | null>(
    null,
  );
  // Where Settings puts its breadcrumb and actions in the inset title bar.
  const [settingsHeaderHost, setSettingsHeaderHost] =
    useState<HTMLDivElement | null>(null);
  const insetLayoutRef = useRef(insetLayout);
  insetLayoutRef.current = insetLayout;
  // The inset layout's project tools beside the card.
  const [rightPanelHost, setRightPanelHost] = useState<HTMLDivElement | null>(
    null,
  );
  const [rightPanelOpen, setRightPanelOpenState] = useState(loadRightPanelOpen);
  const [rightPanelTab, setRightPanelTabState] =
    useState<RightPanelTab>(loadRightPanelTab);
  // A closed panel keeps its contents until it has slid out.
  const [rightPanelClosing, setRightPanelClosing] = useState(false);
  const rightPanelOpenRef = useRef(rightPanelOpen);
  rightPanelOpenRef.current = rightPanelOpen;
  const showRightPanel = useCallback((tab: RightPanelTab) => {
    setRightPanelTabState(tab);
    saveRightPanelTab(tab);
    setRightPanelOpenState(true);
    setRightPanelClosing(false);
    saveRightPanelOpen(true);
  }, []);
  const onToggleRightPanel = useCallback(() => {
    const next = !rightPanelOpenRef.current;
    rightPanelOpenRef.current = next;
    saveRightPanelOpen(next);
    setRightPanelOpenState(next);
    setRightPanelClosing(!next);
  }, []);
  // Its handle sits on the left edge, so dragging left widens it.
  const rightPanelResize = useDragResize({
    direction: "left",
    min: RIGHT_PANEL_WIDTH_MIN,
    max: () =>
      Math.min(RIGHT_PANEL_WIDTH_MAX, Math.floor(window.innerWidth * 0.5)),
    defaultWidth: RIGHT_PANEL_WIDTH_DEFAULT,
    initial: loadRightPanelWidth(),
    onCommit: saveRightPanelWidth,
  });
  const rightPanelRef = useRef<HTMLDivElement | null>(null);
  const setRightPanelPane = rightPanelResize.setPaneRef;
  const setRightPanelRef = useCallback(
    (el: HTMLDivElement | null) => {
      rightPanelRef.current = el;
      setRightPanelPane(el);
    },
    [setRightPanelPane],
  );
  const rightPanelAnimation = useRef<Animation | null>(null);
  const endRightPanelTransition = useRef<(() => void) | null>(null);
  const rightPanelWasOpen = useRef(rightPanelOpen);
  useLayoutEffect(() => {
    applyInsetLayout(insetLayout);
  }, [insetLayout]);
  // The title bar's navigation spans the open rail, so its tabs line up with
  // the card. Written straight to the shell to follow a rail drag per frame.
  useLayoutEffect(() => {
    const host = insetRailHost;
    const shell = host?.closest<HTMLElement>(".inset-shell");
    if (!host || !shell) return;
    const sync = () =>
      shell.style.setProperty("--inset-rail-width", `${host.offsetWidth}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(host);
    return () => {
      observer.disconnect();
      shell.style.removeProperty("--inset-rail-width");
    };
  }, [insetRailHost]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsReturnViewRef = useRef({
    search: false,
    inbox: false,
    notes: false,
    automations: false,
    markets: false,
  });
  const [updateNotice, setUpdateNotice] = useState(installedUpdate);
  const [whatsNewVersion, setWhatsNewVersion] = useState<string | null>(null);
  const antesEnabled = useSyncExternalStore(
    subscribeAntesEnabled,
    loadAntesEnabled,
    () => true,
  );
  const antesSnap = useSyncExternalStore(subscribeAntes, antesSnapshot);
  // A deleted Ante, or Antes turned off, drop their tabs.
  const shownAnteTabs = useMemo(
    () =>
      insetLayout && antesEnabled
        ? openAnteTabs.filter((anteId) => findAnte(anteId))
        : [],
    // The roster is read through its snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [insetLayout, antesEnabled, openAnteTabs, antesSnap],
  );
  useLayoutEffect(() => {
    if (!insetLayout) return;
    setTitleTabOrder((order) =>
      reconcileTitleTabOrder(order, [
        ...tabs.map((tab) => tab.id),
        ...openAppViews.map(appViewTabId),
        ...shownAnteTabs.map(anteTabId),
      ]),
    );
  }, [insetLayout, tabs, openAppViews, shownAnteTabs]);
  /** An Ante hides the terminal, so reaching for one leaves it. */
  const leaveCoveringAnte = useCallback(() => {
    if (anteViewIdRef.current) closeAnteView();
  }, [closeAnteView]);
  const [providerSignInRequest, setProviderSignInRequest] = useState<{
    key: string;
    sessionId: string;
    harness: HarnessId;
  } | null>(null);
  const seenProviderSignInRequestsRef = useRef<Set<string> | null>(null);
  const seenProviderSignInRequests =
    seenProviderSignInRequestsRef.current ??
    (seenProviderSignInRequestsRef.current = new Set(
      sessions.flatMap((session) => {
        if (
          !supportsHarnessLogin(session.harness) ||
          !latestTurnNeedsHarnessLogin(session.blocks)
        ) {
          return [];
        }
        return [providerSignInRequestKey(session)];
      }),
    ));
  const [settingsSection, setSettingsSection] =
    useState<SettingsSectionId>(loadSettingsSection);
  const [settingsAnchor, setSettingsAnchor] = useState<SettingsAnchor | null>(
    null,
  );
  const [notificationProjectPath, setNotificationProjectPath] = useState<
    string | null
  >(null);
  const [notificationSettingsRequest, setNotificationSettingsRequest] =
    useState(0);
  const [editorNavigation, setEditorNavigation] =
    useState<EditorNavigationTarget | null>(null);
  const editorNavigationToken = useRef(0);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [filePickerInitialQuery, setFilePickerInitialQuery] = useState("");
  const [filePickerResetToken, setFilePickerResetToken] = useState(0);
  const [dirtyFiles, setDirtyFiles] = useState<Set<string>>(
    () => new Set(windowTransfer?.dirtyFileIds ?? []),
  );
  // Not carried across a window transfer the way dirty state is: the editor
  // re-lints whatever it mounts, so the counts rebuild themselves.
  const [fileErrorCounts, setFileErrorCounts] = useState<Map<string, number>>(
    () => new Map(),
  );
  const [history, setHistory] = useState<SessionSummary[]>(() => bootHistory);
  // Sync only an explicit Desktop integration preference. Unset profiles are untouched.
  useEffect(() => {
    void syncAppToolsMcp();
  }, []);
  // One-time: installs already using another harness keep it visible.
  useEffect(() => {
    migrateShowOtherHarnesses(history.map((row) => row.harness));
  }, [history]);
  const [, refreshRemoteTabTitles] = useState(0);
  useEffect(() => {
    const updated = () => refreshRemoteTabTitles((value) => value + 1);
    window.addEventListener(REMOTE_HISTORY_UPDATED, updated);
    return () => window.removeEventListener(REMOTE_HISTORY_UPDATED, updated);
  }, []);
  const [storedLinkedSessions, setStoredLinkedSessions] = useState<
    SessionSummary[]
  >(() => bootHistory.filter((session) => session.linkedWorkItem));
  /**
   * Projects whose rows are already in `history`. This has to be state, not a
   * ref: `sidebarCwd` is derived during render, so the frame that first shows
   * a new project must already know the listing has not arrived yet.
   */
  const btwRequestsRef = useRef(
    new Map<string, { sessionId: string; controller: AbortController }>(),
  );
  const [loadedProjects, setLoadedProjects] = useState<ReadonlySet<string>>(
    () =>
      bootHistoryCwd
        ? new Set([normalizeProjectPath(bootHistoryCwd)])
        : new Set(),
  );
  const loadedProjectsRef = useRef(loadedProjects);
  loadedProjectsRef.current = loadedProjects;
  /** Project whose listing failed, so the error cannot leak to another one. */
  const [historyErrorCwd, setHistoryErrorCwd] = useState<string | null>(null);

  const linkedSessionUpdatesRef = useRef<
    ReadonlyMap<string, LinkedSessionUpdate>
  >(new Map());
  const linkedWorkItemActivityFetches = useRef(new Map<string, number>());
  const queueDispatchingRef = useRef(new Set<string>());
  const [queueDispatchVersion, setQueueDispatchVersion] = useState(0);
  const mobileUsageActions = useRef<{ resume: (id: string, phoneTriggered?: boolean, commandId?: string) => Promise<boolean>; automatic: (id: string, enabled: boolean, phoneTriggered?: boolean, commandId?: string) => void } | null>(null);
  const mobileUsagePending = useRef(new Set<string>());
  const usageResumingRef = useRef(new Set<string>());
  const usageResetLookups = useRef(new WeakSet<UsageLimit>());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const dirtyFilesRef = useRef(dirtyFiles);
  dirtyFilesRef.current = dirtyFiles;
  useEffect(() => keepDraftsOf(dirtyFiles), [dirtyFiles]);
  // A chat without a message that is closed was never saved: what was typed there is not asked about any more.
  const chatsBefore = useRef(sessions);
  useEffect(() => {
    const open = new Set(sessions.map(({ id }) => id));
    for (const chat of chatsBefore.current) if (!open.has(chat.id) && isBlankSession(chat)) chatIsGone(chat.id);
    chatsBefore.current = sessions;
  }, [sessions]);
  const projectTerminalsRef = useRef(projectTerminals);
  projectTerminalsRef.current = projectTerminals;
  const projectTerminalFocusedRef = useRef(projectTerminalFocused);
  projectTerminalFocusedRef.current = projectTerminalFocused;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  useLayoutEffect(() => commitTabSwitch(activeTabId), [activeTabId]);

  useLayoutEffect(() => {
    const migration = detachAnteTabs(
      tabs,
      sessions,
      activeTabId,
      projectCwd,
      (cwd) => newDefaultSession(cwd),
    );
    if (!migration) return;
    tabsRef.current = migration.tabs;
    sessionsRef.current = [...sessions, ...migration.addedSessions];
    setTabs(migration.tabs);
    setSessions(sessionsRef.current);
    setActiveTabIdState(migration.activeTabId);
    if (migration.agentViewId) {
      anteViewIdRef.current = migration.agentViewId;
      setAnteViewId(migration.agentViewId);
    }
  }, [tabs, sessions, activeTabId, projectCwd]);

  const projectWorktree = useWorktreeFocus(projectCwd);
  /** Tab or session id -> the workspace it was opened or moved in. A tab
   * belongs to the workspace it was opened in, whatever worktree it runs in:
   * opening a session, or moving one from its composer, never switches the
   * workspace. Unpinned tabs (restored ones) group by their own worktree. */
  // Only the default workspace's tabs were saved, so every restored tab
  // belongs to it, including one its composer moved to a worktree.
  const [restoredPins] = useState(
    () =>
      new Map(
        tabs.flatMap((tab) => {
          const project = workspaceTabCwd(tab, sessions);
          return project && !isRemoteProjectPath(project)
            ? [[tab.id, project] as const]
            : [];
        }),
      ),
  );
  const workspacePins = useRef(restoredPins);
  const tabWorkspace = useCallback(
    (tab: WorkspaceTab, list: readonly Session[]) => {
      const pinnedTab = workspacePins.current.get(tab.id);
      if (pinnedTab) return pinnedTab;
      for (const id of leafIds(tab.layout)) {
        const pinned = workspacePins.current.get(id);
        if (pinned) return pinned;
      }
      return workspaceTabWorktree(tab, list);
    },
    [],
  );
  const tabWorktreeOf = useCallback(
    (tab: WorkspaceTab) => tabWorkspace(tab, sessionsRef.current),
    [tabWorkspace],
  );
  /** Saved tabs: the app reopens on each project's default workspace, so
   * tabs from other worktrees close with it instead of piling up. */
  const keepWorkspaceTab = useCallback(
    (tab: WorkspaceTab) => {
      const project = workspaceTabCwd(tab, sessionsRef.current);
      if (!project || isRemoteProjectPath(project)) return true;
      const workspace = tabWorkspace(tab, sessionsRef.current);
      return !workspace || sameProjectPath(workspace, project);
    },
    [tabWorkspace],
  );

  const workspaceNavigation = useWorkspaceNavigation({
    project: projectCwd,
    activeTabId,
    tabs,
    sessions,
    pins: workspacePins.current,
    tabWorkspace,
    moveSession: (id, tree, isCurrent) =>
      onWorktreeChange(id, tree, false, isCurrent),
    activateTab: (id) => {
      if (tabsRef.current.some((tab) => tab.id === id)) {
        activateTab(id, undefined, "workspace");
      } else {
        // A newly created tab has not rendered into tabsRef yet.
        closeAnteView();
        setActiveTabIdState(id);
        setComposerFocused(true);
      }
    },
    createTab: (project, focus) => createWorkspaceTab(project, focus),
  });
  // Every ordinary tab activation supersedes an unfinished workspace request,
  // including opening a session in the same tab or selecting a project.
  const setActiveTabId = useCallback(
    (id: string) => {
      workspaceNavigation.cancel();
      closeAnteView();
      setActiveTabIdState(id);
    },
    [workspaceNavigation.cancel, closeAnteView],
  );

  const projectCwdRef = useRef(projectCwd);
  projectCwdRef.current = projectCwd;
  const searchViewOpenRef = useRef(searchViewOpen);
  searchViewOpenRef.current = searchViewOpen;
  const inboxViewOpenRef = useRef(inboxViewOpen);
  inboxViewOpenRef.current = inboxViewOpen;
  const foregroundSurfaceRef = useRef<{
    workspaceVisible: boolean;
    standaloneSessionId?: string;
    /** A session shown beside the Ante's chat. */
    sideSessionId?: string;
  }>({ workspaceVisible: true });
  foregroundSurfaceRef.current = {
    workspaceVisible:
      !searchViewOpen &&
      !inboxViewOpen &&
      !notesViewOpen &&
      !automationsViewOpen &&
      !marketsViewOpen &&
      !settingsOpen &&
      !anteViewId,
    standaloneSessionId: inboxViewOpen
      ? inboxAskPortal?.sessionId
      : !searchViewOpen &&
          !notesViewOpen &&
          !automationsViewOpen &&
          !marketsViewOpen &&
          !settingsOpen
        ? (anteViewId ?? undefined)
        : undefined,
    sideSessionId:
      !inboxViewOpen &&
      !searchViewOpen &&
      !notesViewOpen &&
      !automationsViewOpen &&
      !marketsViewOpen &&
      !settingsOpen
        ? shownAnteSessionId
        : undefined,
  };
  const notesViewOpenRef = useRef(notesViewOpen);
  notesViewOpenRef.current = notesViewOpen;
  const automationsViewOpenRef = useRef(automationsViewOpen);
  automationsViewOpenRef.current = automationsViewOpen;
  const marketsViewOpenRef = useRef(marketsViewOpen);
  marketsViewOpenRef.current = marketsViewOpen;
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const sessionNavigationIdsRef = useRef<readonly string[]>([]);
  const filePickerOpenRef = useRef(filePickerOpen);
  filePickerOpenRef.current = filePickerOpen;
  const whatsNewVersionRef = useRef(whatsNewVersion);
  whatsNewVersionRef.current = whatsNewVersion;
  useEffect(() => {
    const liveSessionIds = new Set(sessions.map((session) => session.id));
    for (const [key, request] of btwRequestsRef.current) {
      if (liveSessionIds.has(request.sessionId)) continue;
      request.controller.abort();
      btwRequestsRef.current.delete(key);
    }
  }, [sessions]);

  useEffect(
    () => () => {
      for (const request of btwRequestsRef.current.values()) {
        request.controller.abort();
      }
      btwRequestsRef.current.clear();
      void stopHarnessTextPrompts();
    },
    [],
  );

  useEffect(() => {
    if (!notesEnabled) setNotesViewOpen(false);
  }, [notesEnabled]);

  // Removing the markets server closes the view instead of leaving a dead
  // entry. While the first check runs the view is left alone.
  useEffect(() => {
    if (marketsGate.state === "disabled") setMarketsViewOpen(false);
  }, [marketsGate.state]);

  useEffect(
    () =>
      preloadNavigationWhenIdle([
        InboxView.preload,
        LinkedWorkItemPanel.preload,
        AutomationsView.preload,
        listAutomations,
        ...(notesEnabled ? [NotesView.preload, loadNotes] : []),
      ]),
    [notesEnabled],
  );

  // Surface pending project settings in the sidebar without interrupting startup.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void listAutomations()
        .catch(() => [])
        .then((automations) =>
          listProjectFilesOnce([
            ...automations.filter((a) => a.enabled).map((a) => a.worktreeCwd ?? a.cwd),
            ...mobileProjectPaths(),
          ]),
        )
        .catch(() => undefined);
    }, 4_000);
    return () => window.clearTimeout(timer);
  }, []);

  const projectReturnRef = useRef<ProjectReturnMemory>(
    resumed?.projectReturnMemory ?? new Map(),
  );
  const readProjectReturnMemory = useCallback(() => {
    projectReturnRef.current = reconcileProjectReturn({
      memory: projectReturnRef.current,
      tabs: tabsRef.current,
      sessions: sessionsRef.current,
      activeTabId: activeTabIdRef.current,
    });
    return projectReturnRef.current;
  }, []);
  useEffect(() => {
    readProjectReturnMemory();
  }, [activeTabId, tabs, sessions, readProjectReturnMemory]);

  const tabVisitRef = useRef(emptyTabVisitHistory(activeTabId));
  const tabVisitFromHistoryRef = useRef(false);
  const [tabVisitNav, setTabVisitNav] = useState({
    canBack: false,
    canForward: false,
  });
  const turnGen = useRef(new Map<string, number>());
  const editedResends = useRef(createEditedResendCoordinator()).current;
  const lastPersisted = useRef(new Map<string, string>());
  const lastBoundProvider = useRef(new Map<string, string>());
  const lastPersistedUserBlock = useRef(new Map<string, string>());
  const inFlightSyncKey = useRef<string | null>(null);
  const sawInFlight = useRef(false);
  const workspaceSyncKey = useRef<string | null>(null);
  const latestWorkspaceSnapshot = useRef<unknown>(null);
  const observedSessions = useRef(new Map<string, Session>());
  const pendingPersist = useRef(new Set<string>());
  /** Saves what a removal or a move held back. Set below, where saving is. */
  const holdReleased = useRef((_ids: ReadonlySet<string>): void => undefined);
  const chatHolds = useRef(createChatHolds((ids) => holdReleased.current(ids))).current;
  const loadedSessionCache = useRef(new Map<string, Session>());
  const sessionLoads = useRef(new Map<string, Promise<Session | null>>());
  const sessionLoadEpochs = useRef(new Map<string, number>());
  const openingSessionIds = useRef(new Set<string>());
  const activeSessionPrefetch = useRef<Promise<Session | null> | null>(null);
  const [transcriptPool] = useState(() => new TranscriptPool());
  // Visible output advances per frame; hidden streams keep their own cadence.
  const [harnessEvents] = useState<HarnessEventQueue>(
    () =>
      new HarnessEventQueue(
        (sessionId) => {
          const tab = tabsRef.current.find(
            (entry) => entry.id === activeTabIdRef.current,
          );
          // Standalone conversations live outside the workspace tab tree.
          return (
            foregroundSurfaceRef.current.standaloneSessionId === sessionId ||
            foregroundSurfaceRef.current.sideSessionId === sessionId ||
            (foregroundSurfaceRef.current.workspaceVisible &&
              !!tab &&
              (leafIds(tab.layout).includes(sessionId) ||
                tab.editorPanes.some((pane) =>
                  pane.files.some(
                    (file) =>
                      file.id === pane.activeFileId &&
                      file.agent?.sessionId === sessionId,
                  ),
                )))
          );
        },
        (batches) => {
          const previous = sessionsRef.current;
          const textOnly = [...batches.values()].every((events) =>
            events.every(
              (event) => event.type === "message.delta" || event.type === "reasoning.delta",
            ),
          );
          const next = sessionState.update(
            (current) => {
              const updated = current.map((session) => {
                const events = batches.get(session.id);
                if (!events) return session;
                const updated = applyHarnessEvents(session, events);
                noteStreamApplied(
                  session.blocks, updated.blocks, events,
                  harnessEvents.isForeground(session.id),
                );
                return updated;
              });
              return updated.some(
                (session, index) => session !== current[index],
              )
                ? updated
                : current;
            },
            textOnly,
          );
          if (!textOnly && next !== previous) syncDockBadge(next);
        },
      ),
  );
  // Cap warm agent CLIs, sparing the conversations on screen.
  useEffect(() => {
    configureHarnessIdlePark({
      limit: loadIdleAgentLimit,
      keep: harnessEvents.isForeground,
      // What memory pressure may not stop. Anything this cannot tell stays.
      protect: (sessionId) => {
        const session = sessionsRef.current.find((entry) => entry.id === sessionId);
        return (
          !session ||
          !!session.busy ||
          sessionNeedsInput(session) ||
          !!session.queuedMessages?.length ||
          session.blocks.some((block) => block.tool?.background && block.tool.status === "running")
        );
      },
    });
  }, [harnessEvents]);
  // The app-wide running-turn limit lives in the backend, shared by every
  // window; each window hands it the saved setting once it opens (Settings
  // pushes changes itself).
  useEffect(() => {
    void configureTurnSlots(
      runningAgentTurnSlotLimits(loadRunningAgentLimits()),
    ).catch(() => undefined);
  }, []);
  const skipForgetSessionIds = useRef(new Set<string>());
  const importedSessionsApplied = useRef(false);
  const projectLocationSyncs = useRef(
    new Map<string, ReturnType<typeof synchronizeProjectLocation>>(),
  );
  const submitAfterProjectSyncRef = useRef<Submit>(() => false);
  // The origin each running turn was granted at submit time (G4): app calls read this.
  const turnGrants = useRef(new TurnGrants());

  useEffect(() => {
    for (const project of recents) {
      void rememberProjectLocation(project.path).catch(() => undefined);
    }
  }, [recents]);

  useEffect(() => {
    if (importedSessionsApplied.current) return;
    const imported = windowTransfer?.sessions ?? resumed?.sessions;
    if (!imported?.length) return;
    importedSessionsApplied.current = true;
    for (const session of imported) {
      observedSessions.current.set(session.id, session);
      lastPersisted.current.set(session.id, persistFingerprint(session));
      const userId = lastUserBlockId(session);
      if (userId) lastPersistedUserBlock.current.set(session.id, userId);
      if (session.providerSessionId) {
        lastBoundProvider.current.set(session.id, session.providerSessionId);
      }
    }
  }, [windowTransfer, resumed]);

  const flushHarnessEvents = harnessEvents.flush;
  const flushForegroundHarnessEvents = harnessEvents.flushForeground;

  const stopSessionForRemoval = useCallback(
    async (sessionId: string): Promise<Session | undefined> => {
      await orchestrator.stopForSession(sessionId);
      const open = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (!open?.busy) return open;

      turnGen.current.set(sessionId, (turnGen.current.get(sessionId) ?? 0) + 1);
      turnGrants.current.end(sessionId);
      reportTurnBoundary(sessionId, "end");
      flushHarnessEvents();
      await Promise.all(
        sessionChildHarnesses(open).map(async (harness) => {
          await cancelHarnessTurn(harness, sessionId).catch(() => undefined);
          await stopHarnessSession(harness, sessionId);
        }),
      );
      await finishSessionTurn(sessionId, sessionWorkCwd(open));
      flushHarnessEvents();
      return sessionsRef.current.find((session) => session.id === sessionId);
    },
    [flushHarnessEvents],
  );

  const enqueueHarnessEvent = harnessEvents.enqueue;

  useEffect(() => {
    if (resumed?.sessions.length) bindResumedSessions(resumed.sessions);
    const stopBridge = startHarnessBridge();
    const reap = () => {
      if (isAppQuitting()) return;
      void persistQuitState(
        sessionsRef.current,
        tabsRef.current,
        activeTabIdRef.current,
        projectCwdRef.current,
        readProjectReturnMemory(),
        "unload",
        projectTerminalsRef.current,
        lastDockSideRef.current ?? undefined,
      ).finally(() => {
        void reapWindowRuntime(
          sessionsRef.current,
          tabsRef.current,
          projectTerminalsRef.current,
        );
      });
    };
    window.addEventListener("pagehide", reap);
    window.addEventListener("beforeunload", reap);
    return () => {
      window.removeEventListener("pagehide", reap);
      window.removeEventListener("beforeunload", reap);
      stopBridge();
      harnessEvents.cancelScheduled();
    };
  }, [resumed, readProjectReturnMemory, harnessEvents]);

  useEffect(() => {
    let cancelled = false;
    // Retain known existing Ante threads before hiding their original entries.
    // Sending a turn uses the same migration lock, so it can safely overlap.
    void (async () => {
      for (const ante of listAntes()) {
        if (cancelled) return;
        if (!ante.sessionId) continue;
        try {
          const session =
            sessionsRef.current.find((s) => s.id === ante.sessionId) ??
            (await getSession(ante.sessionId));
          if (
            !session ||
            cancelled ||
            sessionsRef.current.find((s) => s.id === session.id)?.busy
          )
            continue;
          const cwd = sessionWorkCwd(session);
          if (!cwd || cwd === "~") continue;
          const threadIds = new Set<string>();
          if (session.harness === "codex" && session.providerSessionId)
            threadIds.add(session.providerSessionId);
          for (const block of session.blocks) {
            for (const thread of block.btwThreads ?? []) {
              if (
                (thread.harness ?? session.harness) === "codex" &&
                thread.providerThreadId
              )
                threadIds.add(thread.providerThreadId);
            }
          }
          for (const threadId of threadIds) {
            if (cancelled) return;
            await migrateAnteCodexSession({
              sessionId: session.id,
              threadId,
              cwd,
              providerAccountId: session.providerAccountId,
            });
          }
        } catch (error) {
          // Keep the original context intact; the next native operation retries.
          console.warn("Could not migrate saved Ante Codex context", error);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [antesSnap]);

  useEffect(() => {
    void probeHarnessAvailability();
    // Only the harnesses already in this window. Probing every installed CLI
    // at boot left unused agents (especially Pi) running in the background.
    const harnesses = [
      ...new Set(sessionsRef.current.map((session) => session.harness)),
    ];
    void refreshHarnessCatalogs(harnesses).then(() => {
      setSessions((prev) =>
        prev.map((session) => {
          if (!isLiveHarness(session.harness)) return session;
          const resolved = resolveModel(session.harness, session.model);
          const modelSettings = mergeModelSettings(
            resolved,
            session.modelSettings,
          );
          if (
            resolved.id === session.model &&
            sameSettings(modelSettings, session.modelSettings)
          ) {
            return session;
          }
          return { ...session, model: resolved.id, modelSettings };
        }),
      );
    });
  }, []);

  // A stale id falls back within the project, never to another project's tab.
  const activeTab =
    tabs.find((t) => t.id === activeTabId) ??
    filterTabsForProject(tabs, sessions, projectCwd)[0] ??
    tabs[0];
  const active =
    sessions.find((session) => session.id === activeTab?.focusedId) ??
    sessions.find(
      (session) => activeTab && leafIds(activeTab.layout).includes(session.id),
    );
  const anteViewSession = anteViewId
    ? sessions.find((session) => session.id === anteViewId)
    : undefined;
  const anteCovers = !!anteViewId;
  // The open Ante's title tab, in the inset layout.
  const anteViewTabId = useMemo(() => {
    const anteId = anteViewId ? anteForSession(anteViewId)?.id : undefined;
    return anteId ? anteTabId(anteId) : undefined;
    // The roster is read through its snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anteViewId, antesSnap]);
  const activeTabSessionIds = activeTab ? leafIds(activeTab.layout) : [];
  const activeLinkedWorkItemPanel = activeTab
    ? (linkedWorkItemPanels.get(activeTab.focusedId) ??
      [...linkedWorkItemPanels.values()]
        .reverse()
        .find((panel) => activeTabSessionIds.includes(panel.sessionId)) ??
      null)
    : null;

  // Panels are tab-local UI. Keep mounted panels alive while their tab is in
  // the workspace so switching away preserves the fetched issue and its UI
  // state, then discard them when their session leaves every open tab.
  useEffect(() => {
    const openSessionIds = new Set(tabs.flatMap((tab) => leafIds(tab.layout)));
    setLinkedWorkItemPanels((current) => {
      if ([...current.keys()].every((id) => openSessionIds.has(id))) {
        return current;
      }
      return new Map([...current].filter(([id]) => openSessionIds.has(id)));
    });
  }, [tabs]);

  const sessionDefaults = active ?? sessions[0];

  useEffect(() => {
    const openSessionForAddToChat = (event: Event) => {
      const detail = (event as CustomEvent<AddToChatRequest>).detail;
      if (!detail?.text) return;

      const result = applyAddToChatRequest({
        sessions: sessionsRef.current,
        tabs: tabsRef.current,
        activeTabId: activeTabIdRef.current,
        projectCwd: projectCwdRef.current,
        fallbackCwd: sessionDefaults?.cwd,
        defaultRuntimeMode: sessionDefaults?.runtimeMode,
        text: detail.text,
        mode: detail.mode,
      });
      if (!result) return;

      sessionsRef.current = result.sessions;
      tabsRef.current = result.tabs;
      setSessions(result.sessions);
      setTabs(result.tabs);
      setActiveTabId(result.activeTabId);
      setProjectTerminalFocused(false);
      setComposerFocused(true);
    };

    window.addEventListener(ADD_TO_CHAT_EVENT, openSessionForAddToChat);
    return () =>
      window.removeEventListener(ADD_TO_CHAT_EVENT, openSessionForAddToChat);
  }, [sessionDefaults?.cwd, sessionDefaults?.runtimeMode]);

  const activeSkillContext = active
    ? nativeSkillContextForSession(active)
    : null;
  const activeSkillCwd = activeSkillContext?.cwd;

  useEffect(() => {
    if (!activeSkillContext || !activeSkillCwd) return;
    warmNativeSkills(activeSkillContext);
  }, [activeSkillCwd, active?.id, active?.harness]);

  const activeFile = activeTab ? focusedFileTab(activeTab) : undefined;
  // An Ante belongs to no project, so its view keeps the project in place.
  const sidebarCwd =
    activeFile?.projectCwd ?? activeFile?.cwd ?? active?.cwd ?? projectCwd;
  const studio = useRoamStudio(roam && !settingsOpen, sidebarCwd);
  const roamAppearance = studio.layout;
  const sidebarCwdRef = useRef(sidebarCwd);
  sidebarCwdRef.current = sidebarCwd;
  // Each inset space is one project, so its Inbox, Notes and Automations (and
  // the Inbox dot) show that project's items; the classic layout shows all.
  const appViewScope =
    insetLayout && looksLikeProject(sidebarCwd) ? sidebarCwd : undefined;
  // What the workspace agent is told about where the user is.
  useEffect(() => {
    const agents = new Set(listAntes().flatMap((m) => m.sessionId ?? []));
    setWorkspaceSnapshot({
      project: looksLikeProject(sidebarCwd) ? sidebarCwd : undefined,
      projects: recents.map((recent) => recent.path),
      view: anteCovers
        ? "agent"
        : settingsOpen
          ? "settings"
          : (activeAppView ?? "workspace"),
      sessions: sessions
        .filter((session) => !agents.has(session.id) && !session.ephemeral)
        .map((session) => ({
          id: session.id,
          title: session.title,
          project: session.cwd,
          busy: !!session.busy,
        })),
    });
  }, [sidebarCwd, recents, anteCovers, settingsOpen, activeAppView, sessions]);
  const [sidebarTabSelection, setSidebarTabSelection] = useState<{
    project: string;
    tab: SidebarTabId;
  }>(() => ({
    project: pathKey(sidebarCwd),
    tab: loadProjectSidebarTab(sidebarCwd),
  }));
  const sidebarTab =
    sidebarTabSelection.project === pathKey(sidebarCwd)
      ? sidebarTabSelection.tab
      : loadProjectSidebarTab(sidebarCwd);
  const setSidebarTab = useCallback(
    (tab: SidebarTabId, project?: string) => {
      // Inset: Explorer and Changes open in the right panel; the sidebar stays
      // on the sessions.
      if (insetLayoutRef.current && (tab === "files" || tab === "changes")) {
        showRightPanel(tab);
        return;
      }
      const cwd = project ?? sidebarCwdRef.current;
      saveProjectSidebarTab(cwd, tab);
      setSidebarTabSelection({
        project: pathKey(cwd),
        tab: tab === "inbox" ? "sessions" : tab,
      });
    },
    [showRightPanel],
  );
  const sidebarCwdKey =
    sidebarCwd && sidebarCwd !== "~" ? normalizeProjectPath(sidebarCwd) : null;
  const historyFailed =
    sidebarCwdKey != null && historyErrorCwd === sidebarCwdKey;
  // True from the very first frame that shows a project we have never listed,
  // so the sidebar can stay blank instead of flashing "No sessions yet".
  const historyPending =
    sidebarCwdKey != null &&
    !loadedProjects.has(sidebarCwdKey) &&
    !historyFailed;
  const gitCwd =
    activeFile?.cwd ?? (active ? sessionWorkCwd(active) : sidebarCwd);
  const terminalCwd = newTerminalCwd({
    activeFile,
    session: active,
    fallback: sidebarCwd,
  });
  const gitCwdBranches = useProjectBranches(
    gitCwd,
    Boolean(gitCwd) && gitCwd !== "~" && !isRemoteProjectPath(sidebarCwd),
  );
  const explorerRootLabel =
    active?.worktreeCwd && sameProjectPath(gitCwd, sessionWorkCwd(active))
      ? active.branch || gitCwdBranches?.current || undefined
      : undefined;
  const remoteFilesProject = remoteProjectFor(sidebarCwd);
  // The host checkout the remote tab is aimed at — the attached session's
  // work path or a worktree picked before the first message.
  const remoteTabCheckout = remoteFilesProject
    ? remoteTabCwd(sidebarCwd, active?.id)
    : undefined;
  const filesCwd = remoteFilesProject
    ? isRemoteProjectPath(gitCwd)
      ? gitCwd
      : remotePath(
          remoteFilesProject.environmentId,
          remoteTabCheckout ??
            (gitCwd && gitCwd !== sidebarCwd ? gitCwd : remoteFilesProject.cwd),
        )
    : gitCwd;
  // Git follows the session's own work path (a linked worktree included),
  // never the terminal-following files cwd: a remote session working in a
  // separate worktree diffed the main checkout and showed "No file changes".
  const gitRootCwd = remoteFilesProject
    ? remoteSessionGitCwd(
        remoteFilesProject,
        gitCwd,
        sidebarCwd,
        remoteTabCheckout,
      )
    : gitCwd;
  const gitCwdRef = useRef(gitRootCwd);
  gitCwdRef.current = gitRootCwd;
  const projectBranches = useProjectBranches(
    sidebarCwd,
    Boolean(sidebarCwd) && sidebarCwd !== "~",
  );

  const nextBusySessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const session of sessions) {
      if (session.busy) {
        ids.add(session.id);
        if (session.orchestrationLeadId) ids.add(session.orchestrationLeadId);
      }
    }
    return ids;
  }, [sessions]);
  const busySessionIdsRef = useRef(nextBusySessionIds);
  if (!setsEqual(busySessionIdsRef.current, nextBusySessionIds)) {
    busySessionIdsRef.current = nextBusySessionIds;
  }
  const busySessionIds = busySessionIdsRef.current;

  /** Probe the active session's harness for its live model catalog whenever
   * the active harness changes. Catalogs load lazily (probing spawns a CLI
   * process) and the boot refresh runs before restored sessions land, so a
   * fresh session would otherwise show only the built-in fallback model
   * until the picker happened to be opened. Idempotent: refreshHarnessCatalogs
   * dedupes via hasLiveCatalog and its inflight map. */
  const activeHarness = active?.harness;
  useEffect(() => {
    if (!activeHarness || !isLiveHarness(activeHarness)) return;
    void refreshHarnessCatalogs([activeHarness]);
  }, [activeHarness]);

  // The footer's usage follows what is in view: under the inset layout a
  // Ante's tab keeps the footer, which then reads the Ante's model.
  const usageSource =
    insetLayout && anteViewSession ? anteViewSession : active;
  const usageProviders = useMemo(() => {
    if (
      usageSource?.harness === "claude" ||
      usageSource?.harness === "codex" ||
      usageSource?.harness === "opencode" ||
      usageSource?.harness === "devin"
    ) {
      return [usageSource.harness];
    }
    return [];
  }, [usageSource?.harness]);
  const usageSession = useMemo(() => {
    if (!usageSource) return undefined;
    return {
      id: usageSource.id,
      harness: usageSource.harness,
      model: usageSource.model,
      authRequired: latestTurnNeedsHarnessLogin(usageSource.blocks),
      providerAccountId:
        usageSource.providerAccountId ??
        (usageSource.blocks.some((block) => block.role === "user")
          ? DEFAULT_PROVIDER_ACCOUNT_ID
          : undefined),
    };
  }, [
    usageSource?.id,
    usageSource?.harness,
    usageSource?.model,
    usageSource?.blocks,
    usageSource?.providerAccountId,
  ]);
  const activeProviderSignInRequest = useMemo(() => {
    if (
      !active ||
      !supportsHarnessLogin(active.harness) ||
      !latestTurnNeedsHarnessLogin(active.blocks)
    ) {
      return null;
    }
    return {
      key: providerSignInRequestKey(active),
      sessionId: active.id,
      harness: active.harness,
    };
  }, [active]);
  useEffect(() => {
    if (!activeProviderSignInRequest) return;
    if (seenProviderSignInRequests.has(activeProviderSignInRequest.key)) {
      return;
    }
    seenProviderSignInRequests.add(activeProviderSignInRequest.key);
    setProviderSignInRequest(activeProviderSignInRequest);
  }, [activeProviderSignInRequest, seenProviderSignInRequests]);
  useEffect(() => {
    if (
      providerSignInRequest &&
      active?.id !== providerSignInRequest.sessionId
    ) {
      setProviderSignInRequest(null);
    }
  }, [active?.id, providerSignInRequest]);
  const runningTerminals = useMemo(() => {
    const files: FilePaneTab[] = [];
    const dock = findProjectTerminal(projectTerminals, projectCwd);
    if (dock) files.push(...dock.pane.files);
    for (const tab of tabs) {
      for (const pane of tab.terminalPanes ?? []) {
        files.push(...pane.files);
      }
    }
    return listRunningTerminals(files);
  }, [projectCwd, projectTerminals, tabs]);
  const runningTerminalOpen = useMemo(() => {
    const ids = new Set(runningTerminals.map((terminal) => terminal.id));
    if (
      currentProjectDock?.open &&
      currentProjectDock.pane.files.some((file) => ids.has(file.id))
    ) {
      return true;
    }
    const focused = activeTab ? focusedFileTab(activeTab) : undefined;
    return !!focused && ids.has(focused.id);
  }, [activeTab, currentProjectDock, runningTerminals]);

  const nextApprovalSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const session of sessions) {
      if (sessionNeedsInput(session)) {
        ids.add(session.id);
        if (session.orchestrationLeadId) ids.add(session.orchestrationLeadId);
      }
    }
    return ids;
  }, [sessions]);
  const approvalSessionIdsRef = useRef(nextApprovalSessionIds);
  if (!setsEqual(approvalSessionIdsRef.current, nextApprovalSessionIds)) {
    approvalSessionIdsRef.current = nextApprovalSessionIds;
  }
  const approvalSessionIds = approvalSessionIdsRef.current;
  const waitingRows = useMemo(() => waitingForSessions(sessions), [sessions]);
  const waitingFor = useStableValue(waitingRows);
  const anteNames = useMemo(
    () =>
      new Map(
        listAntes().flatMap((ante): [string, string][] =>
          ante.sessionId ? [[ante.sessionId, anteLook(ante).name]] : [],
        ),
      ),
    [antesSnap],
  );
  const attention = useAttentionInAllWindows(
    useAttentionChats(sessions, history, anteNames),
    history,
    anteNames,
  );

  const activeSessionId = inboxViewOpen
    ? inboxAskPortal?.sessionId
    : shownAnteSessionId && anteShownSessionFocused
      ? shownAnteSessionId
      : (anteViewSession?.id ?? active?.id);
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  // Sessions that belong in the UI: a habit's hidden run is not one of them,
  // and asks through its Ante's chat rather than on its own.
  const promptableSessions = useMemo(
    () => sessions.filter((session) => !session.ephemeral),
    [sessions],
  );
  useInputNotifications(promptableSessions, activeSessionId);

  // Cache the OS decision so a turn ending later can skip a denied banner.
  useEffect(() => {
    if (loadNotificationsEnabled()) void probeNotificationPermission();
  }, []);
  const unseenFinishedIds = useUnseenFinishedSessions(
    sessions,
    busySessionIds,
    activeSessionId,
  );
  const anteSessionIds = useMemo(
    () =>
      new Set(
        listAntes().flatMap((ante) => (ante.sessionId ? [ante.sessionId] : [])),
      ),
    // The roster is read through its snapshot.
    [antesSnap],
  );
  // How many replies each Ante has that the user has not read, for the rail.
  const anteReplies = useUnseenReplyCounts(
    anteSessionIds,
    busySessionIds,
    activeSessionId,
  );

  const liveAgentRows = useMemo(
    () =>
      liveAgentsEnabled
        ? liveAgentsFromSessions(
            promptableSessions,
            unseenFinishedIds,
            undefined,
            new Map(
              listAntes().flatMap((ante): [string, string][] =>
                ante.sessionId && ante.name ? [[ante.sessionId, ante.name]] : [],
              ),
            ),
          )
        : [],
    [liveAgentsEnabled, promptableSessions, unseenFinishedIds, antesSnap],
  );
  // Rebuilt for every streamed batch; identity only moves when a row does.
  const liveAgents = useStableValue(liveAgentRows);

  const hiddenApprovalToasts = useMemo(
    () =>
      hiddenApprovalNotices(
        anteViewId
          ? promptableSessions.filter((session) => session.id !== anteViewId)
          : promptableSessions,
        anteCovers ? "" : activeTabId,
        tabs,
        composerFocused,
      ),
    [
      promptableSessions,
      activeTabId,
      tabs,
      composerFocused,
      anteViewId,
      anteCovers,
    ],
  );
  const [reminderNoticesHeight, setReminderNoticesHeight] = useState(0);
  useHarnessCatalogUpdates();
  // The footer's slot for the resource pressure chip. Monitoring continues
  // while the footer is hidden.
  const [pressureChipHost, setPressureChipHost] =
    useState<HTMLSpanElement | null>(null);

  useEffect(() => {
    syncDockBadge(sessions);
  }, [sessions]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        setWindowFocused(focused);
        if (focused) {
          flushForegroundHarnessEvents();
          syncDockBadge(sessionsRef.current);
          if (
            document.activeElement === document.body &&
            !projectTerminalFocusedRef.current &&
            !searchViewOpenRef.current &&
            !inboxViewOpenRef.current &&
            !notesViewOpenRef.current &&
            !automationsViewOpenRef.current &&
            !marketsViewOpenRef.current &&
            !settingsOpenRef.current
          ) {
            setComposerFocused(true);
            setComposerFocusToken((token) => token + 1);
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => {
      unlisten?.();
    };
  }, [flushForegroundHarnessEvents]);

  useEffect(() => {
    const onVisible = () => {
      // Flush on hiding too: WebKit can suspend a pending animation frame,
      // leaving the last output stranded until another event or activation.
      flushHarnessEvents();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [flushHarnessEvents]);

  useLayoutEffect(() => {
    // Catch up only the newly visible panes before paint. Other streams keep
    // their background timer instead of adding work to this tab switch.
    flushForegroundHarnessEvents();
  }, [
    activeTabId,
    anteViewId,
    inboxViewOpen,
    inboxAskPortal?.sessionId,
    shownAnteSessionId,
    searchViewOpen,
    notesViewOpen,
    automationsViewOpen,
    marketsViewOpen,
    settingsOpen,
    flushForegroundHarnessEvents,
  ]);

  useEffect(() => {
    let unlistenClose: (() => void) | undefined;
    const releaseQuit = setQuitWorkspace(
      () => sessionsRef.current,
      () => tabsRef.current,
      () => activeTabIdRef.current,
      () => projectCwdRef.current,
      () => projectTerminalsRef.current,
      readProjectReturnMemory,
      flushHarnessEvents,
      () => lastDockSideRef.current,
      keepWorkspaceTab,
      () => dirtyFilesRef.current.size + unsavedOutsideTabs(),
      (sessionId) => void stopSessionRef.current(sessionId),
    );
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        // Listening here makes close our job. Letting the default path run
        // calls JS `window.destroy`, which Tauri denies without a permission.
        event.preventDefault();
        if (
          IS_MAC &&
          (await invoke<boolean>("ante_chat_keep_alive").catch(() => false))
        ) {
          flushHarnessEvents();
          void persistLiveTranscripts(sessionsRef.current);
          void hideCurrentWindow();
          return;
        }
        // Phone access is on and this is the last window: keep it, hidden, as the
        // owner of phone work so a phone turn outlives the close
        // (docs/ante/HOST_EXECUTION_CONTRACT.md). The dock brings it back.
        if (await invoke<boolean>("mobile_keep_owner").catch(() => false)) {
          flushHarnessEvents();
          void persistLiveTranscripts(sessionsRef.current);
          void hideCurrentWindow();
          return;
        }
        const toTray = loadCloseToTray();
        if (hasInFlightSessions(sessionsRef.current)) {
          flushHarnessEvents();
          if (!toTray && !IS_MAC) {
            void closeWorkspaceWindow();
            return;
          }
          // Not `persistQuitState`: that marks the live turns interrupted.
          void persistLiveTranscripts(sessionsRef.current);
          void hideCurrentWindow();
          return;
        }
        if (!toTray) {
          void closeWorkspaceWindow();
          return;
        }
        void persistQuitState(
          sessionsRef.current,
          tabsRef.current,
          activeTabIdRef.current,
          projectCwdRef.current,
          readProjectReturnMemory(),
          "unload",
          projectTerminalsRef.current,
          lastDockSideRef.current ?? undefined,
          keepWorkspaceTab,
        ).finally(() => void hideCurrentWindow());
      })
      .then((fn) => {
        unlistenClose = fn;
      });
    return () => {
      releaseQuit();
      unlistenClose?.();
    };
  }, [flushHarnessEvents, keepWorkspaceTab, readProjectReturnMemory]);

  const refreshHistory = useCallback(async (cwd: string) => {
    if (!cwd || cwd === "~") return;
    // `history` holds every visited project's rows and the sidebar filters it
    // by cwd, so a project loaded once paints from cache on the way back and
    // revalidates quietly underneath the cards already on screen. Whether the
    // first load is still pending is derived from `loadedProjects`, not
    // tracked here — a status set from this effect lands a render too late to
    // suppress the empty state.
    const key = normalizeProjectPath(cwd);
    setHistoryErrorCwd((prev) => (prev === key ? null : prev));
    try {
      const rows = await listSessionsByProject(cwd);
      if (cwd !== sidebarCwdRef.current) return;
      setHistory((current) => replaceProjectHistory(current, cwd, rows));
      setLoadedProjects((prev) =>
        prev.has(key) ? prev : new Set(prev).add(key),
      );
    } catch {
      if (cwd !== sidebarCwdRef.current) return;
      // A failed revalidate keeps the cached cards rather than replacing a
      // good list with an error.
      if (!loadedProjectsRef.current.has(key)) setHistoryErrorCwd(key);
    }
  }, []);

  useEffect(() => {
    void refreshHistory(sidebarCwd);
  }, [sidebarCwd, refreshHistory]);

  useEffect(() => {
    if (!inboxViewOpen) return;
    let cancelled = false;
    void listLinkedSessions()
      .then((rows) => {
        if (!cancelled) setStoredLinkedSessions(rows);
      })
      .catch(() => {
        // Already-loaded and live sessions still provide a useful fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [inboxViewOpen]);

  useEffect(() => {
    prefetchProjectFiles(gitCwd);
  }, [gitCwd]);

  /** Resolves when the save is done or has failed, which `saveHealth` then holds. */
  const persistSession = useCallback(async (session: Session | undefined): Promise<void> => {
    if (!session || chatHolds.moving.has(session.id)) return;
    if (
      !shouldPersistSession(session) ||
      chatHolds.removing.has(session.id)
    ) {
      clearSaveFailure(session.id);
      return;
    }
    const fingerprint = persistFingerprint(session);
    // Leaving a session flushes it. An unchanged one would still rewrite and
    // re-diff its whole transcript under the store lock, stalling the next load.
    if (lastPersisted.current.get(session.id) === fingerprint && !otherWriteSince(session.id, fingerprint)) {
      noteSaved(session);
      return;
    }
    await saveChat(session).then(
      (summary) => {
        if (!summary) return;
        lastPersisted.current.set(session.id, fingerprint);
        if (summary.cwd === sidebarCwdRef.current) {
          setHistory((current) => mergeProjectHistorySummary(current, summary));
        }
      },
      (error: unknown) => {
        // Discarded or deleted while it was being written: it is not brought back.
        if (unsavedChat(session.id)) saveFailed(session.id, error, () => persistSession(unsavedChat(session.id)));
      },
    );
  }, []);

  // Autosave passes over a chat that is being removed or moved. What was changed meanwhile is saved now.
  holdReleased.current = (ids) => {
    for (const session of sessionsRef.current) if (ids.has(session.id)) void persistSession(session);
  };

  useEffect(
    () => startStreamCheckpoints(() => sessionsRef.current, persistSession),
    [persistSession],
  );

  // Which chats are live here, so no other window opens a second copy.
  const openSessionKey = sessions.map((session) => session.id).join("\n");
  useEffect(() => {
    void reportOpenSessions(
      () => sessionsRef.current.map((session) => session.id),
      (id) => loadedSessionCache.current.has(id),
    );
  }, [openSessionKey]);

  useEffect(
    () =>
      startSessionSaves({
        sessions: () => sessionState.snapshot(),
        subscribe: (listener) => sessionState.observe(listener),
        visibleIds: () => openSessionIds(tabsRef.current),
        skip: chatHolds.held.has,
        shouldPersist: shouldPersistSession,
        lastUserBlockId,
        persist: persistSession,
        discard: (id) => dropRecord.current(id),
        memory: {
          observed: observedSessions.current,
          pending: pendingPersist.current,
          lastPersisted: lastPersisted.current,
          lastBoundProvider: lastBoundProvider.current,
          lastUserBlock: lastPersistedUserBlock.current,
        },
      }),
    [persistSession, sessionState],
  );

  useEffect(() => {
    // Its agents are stopped by then. The list is of the turns that go on after a reload.
    if (isAppQuitting()) return;
    const refs = inFlightRefs(sessions, tabs);
    if (refs.length > 0) sawInFlight.current = true;
    const key = inFlightSnapshotKey(refs);
    if (
      !shouldWriteInFlightSnapshot(
        key,
        refs,
        inFlightSyncKey.current,
        sawInFlight.current,
      )
    ) {
      return;
    }
    inFlightSyncKey.current = key;
    void trackedSave("running turns", () =>
      replaceInFlightSessions(inFlightRefs(sessionsRef.current, tabsRef.current)),
    );
  }, [sessions, tabs]);

  useEffect(() => {
    const snapshot = collectWorkspaceSnapshot(
      tabs,
      sessions,
      activeTabId,
      projectCwd,
      reconcileProjectReturn({
        memory: projectReturnRef.current,
        tabs,
        sessions,
        activeTabId,
      }),
      projectTerminals,
      lastDockSide ?? undefined,
      keepWorkspaceTab,
    );
    const key = workspaceSnapshotKey(snapshot);
    if (workspaceSyncKey.current === key) return;
    workspaceSyncKey.current = key;
    latestWorkspaceSnapshot.current = snapshot;
    const timer = window.setTimeout(() => {
      void trackedSave("open tabs", () =>
        saveWorkspaceSnapshot(latestWorkspaceSnapshot.current),
      );
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    tabs,
    sessions,
    activeTabId,
    projectCwd,
    projectTerminals,
    lastDockSide,
    keepWorkspaceTab,
    projectWorktree?.path,
    workspaceNavigation.revision,
  ]);

  useEffect(() => {
    if (lastProjectPath()) return;
    void invoke<string>("default_cwd")
      .then((cwd) => {
        if (!looksLikeProject(cwd)) return;
        setProjectCwd(cwd);
        setRecents((prev) => (prev.length > 0 ? prev : rememberProject(cwd)));
        setSessions((prev) =>
          prev.map((s) => (s.cwd === "~" ? { ...s, cwd } : s)),
        );
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    setTabs((prev) => {
      let changed = false;
      const next = prev.map((tab) => {
        const isolated = isolateTerminalPanes(tab);
        if (isolated !== tab) changed = true;
        return isolated;
      });
      return changed ? next : prev;
    });
  }, [tabs]);

  // Tabs are views. Hidden idle sessions drop their child. A visible session
  // keeps its child for a few minutes after a turn so follow-ups stay instant,
  // then parks it and resumes on the next prompt.
  useIdleSessionDetach({
    sessions,
    sessionsRef,
    tabs,
    tabsRef,
    orchestrationRuns,
    liveAgentsEnabled,
    unseenFinishedIds,
    openingSessionIds,
    loadedSessionCache,
    skipForgetSessionIds,
    persistSession,
    setSessions,
    // Parallel/Council sessions are blank and tabless until their first turn
    // commits; detaching them loses them (Milestone I-1).
    heldSessionIds: () => new Set([...parallelController.heldSessionIds(), ...chatHolds.kept(sessionsRef.current)]),
  });

  const activateTab = useCallback(
    (
      id: string,
      paneId?: string,
      reason: "session" | "workspace" = "session",
    ) => {
      if (id !== activeTabIdRef.current) beginTabSwitch(id);
      closeAnteView();
      const tab = tabsRef.current.find((entry) => entry.id === id);
      const nextFocusedId =
        tab &&
        paneId &&
        (leafIds(tab.layout).includes(paneId) ||
          tab.editorPanes.some((entry) => entry.id === paneId) ||
          (tab.terminalPanes ?? []).some((entry) => entry.id === paneId))
          ? paneId
          : tab?.focusedId;

      if (reason === "workspace") setActiveTabIdState(id);
      else setActiveTabId(id);
      if (tab && nextFocusedId && nextFocusedId !== tab.focusedId) {
        setTabs((prev) =>
          prev.map((entry) =>
            entry.id === id
              ? { ...entry, focusedId: nextFocusedId, diffFocused: false }
              : entry,
          ),
        );
      }

      if (tab) {
        const focusedTab = nextFocusedId
          ? { ...tab, focusedId: nextFocusedId }
          : tab;
        const cwd = focusedWorkspaceTabCwd(focusedTab, sessionsRef.current);
        if (cwd && looksLikeProject(cwd)) {
          const normalized = normalizeProjectPath(cwd);
          if (!sameProjectPath(normalized, projectCwdRef.current)) {
            setProjectCwd(normalized);
            setRecents(rememberProject(normalized));
          }
        }
      }
      setComposerFocused(
        !!nextFocusedId &&
          sessionsRef.current.some((session) => session.id === nextFocusedId),
      );
    },
    [],
  );

  const commitTabVisit = useCallback((history: TabVisitHistory) => {
    tabVisitRef.current = history;
    const canBack = canTabVisitBack(history);
    const canForward = canTabVisitForward(history);
    setTabVisitNav((prev) =>
      prev.canBack === canBack && prev.canForward === canForward
        ? prev
        : { canBack, canForward },
    );
  }, []);

  useEffect(() => {
    const openIds = new Set(tabs.map((tab) => tab.id));
    let next = pruneTabVisitHistory(tabVisitRef.current, openIds, activeTabId);
    if (tabVisitFromHistoryRef.current) {
      tabVisitFromHistoryRef.current = false;
    } else if (next.current !== activeTabId) {
      next = recordTabVisit(next, activeTabId);
    }
    commitTabVisit(pruneTabVisitHistory(next, openIds, activeTabId));
  }, [activeTabId, commitTabVisit, tabs]);

  /** `cwd` scopes group inheritance: a tab from another project starts alone. */
  const insertBeside = useCallback(
    (
      prev: WorkspaceTab[],
      tab: WorkspaceTab,
      anchorId: string | undefined,
      cwd?: string,
    ) =>
      insertTabBesideActive(prev, tab, anchorId, (id) =>
        id === tab.id ? (cwd ? projectName(cwd) : undefined) : projectOfTab(id),
      ),
    [projectOfTab],
  );

  const insertBesideActive = useCallback(
    (prev: WorkspaceTab[], tab: WorkspaceTab, cwd?: string) =>
      insertBeside(prev, tab, activeTabIdRef.current, cwd),
    [insertBeside],
  );

  const appendTab = useCallback(
    (tab: WorkspaceTab, cwd?: string) => {
      setTabs((prev) => insertBesideActive(prev, tab, cwd));
    },
    [insertBesideActive],
  );

  const usageLimitAccountChangeRef = useRef<
    ((sessionId: string, accountId: string) => Promise<void>) | null
  >(null);
  const onSelectProviderAccount = useCallback(
    (provider: ProviderAccountProvider, accountId: string) => {
      const current = sessionsRef.current.find(
        (session) => session.id === active?.id,
      );
      if (!current || current.harness !== provider) return;

      // A limited session continues in place under the selected account.
      if (current.usageLimit && !current.busy) {
        void usageLimitAccountChangeRef.current?.(current.id, accountId);
        return;
      }

      if (current.blocks.length === 0 && !current.busy) {
        if (current.providerAccountId === accountId) return;
        updateSessionState(sessionsRef, setSessions, (sessions) =>
          sessions.map((session) =>
            session.id === current.id
              ? { ...session, providerAccountId: accountId }
              : session,
          ),
        );
        return;
      }

      const currentId =
        current.providerAccountId ?? DEFAULT_PROVIDER_ACCOUNT_ID;
      if (currentId === accountId) return;

      // Provider thread ids are account-owned. Keep the current conversation
      // pinned to its account and open a clean one for the selected profile.
      const session = {
        ...newSession(
          current.harness,
          current.cwd,
          current.model,
          current.runtimeMode,
          current.modelSettings,
        ),
        providerAccountId: accountId,
      };
      const tab = newTab(session.id);
      updateSessionState(sessionsRef, setSessions, (sessions) => [
        ...sessions,
        session,
      ]);
      appendTab(tab, current.cwd);
      setActiveTabId(tab.id);
      setComposerFocused(true);
    },
    [active?.id, appendTab],
  );

  const onOpenWhatsNew = useCallback((version: string) => {
    const document = releaseNotesForVersion(version);
    if (!document) {
      void message(
        "Release notes for this version are not available in this build.",
        { title: "Ante Desktop" },
      );
      return;
    }
    setWhatsNewVersion(document.source.version);
  }, []);

  const createWorkspaceTab = useCallback(
    (cwd: string, focus?: WorktreeFocus) => {
      const session = {
        ...newDefaultSession(cwd, sessionDefaults?.runtimeMode),
        ...(focus && !sameProjectPath(focus.path, cwd)
          ? { worktreeCwd: focus.path, branch: focus.branch ?? undefined }
          : {}),
      };
      const tab = newTab(session.id);
      setSessions((prev) => [...prev, session]);
      appendTab(tab, cwd);
      return tab.id;
    },
    [appendTab, sessionDefaults?.runtimeMode],
  );

  const onNew = useCallback(() => {
    setSearchViewOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setMarketsViewOpen(false);
    const cwd = sidebarCwd;
    const session = newWorkspaceSession(cwd, sessionDefaults?.runtimeMode);
    const tab = newTab(session.id);
    setSessions((prev) => [...prev, session]);
    appendTab(tab, cwd);
    setActiveTabId(tab.id);
    setComposerFocused(true);
    return session.id;
  }, [appendTab, sessionDefaults?.runtimeMode, sidebarCwd]);

  const onSelectRemoteSession = useCallback(
    (project: string, remoteSessionId: string) => {
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      const existing = findRemoteSessionTab(
        tabsRef.current,
        sessionsRef.current,
        project,
        remoteSessionId,
      );
      if (existing) {
        activateTab(existing.tab.id, existing.shellId);
        return;
      }
      // Reserve a dedicated tab immediately. An apparently blank remote tab
      // may hold composer text or a create/upload that the host has not accepted.
      const session = newDefaultSession(project, sessionDefaults?.runtimeMode);
      const tab = newTab(session.id);
      rememberRemoteSession(session.id, remoteSessionId);
      setSessions((prev) => [...prev, session]);
      appendTab(tab, project);
      setActiveTabId(tab.id);
    },
    [activateTab, appendTab, sessionDefaults?.runtimeMode],
  );

  const onStartInboxItem = useCallback(
    async (item: InboxItem, body?: string) => {
      const start = (description?: string) => {
        setInboxViewOpen(false);
        setNotesViewOpen(false);
        setAutomationsViewOpen(false);
        setMarketsViewOpen(false);
        const cwd =
          item.projectPath || active?.cwd || sessionDefaults?.cwd || projectCwd;
        setSidebarTab("sessions", cwd);
        const ref =
          item.provider === "linear" || item.provider === "jira"
            ? item.identifier?.trim() || `#${item.number}`
            : `#${item.number}`;
        const linkedWorkItem = linkedWorkItemFromInboxItem(item);
        const session = {
          ...newDefaultSession(cwd, sessionDefaults?.runtimeMode),
          title: `${ref} ${item.title}`,
          inboxCard: inboxComposerCard(item, description),
          ...(linkedWorkItem ? { linkedWorkItem } : {}),
        };
        const tab = newTab(session.id);
        setSessions((prev) => [...prev, session]);
        appendTab(tab, cwd);
        setActiveTabId(tab.id);
        setComposerFocused(true);
      };

      start(await inboxTrackerDescription(item, body));
    },
    [
      active?.cwd,
      appendTab,
      sessionDefaults?.cwd,
      sessionDefaults?.runtimeMode,
      projectCwd,
    ],
  );

  const onAddNoteToChat = useCallback(
    (card: NoteComposerCard) => {
      if (!card.id) return;
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      const cwd =
        (card.sourceCwd && looksLikeProject(card.sourceCwd)
          ? card.sourceCwd
          : undefined) ||
        active?.cwd ||
        sessionDefaults?.cwd ||
        projectCwd;
      setSidebarTab("sessions", cwd);
      const title = card.title.trim();
      const session = {
        ...newDefaultSession(cwd, sessionDefaults?.runtimeMode),
        ...(title ? { title } : {}),
        noteCard: card,
      };
      const tab = newTab(session.id);
      setSessions((prev) => [...prev, session]);
      appendTab(tab, cwd);
      setActiveTabId(tab.id);
      setComposerFocused(true);
    },
    [
      active?.cwd,
      appendTab,
      sessionDefaults?.cwd,
      sessionDefaults?.runtimeMode,
      projectCwd,
    ],
  );

  useEffect(() => {
    const onAdd = (event: Event) => {
      const card = (event as CustomEvent<NoteComposerCard>).detail;
      if (!card?.id) return;
      onAddNoteToChat(card);
    };
    window.addEventListener(ADD_NOTE_TO_CHAT_EVENT, onAdd);
    return () => window.removeEventListener(ADD_NOTE_TO_CHAT_EVENT, onAdd);
  }, [onAddNoteToChat]);

  const onInboxCardDismiss = useCallback((sessionId: string) => {
    setSessions((prev) =>
      prev.map((session) =>
        session.id === sessionId && session.inboxCard
          ? { ...session, inboxCard: undefined }
          : session,
      ),
    );
  }, []);

  const setLinkedWorkItemUpdateCard = useCallback(
    (
      sessionId: string,
      update: (
        card: LinkedWorkItemUpdateCard | undefined,
      ) => LinkedWorkItemUpdateCard | undefined,
    ) => {
      const previous = sessionsRef.current;
      const next = previous.map((session) => {
        if (session.id !== sessionId) return session;
        const card = update(session.linkedWorkItemUpdateCard);
        return card === session.linkedWorkItemUpdateCard
          ? session
          : { ...session, linkedWorkItemUpdateCard: card };
      });
      if (!next.some((session, index) => session !== previous[index])) return;
      sessionsRef.current = next;
      setSessions(next);
    },
    [],
  );

  const onLinkedWorkItemUpdateCardDismiss = useCallback(
    (sessionId: string) => {
      setLinkedWorkItemUpdateCard(sessionId, () => undefined);
    },
    [setLinkedWorkItemUpdateCard],
  );

  const onNoteCardDismiss = useCallback((sessionId: string) => {
    setSessions((prev) =>
      prev.map((session) =>
        session.id === sessionId && session.noteCard
          ? { ...session, noteCard: undefined }
          : session,
      ),
    );
  }, []);

  const onHandoffCardDismiss = useCallback((sessionId: string) => {
    setSessions((prev) =>
      prev.map((session) =>
        session.id === sessionId && session.handoffCard
          ? { ...session, handoffCard: undefined }
          : session,
      ),
    );
  }, []);

  const onSplit = useCallback(
    (dir: SplitDir) => {
      closeAnteView();
      if (!activeTab) return;
      const session = newDefaultSession(
        sessionDefaults?.cwd ?? projectCwd,
        sessionDefaults?.runtimeMode,
      );
      setSessions((prev) => [...prev, session]);
      setTabs((prev) =>
        prev.map((t) => {
          if (t.id !== activeTab.id) return t;
          return {
            ...t,
            layout: splitPane(t.layout, t.focusedId, dir, session.id),
            focusedId: session.id,
          };
        }),
      );
      setComposerFocused(true);
    },
    [activeTab, projectCwd, sessionDefaults?.cwd, sessionDefaults?.runtimeMode],
  );

  const focusProjectTerminal = useCallback(() => {
    setProjectTerminalFocused(true);
    setComposerFocused(false);
  }, []);

  const openProjectTerminal = useCallback(
    (cwd: string) => {
      const workdir = cwd || projectCwdRef.current;
      const projectPath = projectCwdRef.current;
      if (!isLocalProject(projectPath)) return false;
      setProjectTerminals((prev) => {
        const existing = findProjectTerminal(prev, projectPath);
        const file = newTerminalFile(
          workdir,
          existing ? nextDockTerminalTitle(existing, workdir) : undefined,
          projectPath,
        );
        if (!existing) {
          return [
            ...prev,
            createProjectTerminal(
              projectPath,
              file,
              lastDockSideRef.current ?? "bottom",
            ),
          ];
        }
        return mapProjectTerminal(prev, projectPath, (dock) =>
          addTerminalToDock(dock, file),
        );
      });
      focusProjectTerminal();
      return true;
    },
    [focusProjectTerminal],
  );

  const onOpenTerminal = useCallback(
    (cwd: string, asWorkspaceTab = false, occupySessionId?: string) => {
      const workdir = cwd || terminalCwd;
      if (!isLocalProject(projectCwdRef.current) || !isLocalProject(workdir))
        return;
      if (openProjectTerminal(workdir)) return;

      if (asWorkspaceTab || !activeTab) {
        const file = newTerminalFile(workdir, undefined, sidebarCwd);
        const tab = newTerminalWorkspaceTab(file);
        appendTab(tab, sidebarCwd);
        setActiveTabId(tab.id);
        setComposerFocused(false);
        return;
      }

      const occupying = sessionsRef.current.find(
        (session) => session.id === (occupySessionId ?? activeTab.focusedId),
      );
      const occupyPaneId =
        isDisposableSession(occupying) ? occupying.id : undefined;
      if (occupyPaneId && occupying) {
        lastPersisted.current.delete(occupyPaneId);
        void forgetHarnessSession(occupying.harness, occupyPaneId);
        setSessions((prev) =>
          prev.filter((session) => session.id !== occupyPaneId),
        );
      }

      const file = newTerminalFile(
        workdir,
        nextTerminalTitle(activeTab, workdir),
        sidebarCwd,
      );
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === activeTab.id
            ? openTerminalTab(tab, file, occupyPaneId)
            : tab,
        ),
      );
      setComposerFocused(false);
    },
    [terminalCwd, activeTab, appendTab, openProjectTerminal, sidebarCwd],
  );

  const onNewTerminal = useCallback(() => {
    onOpenTerminal(terminalCwd);
  }, [terminalCwd, onOpenTerminal]);

  const onNewTerminalInSession = useCallback(
    (sessionId: string) => {
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      if (session?.worktreeRemoved) return;
      onOpenTerminal(
        session ? sessionWorkCwd(session) : projectCwd,
        false,
        sessionId,
      );
    },
    [onOpenTerminal, projectCwd],
  );

  const onToggleProjectTerminal = useCallback(() => {
    if (!isLocalProject(projectCwd)) return;
    leaveCoveringAnte();
    const dock = findProjectTerminal(projectTerminalsRef.current, projectCwd);
    if (!dock) {
      openProjectTerminal(terminalCwd);
      return;
    }
    const nextOpen = !dock.open;
    setProjectTerminals((prev) =>
      mapProjectTerminal(prev, projectCwd, (entry) =>
        withDockOpen(entry, nextOpen),
      ),
    );
    if (nextOpen) focusProjectTerminal();
    else setProjectTerminalFocused(false);
  }, [
    terminalCwd,
    focusProjectTerminal,
    leaveCoveringAnte,
    openProjectTerminal,
    projectCwd,
  ]);

  const onHideProjectTerminal = useCallback(() => {
    setProjectTerminals((prev) =>
      mapProjectTerminal(prev, projectCwdRef.current, (dock) =>
        withDockOpen(dock, false),
      ),
    );
    setProjectTerminalFocused(false);
  }, []);

  const onProjectTerminalSide = useCallback((side: DockSide) => {
    setLastDockSide(side);
    setProjectTerminals((prev) =>
      mapProjectTerminal(prev, projectCwdRef.current, (dock) =>
        withDockSide(dock, side, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      ),
    );
  }, []);

  const onProjectTerminalSize = useCallback((size: number) => {
    setProjectTerminals((prev) =>
      mapProjectTerminal(prev, projectCwdRef.current, (dock) =>
        withDockSize(dock, size, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      ),
    );
  }, []);

  const onSelectProjectTerminal = useCallback(
    (fileId: string) => {
      setProjectTerminals((prev) =>
        mapProjectTerminal(prev, projectCwdRef.current, (dock) =>
          selectDockTerminal(dock, fileId),
        ),
      );
      focusProjectTerminal();
    },
    [focusProjectTerminal],
  );

  const onReorderProjectTerminals = useCallback((ids: string[]) => {
    setProjectTerminals((prev) =>
      mapProjectTerminal(prev, projectCwdRef.current, (dock) =>
        reorderDockTerminals(dock, orderByIds(dock.pane.files, ids)),
      ),
    );
  }, []);

  const onCloseProjectTerminal = useCallback((fileId: string) => {
    const dock = findProjectTerminal(
      projectTerminalsRef.current,
      projectCwdRef.current,
    );
    const file = dock?.pane.files.find((entry) => entry.id === fileId);
    if (!file) return;
    const finishClose = () => {
      setProjectTerminals((prev) =>
        mapProjectTerminal(prev, projectCwdRef.current, (entry) =>
          closeTerminalInDock(entry, fileId),
        ),
      );
    };
    void confirmCloseTerminal(file).then((ok) => ok && finishClose());
  }, []);

  const onCloseOtherProjectTerminals = useCallback((fileId: string) => {
    const projectPath = projectCwdRef.current;
    const dock = findProjectTerminal(projectTerminalsRef.current, projectPath);
    if (!dock?.pane.files.some((file) => file.id === fileId)) return;
    const closingFiles = dock.pane.files.filter((file) => file.id !== fileId);
    if (closingFiles.length === 0) return;
    const closingIds = new Set(closingFiles.map((file) => file.id));

    const finishClose = () => {
      setProjectTerminals((prev) =>
        mapProjectTerminal(prev, projectPath, (entry) => {
          if (!entry.pane.files.some((file) => file.id === fileId)) {
            return entry;
          }
          const files = entry.pane.files.filter(
            (file) => !closingIds.has(file.id),
          );
          return {
            ...entry,
            pane: { ...entry.pane, files, activeFileId: fileId },
          };
        }),
      );
    };

    void confirmCloseTerminals(closingFiles).then((ok) => ok && finishClose());
  }, []);

  const onTerminalMetaChange = useCallback(
    (fileId: string, patch: TerminalMetaPatch) => {
      setProjectTerminals((prev) => patchProjectTerminals(prev, fileId, patch));
      setTabs((prev) =>
        prev.map((tab) => updateTerminalTab(tab, fileId, patch)),
      );
    },
    [],
  );

  const onToggleRunningTerminal = useCallback(
    (fileId: string) => {
      const dock = projectTerminalsRef.current.find((entry) =>
        entry.pane.files.some((file) => file.id === fileId),
      );
      if (dock) {
        if (dock.open) {
          setProjectTerminals((prev) =>
            mapProjectTerminal(prev, dock.projectPath, (entry) =>
              withDockOpen(entry, false),
            ),
          );
          setProjectTerminalFocused(false);
          return;
        }
        setProjectTerminals((prev) =>
          mapProjectTerminal(prev, dock.projectPath, (entry) =>
            withDockOpen(selectDockTerminal(entry, fileId), true),
          ),
        );
        focusProjectTerminal();
        return;
      }
      for (const tab of tabsRef.current) {
        for (const pane of tab.terminalPanes ?? []) {
          if (!pane.files.some((file) => file.id === fileId)) continue;
          const showing =
            activeTabIdRef.current === tab.id &&
            tab.focusedId === pane.id &&
            pane.activeFileId === fileId;
          if (showing) {
            setComposerFocused(true);
            setProjectTerminalFocused(false);
            return;
          }
          setActiveTabId(tab.id);
          setTabs((prev) =>
            prev.map((entry) => {
              if (entry.id !== tab.id) return entry;
              return withSurfacePanes(
                { ...entry, focusedId: pane.id },
                "terminal",
                (entry.terminalPanes ?? []).map((item) =>
                  item.id === pane.id
                    ? { ...item, activeFileId: fileId }
                    : item,
                ),
              );
            }),
          );
          setProjectTerminalFocused(false);
          setComposerFocused(false);
          return;
        }
      }
    },
    [focusProjectTerminal],
  );

  const onNewTerminalTab = useCallback(() => {
    onOpenTerminal(terminalCwd, true);
  }, [terminalCwd, onOpenTerminal]);

  /** Asks before `files` close. They are read again after each answer (`closingFiles.ts`). */
  const confirmClosing = useCallback(
    (
      question: string,
      files: () => FilePaneTab[],
      closeTerminals = confirmCloseTerminals,
      chats: () => string[] = () => [],
    ) =>
      closingChatsConfirmed({
        unsent: () => unsentChats(sessionsRef.current, chats()),
        ask: (text) => askFirst(text, "Close"),
        rest: () =>
          closingConfirmed({
            files,
            dirty: (fileId) => dirtyFilesRef.current.has(fileId),
            discard: () => confirmDiscardUnsaved(question),
            closeTerminals,
          }),
      }),
    [],
  );

  const onCloseTab = useCallback(
    async (id: string, opts?: { confirmed?: boolean }) => {
      const closable = () =>
        planWorkspaceTabClose({
          tabs: tabsRef.current,
          sessions: sessionsRef.current,
          closingTabId: id,
          scope: tabCloseScope,
          worktreeOf: tabWorktreeOf,
        }).action === "close";
      if (!tabsRef.current.some((tab) => tab.id === id) || !closable()) return;
      if (
        !opts?.confirmed &&
        !(await confirmClosing(
          "Close this tab with unsaved files?",
          () => filesInWorkspaceTabs(tabsRef.current.filter((tab) => tab.id === id)),
          undefined,
          () => chatsInTabs(tabsRef.current.filter((tab) => tab.id === id)),
        ))
      )
        return;
      // The tabs as they are now: others were opened, closed or edited while it was asked.
      const current = tabsRef.current;
      const index = current.findIndex((t) => t.id === id);
      if (index < 0) return;
      const closePlan = planWorkspaceTabClose({
        tabs: current,
        sessions: sessionsRef.current,
        closingTabId: id,
        scope: tabCloseScope,
        worktreeOf: tabWorktreeOf,
      });
      if (closePlan.action === "keep") return;
      const closing = current[index];
      const closingFiles = filesInWorkspaceTabs([closing]);

      const finishClose = () => {
        const nextActiveTabId = closePlan.nextActiveTabId;
        const next = (tabs: WorkspaceTab[]) => tabs.filter((t) => t.id !== id);
        const gone = new Set(
          leafIds(closing.layout).filter((paneId) =>
            sessionsRef.current.some((session) => session.id === paneId),
          ),
        );
        for (const sessionId of gone) {
          persistSession(sessionsRef.current.find((s) => s.id === sessionId));
          rememberRemoteSession(sessionId);
          rememberRemotePendingWorktree(sessionId);
        }
        setDirtyFiles((prev) => {
          const updated = new Set(prev);
          for (const file of closingFiles) updated.delete(file.id);
          return updated;
        });
        if (id !== activeTabIdRef.current) {
          setTabs(next);
          void refreshHistory(sidebarCwd);
          return;
        }
        const navigation = displayedTabNavigation.current;
        // A view shown over this tab stays up; only the workspace beneath it
        // moves on.
        if (
          insetLayoutRef.current &&
          navigation.activeId !== id &&
          isViewTab(navigation.activeId)
        ) {
          setTabs(next);
          if (nextActiveTabId) setActiveTabIdState(nextActiveTabId);
          void refreshHistory(sidebarCwd);
          return;
        }
        const nextId = nextDisplayedTabAfterClose(
          navigation.tabs,
          navigation.activeId,
          id,
        );
        const close = () => {
          setTabs(next);
          // View tabs still need a valid workspace to return to underneath;
          // an Ante's opens over it, so it moves there without revealing it.
          if (nextActiveTabId) {
            if (nextId && anteForTab(nextId)) {
              setActiveTabIdState(nextActiveTabId);
            } else if (!nextId || appViewForTab(nextId)) {
              activateTab(nextActiveTabId);
            }
          }
          if (nextId) navigation.select?.(nextId);
        };
        // A view tab opens in a transition; closing alongside it keeps the
        // workspace beneath from painting between the two.
        if (nextId && isViewTab(nextId)) startTransition(close);
        else close();
        void refreshHistory(sidebarCwd);
      };

      finishClose();
    },
    [activateTab, confirmClosing, persistSession, refreshHistory, sidebarCwd, tabCloseScope],
  );

  const onCloseTabs = useCallback(
    (ids: string[], fallbackId: string, opts?: { confirmed?: boolean }) => {
      const closingIds = new Set(ids);
      const closingNow = () =>
        tabsRef.current.filter((tab) => closingIds.has(tab.id));
      if (
        closingNow().length === 0 ||
        !tabsRef.current.some(
          (tab) => tab.id === fallbackId && !closingIds.has(tab.id),
        )
      )
        return;

      const finishClose = () => {
        // The tabs as they are now, not as they were when it was asked.
        const closing = closingNow();
        const staying = tabsRef.current.filter((tab) => !closingIds.has(tab.id));
        const fallback =
          staying.find((tab) => tab.id === fallbackId) ?? staying[0];
        if (!fallback || closing.length === 0) return;
        const closingFiles = filesInWorkspaceTabs(closing);
        const sessionIds = new Set(
          closing.flatMap((tab) =>
            leafIds(tab.layout).filter((paneId) =>
              sessionsRef.current.some((session) => session.id === paneId),
            ),
          ),
        );
        for (const sessionId of sessionIds) {
          persistSession(
            sessionsRef.current.find((session) => session.id === sessionId),
          );
          rememberRemoteSession(sessionId);
          rememberRemotePendingWorktree(sessionId);
        }
        setDirtyFiles((prev) => {
          const next = new Set(prev);
          for (const file of closingFiles) next.delete(file.id);
          return next;
        });
        setTabs((prev) => prev.filter((tab) => !closingIds.has(tab.id)));
        if (closingIds.has(activeTabIdRef.current)) activateTab(fallback.id);
        void refreshHistory(sidebarCwd);
      };

      // The caller already confirmed unsaved files and terminals.
      if (opts?.confirmed) {
        finishClose();
        return;
      }

      void confirmClosing(
        "Close these tabs with unsaved files?",
        () => filesInWorkspaceTabs(closingNow()),
        undefined,
        () => chatsInTabs(closingNow()),
      ).then((ok) => ok && finishClose());
    },
    [activateTab, confirmClosing, persistSession, refreshHistory, sidebarCwd],
  );

  const onCloseOtherTabs = useCallback(() => {
    const current = tabsRef.current;
    const activeId = activeTabIdRef.current;
    if (!current.some((tab) => tab.id === activeId)) return;
    onCloseTabs(
      current.filter((tab) => tab.id !== activeId).map((tab) => tab.id),
      activeId,
    );
  }, [onCloseTabs]);

  const onCloseFile = useCallback(
    async (paneId: string, fileId: string) => {
      const paneNow = () => {
        const tab = tabsRef.current.find((entry) =>
          findSurfacePane(entry, paneId),
        );
        const found = tab && findSurfacePane(tab, paneId);
        return tab && found ? { tab, found } : undefined;
      };
      const fileNow = () =>
        paneNow()?.found.pane.files.filter((entry) => entry.id === fileId) ?? [];
      const asked = fileNow()[0];
      if (!asked) return;
      if (
        !(await confirmClosing(
          `Close ${basename(asked.path)} without saving?`,
          fileNow,
          ([terminal]) => confirmCloseTerminal(terminal),
        ))
      )
        return;
      // The pane as it is now: files were opened, closed or moved in it while it was asked.
      const now = paneNow();
      if (!now) return;
      const { tab, found } = now;
      const { kind, pane } = found;
      const index = pane.files.findIndex((file) => file.id === fileId);
      if (index < 0) return;
      const file = pane.files[index];

      const finishClose = () => {
        const files = pane.files.filter((entry) => entry.id !== fileId);
        let nextFocus = tab.focusedId;
        let nextLayout = tab.layout;
        let nextPanes = surfacePanes(tab, kind);
        if (files.length > 0) {
          nextFocus = paneId;
          const activeFileId =
            pane.activeFileId === fileId
              ? files[Math.min(index, files.length - 1)].id
              : pane.activeFileId;
          nextPanes = nextPanes.map((entry) =>
            entry.id === paneId ? { ...entry, files, activeFileId } : entry,
          );
        } else {
          const sibling = siblingLeafId(tab.layout, paneId);
          const withoutPane = removePane(tab.layout, paneId);
          if (!withoutPane) {
            setDirtyFiles((prev) => {
              const next = new Set(prev);
              next.delete(fileId);
              return next;
            });
            const closePlan = planWorkspaceTabClose({
              tabs: tabsRef.current,
              sessions: sessionsRef.current,
              closingTabId: tab.id,
              scope: tabCloseScope,
              worktreeOf: tabWorktreeOf,
            });
            if (closePlan.action === "close") {
              void onCloseTab(tab.id, { confirmed: true });
              return;
            }
            const seed = sessionsRef.current[0];
            const session = newSession(
              seed?.harness ?? "claude",
              file.cwd || projectCwd,
              seed?.model,
              seed?.runtimeMode,
              seed?.modelSettings,
            );
            setSessions((prev) => [...prev, session]);
            setTabs((prev) =>
              prev.map((entry) =>
                entry.id === tab.id
                  ? {
                      ...entry,
                      layout: leaf(session.id),
                      focusedId: session.id,
                      editorPanes: [],
                      terminalPanes: [],
                      diffOpen: false,
                      diffFocused: false,
                    }
                  : entry,
              ),
            );
            setComposerFocused(true);
            const navigation = displayedTabNavigation.current;
            const nextId = nextDisplayedTabAfterClose(
              navigation.tabs,
              navigation.activeId,
              tab.id,
            );
            if (nextId) navigation.select?.(nextId);
            return;
          }
          nextLayout = withoutPane;
          nextFocus =
            tab.focusedId === paneId
              ? (sibling ?? firstLeafId(withoutPane))
              : tab.focusedId;
          nextPanes = nextPanes.filter((entry) => entry.id !== paneId);
        }

        setTabs((prev) =>
          prev.map((entry) =>
            entry.id === tab.id
              ? withSurfacePanes(
                  {
                    ...entry,
                    layout: nextLayout,
                    focusedId: nextFocus,
                  },
                  kind,
                  nextPanes,
                )
              : entry,
          ),
        );
        setDirtyFiles((prev) => {
          const next = new Set(prev);
          next.delete(fileId);
          return next;
        });
        if (tab.id === activeTabId && files.length === 0) {
          setComposerFocused(
            sessionsRef.current.some((session) => session.id === nextFocus),
          );
        }
      };

      finishClose();
    },
    [activeTabId, confirmClosing, onCloseTab, projectCwd, tabCloseScope],
  );

  const onCloseOtherFiles = useCallback((paneId: string, fileId: string) => {
    const tab = tabsRef.current.find((entry) => findSurfacePane(entry, paneId));
    if (!tab) return;
    const found = findSurfacePane(tab, paneId);
    if (!found?.pane.files.some((file) => file.id === fileId)) return;
    const closingFiles = found.pane.files.filter((file) => file.id !== fileId);
    if (closingFiles.length === 0) return;
    const closingIds = new Set(closingFiles.map((file) => file.id));
    const closingNow = () =>
      filesInWorkspaceTabs(tabsRef.current).filter((file) =>
        closingIds.has(file.id),
      );

    const finishClose = () => {
      const pane = tabsRef.current
        .filter((entry) => entry.id === tab.id)
        .map((entry) => findSurfacePane(entry, paneId)?.pane)[0];
      if (!pane?.files.some((file) => file.id === fileId)) return;
      // One that was moved to another pane meanwhile stays open, and stays marked as unsaved.
      const closed = pane.files.filter((file) => closingIds.has(file.id));
      setTabs((prev) =>
        prev.map((entry) => {
          if (entry.id !== tab.id) return entry;
          const current = findSurfacePane(entry, paneId);
          if (!current?.pane.files.some((file) => file.id === fileId)) {
            return entry;
          }
          return withSurfacePanes(
            { ...entry, focusedId: paneId },
            current.kind,
            surfacePanes(entry, current.kind).map((pane) =>
              pane.id === paneId
                ? {
                    ...pane,
                    files: pane.files.filter(
                      (file) => !closingIds.has(file.id),
                    ),
                    activeFileId: fileId,
                  }
                : pane,
            ),
          );
        }),
      );
      setDirtyFiles((prev) => {
        const next = new Set(prev);
        for (const file of closed) next.delete(file.id);
        return next;
      });
    };

    void confirmClosing("Close other tabs with unsaved files?", closingNow).then(
      (ok) => ok && finishClose(),
    );
  }, [confirmClosing]);

  const onClearTabSession = useCallback(
    async (
      id: string,
      opts?: { confirmed?: boolean; selectNeighbor?: boolean },
    ) => {
      const tabNow = () => tabsRef.current.filter((entry) => entry.id === id);
      if (
        !opts?.confirmed &&
        !(await confirmClosing(
          "Close this conversation with unsaved files?",
          () => filesInWorkspaceTabs(tabNow()),
          async () => true,
          // A tab with nothing but an empty chat stays as it is.
          () => chatsInTabs(tabNow().filter((tab) => !isBlankWorkspaceTab(tab, sessionsRef.current))),
        ))
      )
        return;
      const [tab] = tabNow();
      if (!tab) return;
      const navigation = displayedTabNavigation.current;
      const neighborId = opts?.selectNeighbor
        ? nextDisplayedTabAfterClose(navigation.tabs, navigation.activeId, id)
        : undefined;
      const selectNeighbor = () => {
        if (neighborId) navigation.select?.(neighborId);
      };
      if (isBlankWorkspaceTab(tab, sessionsRef.current)) {
        selectNeighbor();
        return;
      }

      const closingFiles = filesInWorkspaceTabs([tab]);

      const oldSessionId = leafIds(tab.layout).find((paneId) =>
        sessionsRef.current.some((session) => session.id === paneId),
      );
      const oldSession = sessionsRef.current.find(
        (session) => session.id === oldSessionId,
      );
      if (!oldSession) return;

      const clear = () => {
        persistSession(oldSession);
        for (const shellId of leafIds(tab.layout)) {
          rememberRemoteSession(shellId);
          rememberRemotePendingWorktree(shellId);
        }

        // The blank replacement stays in the tab's worktree, so clearing the
        // last tab there does not switch the workspace back to the project.
        const workspace = tabWorkspace(tab, sessionsRef.current);
        const focus = worktreeFocus(oldSession.cwd);
        const session = {
          ...newSession(
            oldSession.harness,
            oldSession.cwd,
            oldSession.model,
            oldSession.runtimeMode,
            oldSession.modelSettings,
          ),
          ...(workspace && !sameProjectPath(workspace, oldSession.cwd)
            ? {
                worktreeCwd: workspace,
                branch:
                  (focus && sameProjectPath(focus.path, workspace)
                    ? focus.branch
                    : undefined) ??
                  (oldSession.worktreeCwd &&
                  sameProjectPath(oldSession.worktreeCwd, workspace)
                    ? oldSession.branch
                    : undefined) ??
                  undefined,
              }
            : {}),
        };

        setSessions((prev) => [...prev, session]);
        setDirtyFiles((prev) => {
          const updated = new Set(prev);
          for (const file of closingFiles) updated.delete(file.id);
          return updated;
        });
        setTabs((prev) =>
          prev.map((entry) =>
            entry.id === id
              ? {
                  ...entry,
                  layout: leaf(session.id),
                  focusedId: session.id,
                  editorPanes: [],
                  terminalPanes: [],
                  diffOpen: false,
                  diffFocused: false,
                }
              : entry,
          ),
        );
        setComposerFocused(true);
        void refreshHistory(sidebarCwd);
        selectNeighbor();
      };
      // A view tab opens in a transition; clearing alongside it keeps the
      // blank tab from painting before the view.
      if (neighborId && isViewTab(neighborId)) startTransition(clear);
      else clear();
    },
    [confirmClosing, persistSession, refreshHistory, sidebarCwd],
  );

  const onRemoteSessionDeleted = useCallback(
    (remoteSessionId: string) => {
      const tab = tabsRef.current.find((entry) =>
        leafIds(entry.layout).some(
          (shellId) => remoteSessionFor(shellId) === remoteSessionId,
        ),
      );
      if (!tab) return;
      const closePlan = planWorkspaceTabClose({
        tabs: tabsRef.current,
        sessions: sessionsRef.current,
        closingTabId: tab.id,
        scope: tabCloseScope,
        worktreeOf: tabWorktreeOf,
      });
      if (closePlan.action === "keep") onClearTabSession(tab.id);
      else onCloseTab(tab.id);
    },
    [onClearTabSession, onCloseTab, tabCloseScope],
  );

  const seedSession = useCallback((cwd: string) => {
    const seed = sessionsRef.current[0];
    return newSession(
      seed?.harness ?? "claude",
      cwd,
      seed?.model,
      seed?.runtimeMode,
      seed?.modelSettings,
    );
  }, []);

  // The workspace always keeps one tab, so close every other tab and reset
  // the active one to a blank session. `scope` limits this to those tabs,
  // such as the ones the title bar shows. Every confirmation runs before
  // any tab changes, so a cancelled prompt leaves all tabs.
  const onCloseEveryTab = useCallback(
    (scope?: readonly string[]) => {
      const inScope = scope ? new Set(scope) : null;
      const activeId = activeTabIdRef.current;
      if (
        !tabsRef.current.some((entry) => entry.id === activeId) ||
        (inScope && !inScope.has(activeId))
      )
        return;

      const otherIds = tabsRef.current
        .filter((entry) => entry.id !== activeId)
        .filter((entry) => !inScope || inScope.has(entry.id))
        .map((entry) => entry.id);
      const closing = new Set([activeId, ...otherIds]);

      void (async () => {
        if (
          !(await confirmClosing(
            "Close all tabs with unsaved files?",
            () => filesInWorkspaceTabs(tabsRef.current.filter((entry) => closing.has(entry.id))),
            undefined,
            () =>
              chatsInTabs(
                tabsRef.current.filter(
                  (entry) =>
                    closing.has(entry.id) &&
                    !(entry.id === activeId && isBlankWorkspaceTab(entry, sessionsRef.current)),
                ),
              ),
          ))
        )
          return;
        const tab = tabsRef.current.find((entry) => entry.id === activeId);
        if (!tab) return;
        const keptFiles = filesInWorkspaceTabs([tab]);
        if (otherIds.length > 0) {
          onCloseTabs(otherIds, tab.id, { confirmed: true });
        }
        const hasSession = leafIds(tab.layout).some((paneId) =>
          sessionsRef.current.some((session) => session.id === paneId),
        );
        if (hasSession) {
          void onClearTabSession(tab.id, { confirmed: true });
          return;
        }
        // The tab held no session: seed one so the workspace stays usable.
        const session = seedSession(keptFiles[0]?.cwd || projectCwd);
        setSessions((prev) => [...prev, session]);
        setDirtyFiles((prev) => {
          const updated = new Set(prev);
          for (const file of keptFiles) updated.delete(file.id);
          return updated;
        });
        setTabs((prev) =>
          prev.map((entry) =>
            entry.id === tab.id ? resetTabToSession(entry, session.id) : entry,
          ),
        );
        setComposerFocused(true);
      })();
    },
    [confirmClosing, onCloseTabs, onClearTabSession, projectCwd, seedSession],
  );

  const onCloseAllTabs = useCallback(() => {
    closeAnteView();
    const tab = tabsRef.current.find(
      (entry) => entry.id === activeTabIdRef.current,
    );
    if (!tab) return;

    // Stage one: files open in the active tab's editor panes close first.
    // Only when none are open does the command close every workspace tab.
    const editorFilesNow = () =>
      tabsRef.current
        .filter((entry) => entry.id === tab.id)
        .flatMap((entry) => entry.editorPanes.flatMap((pane) => pane.files));
    if (editorFilesNow().length > 0) {
      if (!closeSurfacePanes(tab, "editor")) {
        const closePlan = planWorkspaceTabClose({
          tabs: tabsRef.current,
          sessions: sessionsRef.current,
          closingTabId: tab.id,
          scope: tabCloseScope,
          worktreeOf: tabWorktreeOf,
        });
        if (closePlan.action === "close") {
          onCloseTab(tab.id);
          return;
        }
      }

      const finishClose = () => {
        const current = tabsRef.current.find((entry) => entry.id === tab.id);
        if (!current) return;
        const editorFiles = editorFilesNow();
        if (editorFiles.length === 0) return;
        const remaining = closeSurfacePanes(current, "editor");
        let nextTab: WorkspaceTab;
        let focusesSession: boolean;
        if (remaining) {
          nextTab = remaining;
          focusesSession = sessionsRef.current.some(
            (session) => session.id === remaining.focusedId,
          );
        } else {
          // The tab held only editor panes and must stay: seed a session.
          const session = seedSession(editorFiles[0].cwd || projectCwd);
          setSessions((prev) => [...prev, session]);
          nextTab = resetTabToSession(current, session.id);
          focusesSession = true;
        }
        setTabs((prev) =>
          prev.map((entry) => (entry.id === tab.id ? nextTab : entry)),
        );
        setDirtyFiles((prev) => {
          const updated = new Set(prev);
          for (const file of editorFiles) updated.delete(file.id);
          return updated;
        });
        setComposerFocused(focusesSession);
      };

      void confirmClosing(
        "Close all open files with unsaved changes?",
        editorFilesNow,
      ).then((ok) => ok && finishClose());
      return;
    }

    // Stage two: no files are open, so close every workspace tab.
    onCloseEveryTab();
  }, [confirmClosing, onCloseEveryTab, onCloseTab, projectCwd, seedSession, tabCloseScope]);

  const onClosePane = useCallback(
    async (sessionId?: string) => {
      if (anteViewIdRef.current) {
        closeAnteView();
        setComposerFocused(true);
        return;
      }
      // The project terminal is shared by every workspace tab in the project,
      // so pane and title-bar close buttons stay scoped to workspace tabs and
      // panes. ⌘W / Ctrl+W goes through onCloseFocused to reach the dock.
      if (!activeTab) return;
      const focusedSurface = findSurfacePane(activeTab, activeTab.focusedId);
      if (sessionId === undefined && focusedSurface) {
        onCloseFile(focusedSurface.pane.id, focusedSurface.pane.activeFileId);
        return;
      }
      const closingId = sessionId ?? activeTab.focusedId;
      const ids = leafIds(activeTab.layout);
      const sessionIds = ids.filter((paneId) =>
        sessionsRef.current.some((session) => session.id === paneId),
      );
      if (!sessionIds.includes(closingId)) return;
      if (!closeLeaf(activeTab, closingId)) {
        const closePlan = planWorkspaceTabClose({
          tabs: tabsRef.current,
          sessions: sessionsRef.current,
          closingTabId: activeTab.id,
          scope: tabCloseScope,
          worktreeOf: tabWorktreeOf,
        });
        if (closePlan.action === "keep") {
          onClearTabSession(activeTab.id, { selectNeighbor: true });
        } else {
          onCloseTab(activeTab.id);
        }
        return;
      }
      if (!(await confirmClosing("", () => [], undefined, () => [closingId]))) return;
      // The tab as it is now: it can have changed while it was asked.
      const tabNow = tabsRef.current.find((tab) => tab.id === activeTab.id);
      const nextTab = tabNow && leafIds(tabNow.layout).includes(closingId) && closeLeaf(tabNow, closingId);
      if (!nextTab) return;
      persistSession(sessionsRef.current.find((s) => s.id === closingId));
      setTabs((prev) =>
        prev.map((t) =>
          t.id === activeTab.id
            ? { ...t, layout: nextTab.layout, focusedId: nextTab.focusedId }
            : t,
        ),
      );
      if (closingId === tabNow.focusedId) {
        setComposerFocused(
          nextTab &&
            sessionsRef.current.some(
              (session) => session.id === nextTab.focusedId,
            ),
        );
      }
      void refreshHistory(sidebarCwd);
    },
    [
      activeTab,
      closeAnteView,
      confirmClosing,
      onCloseFile,
      onCloseTab,
      onClearTabSession,
      persistSession,
      refreshHistory,
      sidebarCwd,
      tabCloseScope,
    ],
  );

  /** The dock terminal that ⌘T / ⌘W act on while the keyboard is in the dock. */
  const focusedDockTerminal = useCallback(() => {
    // Require DOM focus as well as the dock flag: the flag outlives clicks on
    // chrome that does not clear it, and the shortcuts must follow the keyboard.
    const dockFocused =
      projectTerminalFocusedRef.current &&
      Boolean(document.activeElement?.closest("[data-project-terminal-dock]"));
    return focusedDockTerminalId(
      findProjectTerminal(projectTerminalsRef.current, projectCwdRef.current),
      dockFocused,
    );
  }, []);

  /** ⌘T / Ctrl+T: add a dock terminal while the dock has focus, else a tab. */
  const onNewFocused = useCallback(() => {
    if (focusedDockTerminal()) onNewTerminal();
    else onNew();
  }, [focusedDockTerminal, onNew, onNewTerminal]);

  /** ⌘W / Ctrl+W: close the focused dock terminal, else the focused pane. */
  const onCloseFocused = useCallback(() => {
    const fileId = focusedDockTerminal();
    if (fileId) onCloseProjectTerminal(fileId);
    else onClosePane();
  }, [focusedDockTerminal, onCloseProjectTerminal, onClosePane]);

  const onCloseTitleTab = useCallback(
    (id: string) => {
      // The inset layout shows an Ante as its own tab, which closing another
      // tab leaves alone.
      if (!insetLayoutRef.current) closeAnteView();
      const closePlan = planWorkspaceTabClose({
        tabs: tabsRef.current,
        sessions: sessionsRef.current,
        closingTabId: id,
        scope: tabCloseScope,
        worktreeOf: tabWorktreeOf,
      });
      if (closePlan.action === "keep" && id === activeTabIdRef.current) {
        onClosePane();
        return;
      }
      onCloseTab(id);
    },
    [onClosePane, onCloseTab, tabCloseScope],
  );

  /** Open tabs per workspace in the sidebar's project, keyed by worktree
   * path, so the switcher can show what each worktree still has open. */
  const worktreeTabStats = useMemo(() => {
    const stats = new Map<string, { tabs: number; busy: boolean }>();
    if (!sidebarCwd || sidebarCwd === "~" || isRemoteProjectPath(sidebarCwd))
      return stats;
    for (const tab of filterTabsForProject(tabs, sessions, sidebarCwd)) {
      const workspace = tabWorkspace(tab, sessions) ?? sidebarCwd;
      const key = pathKey(workspace);
      const entry = stats.get(key) ?? { tabs: 0, busy: false };
      entry.tabs += 1;
      entry.busy ||= leafIds(tab.layout).some(
        (id) => sessions.find((session) => session.id === id)?.busy,
      );
      stats.set(key, entry);
    }
    return stats;
  }, [tabs, sessions, sidebarCwd, tabWorkspace, workspaceNavigation.revision]);
  const deckProjectTabs = useMemo(() => {
    // A projectless session belongs to no project, so it stands on its own
    // rather than trailing the last project's tabs.
    const active = tabs.find((tab) => tab.id === activeTabId);
    if (active && !workspaceTabCwd(active, sessions)) return [active];
    // Each worktree keeps its own tabs; the others stay open, just hidden.
    const worktree = projectWorktree?.path ?? projectCwd;
    return filterTabsForProject(tabs, sessions, projectCwd).filter((tab) => {
      if (tab.id === activeTabId) return true;
      const workspace = tabWorkspace(tab, sessions);
      return !workspace || sameProjectPath(workspace, worktree);
    });
  }, [
    activeTabId,
    tabs,
    sessions,
    projectCwd,
    projectWorktree?.path,
    tabWorkspace,
    workspaceNavigation.revision,
  ]);

  const onNext = useCallback(() => {
    if (anteViewIdRef.current) {
      activateTab(activeTabId);
      return;
    }
    const index = deckProjectTabs.findIndex((t) => t.id === activeTabId);
    if (index >= 0)
      activateTab(deckProjectTabs[(index + 1) % deckProjectTabs.length].id);
  }, [activateTab, activeTabId, deckProjectTabs]);

  const onPrev = useCallback(() => {
    if (anteViewIdRef.current) {
      activateTab(activeTabId);
      return;
    }
    const index = deckProjectTabs.findIndex((t) => t.id === activeTabId);
    if (index >= 0) {
      activateTab(
        deckProjectTabs[
          (index - 1 + deckProjectTabs.length) % deckProjectTabs.length
        ].id,
      );
    }
  }, [activateTab, activeTabId, deckProjectTabs]);

  const onVisitBack = useCallback(() => {
    if (anteViewIdRef.current) {
      activateTab(activeTabIdRef.current);
      return;
    }
    const openIds = new Set(tabsRef.current.map((tab) => tab.id));
    const pruned = pruneTabVisitHistory(
      tabVisitRef.current,
      openIds,
      activeTabIdRef.current,
    );
    const next = tabVisitBack(pruned);
    if (!next || !openIds.has(next.current)) return;
    tabVisitFromHistoryRef.current = true;
    commitTabVisit(next);
    activateTab(next.current);
  }, [activateTab, commitTabVisit]);

  const onVisitForward = useCallback(() => {
    if (anteViewIdRef.current) {
      activateTab(activeTabIdRef.current);
      return;
    }
    const openIds = new Set(tabsRef.current.map((tab) => tab.id));
    const pruned = pruneTabVisitHistory(
      tabVisitRef.current,
      openIds,
      activeTabIdRef.current,
    );
    const next = tabVisitForward(pruned);
    if (!next || !openIds.has(next.current)) return;
    tabVisitFromHistoryRef.current = true;
    commitTabVisit(next);
    activateTab(next.current);
  }, [activateTab, commitTabVisit]);

  const onActivate = useCallback(
    (slot: number) => {
      const tab =
        slot < 0
          ? deckProjectTabs[deckProjectTabs.length - 1]
          : deckProjectTabs[slot];
      if (tab) activateTab(tab.id);
    },
    [activateTab, deckProjectTabs],
  );

  const onFocusPane = useCallback(
    (paneId: string) => {
      if (paneId === anteViewIdRef.current) {
        setAnteShownSessionFocused(false);
        setProjectTerminalFocused(false);
        setComposerFocused(true);
        return;
      }
      if (paneId === shownAnteSessionIdRef.current) {
        setAnteShownSessionFocused(true);
        setProjectTerminalFocused(false);
        setComposerFocused(true);
        return;
      }
      // Over the Ante, only its sidebar holds panes outside the workspace: a
      // launched session sliding away as another opens. Its late focus must
      // not close the Ante and send that session to its project.
      if (
        anteViewIdRef.current &&
        !tabsRef.current.some((tab) => leafIds(tab.layout).includes(paneId))
      )
        return;
      closeAnteView();
      if (
        tabsRef.current.find((tab) => tab.id === activeTabIdRef.current)
          ?.focusedId !== paneId
      )
        workspaceNavigation.cancel();
      setProjectTerminalFocused(false);
      if (inboxAskPortal?.sessionId === paneId) {
        setComposerFocused(true);
        return;
      }
      setTabs((prev) => {
        const selectedId = activeTabIdRef.current;
        const selected = prev.find((tab) => tab.id === selectedId);
        if (!selected || (selected.focusedId === paneId && !selected.diffFocused)) return prev;
        return prev.map((tab) => tab.id === selectedId
          ? { ...tab, focusedId: paneId, diffFocused: false }
          : tab);
      });
      setComposerFocused(
        sessionsRef.current.some((session) => session.id === paneId),
      );
    },
    [inboxAskPortal, closeAnteView],
  );

  const onOpenDiff = useCallback(
    (
      path?: string,
      session?: { sessionId: string; cwd: string },
      changeKind?: GitFileDiffKind,
      pin = false,
      options?: { exact?: boolean },
    ) => {
      void (async () => {
        const diffCwd = session?.cwd ?? gitCwdRef.current;
        const diffProjectCwd = session
          ? sessionsRef.current.find((entry) => entry.id === session.sessionId)
              ?.cwd
          : sidebarCwdRef.current;
        const resolved = path
          ? options?.exact
            ? path
            : ((await resolveOpenablePath(diffCwd, path)) ?? path)
          : undefined;
        if (resolved) rememberOpenedFile(diffCwd, resolved);
        setTabs((prev) =>
          prev.map((tab) => {
            if (tab.id !== activeTabId) return tab;
            if (session) {
              return openSessionChangesTab(
                tab,
                session.cwd,
                session.sessionId,
                resolved,
                diffProjectCwd,
                pin,
              );
            }
            if (loadDiffViewer() === "unified") {
              return openChangesTab(
                tab,
                diffCwd,
                resolved,
                changeKind,
                diffProjectCwd,
              );
            }
            if (!resolved) return tab;
            return openEditorTab(
              tab,
              newFileTab(resolved, diffCwd, true, changeKind, diffProjectCwd),
              { pin },
            );
          }),
        );
        setSidebarTab("changes", diffProjectCwd);
        setComposerFocused(false);
      })();
    },
    [activeTabId],
  );

  // An Ante view covers the workspace, so its session changes open on the
  // overview's Changes tab instead of in a project tab hidden behind it.
  const openAnteChanges = useCallback((request: AnteChangesRequest) => {
    setAnteShownSession(null);
    setAnteOverviewDocument(null);
    setAnteChangesRequest(request);
    setAnteOverviewTab("changes");
    setAnteOverviewOpen(true);
  }, []);
  const onOpenAnteDiff = useCallback(
    (path?: string, session?: { sessionId: string; cwd: string }) => {
      if (!session) {
        onOpenDiff(path);
        return;
      }
      openAnteChanges({ path });
    },
    [onOpenDiff, openAnteChanges],
  );
  const onCommitAnteChanges = useCallback(
    () => openAnteChanges({}),
    [openAnteChanges],
  );

  const onOpenWorkingTreeDiff = useCallback(
    (path: string, kind?: GitFileDiffKind, pin?: boolean) =>
      onOpenDiff(path, undefined, kind, pin, { exact: true }),
    [onOpenDiff],
  );

  /** Stack one section's working-tree changes in one review, whatever the diff-view setting. */
  const onOpenAllChanges = useCallback(
    (kind: GitFileDiffKind) => {
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === activeTabId
            ? openChangesTab(
                tab,
                gitCwdRef.current,
                undefined,
                kind,
                sidebarCwdRef.current,
              )
            : tab,
        ),
      );
      setComposerFocused(false);
    },
    [activeTabId],
  );

  const onOpenCommit = useCallback(
    (commit: GitHistoryCommit, pin?: boolean) => {
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === activeTabId
            ? openCommitTab(
                tab,
                gitCwdRef.current,
                {
                  sha: commit.sha,
                  shortSha: commit.shortSha,
                  subject: commit.subject,
                },
                sidebarCwdRef.current,
                pin,
              )
            : tab,
        ),
      );
      setComposerFocused(false);
    },
    [activeTabId],
  );

  const onShowSourceControl = useCallback(() => {
    setSidebarTab("changes");
  }, []);

  const onToggleChanges = useCallback(() => {
    onShowSourceControl();
  }, [onShowSourceControl]);

  const onReorderTabs = useCallback(
    (ids: string[], movedId?: string) => {
      setTabs((prev) => {
        const visibleIds = new Set(ids);
        const visibleTabs = prev.filter((tab) => visibleIds.has(tab.id));
        if (movedId) {
          const reordered = applyGroupedReorder(
            visibleTabs,
            ids,
            movedId,
            projectOfTab,
          );
          return reordered ? mergeOrderedSubset(prev, reordered) : prev;
        }
        return mergeOrderedSubset(prev, orderByIds(visibleTabs, ids));
      });
    },
    [projectOfTab],
  );

  const onReorderFiles = useCallback((paneId: string, ids: string[]) => {
    setTabs((prev) =>
      prev.map((tab) => {
        const found = findSurfacePane(tab, paneId);
        if (!found) return tab;
        return withSurfacePanes(
          tab,
          found.kind,
          surfacePanes(tab, found.kind).map((pane) =>
            pane.id === paneId
              ? { ...pane, files: orderByIds(pane.files, ids) }
              : pane,
          ),
        );
      }),
    );
  }, []);

  const onMovePane = useCallback(
    (fromId: string, toId: string, edge: PaneEdge) => {
      setTabs((prev) =>
        prev.map((tab) => {
          return leafIds(tab.layout).includes(fromId)
            ? {
                ...tab,
                layout: movePane(tab.layout, fromId, toId, edge),
                focusedId: fromId,
              }
            : tab;
        }),
      );
    },
    [],
  );

  const onDetachPane = useCallback(
    (paneId: string, targetTabId: string, position: "before" | "after") => {
      const result = applyDetachPaneToTab({
        tabs: tabsRef.current,
        paneId,
        targetTabId,
        position,
      });
      if (!result) return;

      tabsRef.current = result.tabs;
      setTabs(result.tabs);
      setProjectTerminalFocused(false);
      activateTab(result.activeTabId, result.focusedId);
    },
    [activateTab],
  );

  const focusOpenSession = useCallback((sessionId: string) => {
    const tab = findOpenSessionTab(
      tabsRef.current,
      sessionsRef.current,
      sessionId,
    );
    if (!tab) return false;
    loadedSessionCache.current.delete(sessionId);
    setActiveTabId(tab.id);
    setTabs((prev) =>
      prev.map((entry) =>
        entry.id === tab.id ? { ...entry, focusedId: sessionId } : entry,
      ),
    );
    setComposerFocused(true);
    return true;
  }, []);

  const replaceBlankPaneWithSession = useCallback((session: Session) => {
    const tab =
      tabsRef.current.find((entry) => entry.id === activeTabIdRef.current) ??
      tabsRef.current[0];
    if (!tab) return false;

    const paneId = isDisposableSession(
      sessionsRef.current.find((entry) => entry.id === tab.focusedId),
    )
      ? tab.focusedId
      : leafIds(tab.layout).find((id) =>
          isDisposableSession(sessionsRef.current.find((entry) => entry.id === id)),
        );
    if (!paneId || paneId === session.id) return false;

    lastPersisted.current.delete(paneId);
    {
      const blank = sessionsRef.current.find((entry) => entry.id === paneId);
      if (blank) void forgetHarnessSession(blank.harness, paneId);
    }
    setSessions((prev) => {
      const next = prev.filter((entry) => entry.id !== paneId);
      return next.some((entry) => entry.id === session.id)
        ? next
        : [...next, session];
    });
    setTabs((prev) =>
      prev.map((entry) =>
        entry.id === tab.id
          ? {
              ...entry,
              layout: replaceLeafId(entry.layout, paneId, session.id),
              focusedId: session.id,
            }
          : entry,
      ),
    );
    setActiveTabId(tab.id);
    setComposerFocused(true);
    return true;
  }, []);

  const invalidateLoadedSession = useCallback((sessionId: string) => {
    openingSessionIds.current.delete(sessionId);
    loadedSessionCache.current.delete(sessionId);
    sessionLoads.current.delete(sessionId);
    sessionLoadEpochs.current.set(
      sessionId,
      (sessionLoadEpochs.current.get(sessionId) ?? 0) + 1,
    );
  }, []);

  const loadStoredSession = useCallback(
    (sessionId: string): Promise<Session | null> => {
      // Its own copy is not the saved chat any more, and is kept as a chat of its own.
      const closed = isSaveRefused(sessionId) && !sessionsRef.current.some((session) => session.id === sessionId);
      if (closed) loadedSessionCache.current.delete(sessionId);
      // The cache owns closed sessions only. Transfer this reference into
      // live state instead of retaining a stale duplicate while it changes.
      const cached = takeLoadedSession(loadedSessionCache.current, sessionId);
      if (cached) return Promise.resolve(cached);

      const pending = sessionLoads.current.get(sessionId);
      if (pending) return pending;

      const epoch = sessionLoadEpochs.current.get(sessionId) ?? 0;
      const loading = (closed ? releaseRefused(sessionId).then(() => readSession(sessionId)) : readSession(sessionId))
        .then((loaded) => {
          if (
            !loaded ||
            chatHolds.removing.has(sessionId) ||
            (sessionLoadEpochs.current.get(sessionId) ?? 0) !== epoch
          ) {
            return null;
          }
          return loaded;
        })
        .catch(() => null);
      sessionLoads.current.set(sessionId, loading);
      void loading.then(() => {
        if (sessionLoads.current.get(sessionId) === loading) {
          sessionLoads.current.delete(sessionId);
        }
      });
      return loading;
    },
    [],
  );

  // Another window opened this chat: a copy cached here is about to go stale.
  useEffect(() => {
    // The window's own listener: a global one would also hear its own claims.
    const listening = getCurrentWindow().listen<string>(SESSION_CLAIMED_EVENT, ({ payload: id }) => {
      if (sessionsRef.current.some((session) => session.id === id)) return;
      invalidateLoadedSession(id);
      noteClaimedElsewhere(id);
    });
    return () => {
      void listening.then((unlisten) => unlisten());
    };
  }, [invalidateLoadedSession]);

  /** Loads a chat this window has claimed and adds it to the live ones. */
  const installStoredSession = useCallback(
    async (sessionId: string): Promise<Session | null> => {
      // A copy that is opened is a chat like any other. The one it came from does not write to it any more.
      leaveCopy(sessionId);
      const restored = await loadStoredSession(sessionId);
      if (!restored || chatHolds.removing.has(sessionId)) return null;
      loadedSessionCache.current.delete(sessionId);
      const appeared = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (appeared) return appeared;
      if (
        !restored.worktreeRemoved &&
        restored.providerSessionId &&
        isLiveHarness(restored.harness)
      ) {
        bindHarnessSession(
          restored.harness,
          restored.id,
          restored.providerSessionId,
          sessionWorkCwd(restored),
          restored.providerAccountId,
          restored.blocks,
        );
      }
      if (unsavedChat(restored.id)) lastPersisted.current.delete(restored.id);
      else lastPersisted.current.set(restored.id, persistFingerprint(restored));
      if (!sessionsRef.current.some((session) => session.id === restored.id)) {
        const next = [...sessionsRef.current, restored];
        sessionsRef.current = next;
        setSessions(next);
        // Provider log reads (old shell labels, subagent trails, interjections)
        // must not sit between the hotkey and the saved conversation. Apply
        // them later only if this transcript has not advanced in the meantime.
        void repairSession(restored, { persist: false })
          .then((repaired) => {
            if (repaired.blocks === restored.blocks) return;
            updateSessionState(sessionsRef, setSessions, (current) => {
              let changed = false;
              const next = current.map((session) => {
                if (session.id !== restored.id) return session;
                const repairedSession = applySessionRepair(
                  session,
                  restored,
                  repaired,
                );
                changed ||= repairedSession !== session;
                return repairedSession;
              });
              return changed ? next : current;
            });
          })
          .catch(() => undefined);
      }
      return restored;
    },
    [loadStoredSession],
  );

  const ensureOpenSession = useCallback(
    async (sessionId: string): Promise<Session | null> => {
      const open = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (open) return open;

      openingSessionIds.current.add(sessionId);
      const opened = await withSessionClaim(sessionId, () =>
        installStoredSession(sessionId),
      );
      if (!opened) {
        openingSessionIds.current.delete(sessionId);
        void refreshHistory(sidebarCwd);
      }
      return opened;
    },
    [installStoredSession, refreshHistory, sidebarCwd],
  );

  const onPrefetchHistorySession = useCallback(
    (sessionId: string) => {
      if (
        activeSessionPrefetch.current ||
        !mayReadAhead(sessionId, {
          removing: chatHolds.removing,
          open: sessionsRef.current,
          read: loadedSessionCache.current,
          reading: sessionLoads.current,
        })
      ) {
        return;
      }
      const loading = loadUnlessElsewhere(sessionId, () => loadStoredSession(sessionId));
      activeSessionPrefetch.current = loading;
      void loading.then((loaded) => {
        if (
          loaded &&
          !chatHolds.removing.has(sessionId) &&
          !sessionsRef.current.some((session) => session.id === sessionId)
        ) {
          keptAsRead(loaded);
          rememberLoadedSession(loadedSessionCache.current, loaded);
        }
        if (activeSessionPrefetch.current === loading) {
          activeSessionPrefetch.current = null;
        }
      });
    },
    [loadStoredSession],
  );

  const revealLinkedSessionUpdate = useCallback(
    (sessionId: string, update: LinkedSessionUpdate) => {
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      if (!session?.linkedWorkItem) return;
      if (
        session.linkedWorkItemUpdateCard?.updatedAt === update.updatedAt &&
        session.linkedWorkItemUpdateCard.status !== "error"
      ) {
        return;
      }
      if (
        linkedWorkItemActivityFetches.current.get(sessionId) ===
        update.updatedAt
      ) {
        return;
      }
      const pending = pendingLinkedWorkItemUpdateCard(update);
      linkedWorkItemActivityFetches.current.set(sessionId, update.updatedAt);
      // A stale/error card should not remain visible while fresh details load.
      // The session itself is already open; this request stays fully detached
      // from the navigation path.
      setLinkedWorkItemUpdateCard(sessionId, (current) =>
        current?.updatedAt === update.updatedAt && current.status === "ready"
          ? current
          : undefined,
      );

      void githubWorkItemThread(
        session.cwd,
        session.linkedWorkItem.repo,
        session.linkedWorkItem.kind,
        session.linkedWorkItem.number,
        { force: true },
      ).then(
        (thread) => {
          if (
            linkedWorkItemActivityFetches.current.get(sessionId) !==
            pending.updatedAt
          ) {
            return;
          }
          linkedWorkItemActivityFetches.current.delete(sessionId);
          if (
            linkedSessionUpdatesRef.current.get(sessionId)?.updatedAt !==
            pending.updatedAt
          ) {
            return;
          }
          setLinkedWorkItemUpdateCard(sessionId, () =>
            completeLinkedWorkItemUpdateCard(pending, thread),
          );
        },
        () => {
          if (
            linkedWorkItemActivityFetches.current.get(sessionId) !==
            pending.updatedAt
          ) {
            return;
          }
          linkedWorkItemActivityFetches.current.delete(sessionId);
          if (
            linkedSessionUpdatesRef.current.get(sessionId)?.updatedAt !==
            pending.updatedAt
          ) {
            return;
          }
          setLinkedWorkItemUpdateCard(sessionId, () =>
            failLinkedWorkItemUpdateCard(pending),
          );
        },
      );
    },
    [setLinkedWorkItemUpdateCard],
  );

  const onAskInboxItem = useCallback(
    (item: InboxItem): Promise<string> => {
      const key = inboxAskKey(item);
      const pending = openingInboxSessions.current.get(key);
      if (pending) return pending;
      const opening = (async () => {
        let session = sessionsRef.current.find(
          (entry) => entry.inboxAsk?.key === key,
        );
        if (!session) {
          const candidate = item.projectPath || sidebarCwd;
          const cwd =
            candidate && candidate !== "~"
              ? candidate
              : (lastProjectPath() ?? (await invoke<string>("default_cwd")));
          const description =
            item.provider === "linear" || item.provider === "jira"
              ? await inboxTrackerDescription(item)
              : item.provider === "gitlab" &&
                  (item.kind === "issue" || item.kind === "pr")
                ? (
                    peekGitlabWorkItemDetails(
                      item.repo,
                      item.kind,
                      item.number,
                    ) ??
                    (await gitlabWorkItemDetails(
                      item.repo,
                      item.kind,
                      item.number,
                    ))
                  ).body
                : item.provider === "azuredevops" &&
                    (item.kind === "issue" || item.kind === "pr")
                  ? (
                      peekAzureDevOpsWorkItemDetails(
                        item.repo,
                        item.kind,
                        item.number,
                      ) ??
                      (await azureDevOpsWorkItemDetails(
                        item.repo,
                        item.kind,
                        item.number,
                      ))
                    ).body
                  : undefined;
          session = {
            ...newDefaultSession(cwd),
            title: `Ask · ${item.title}`,
            inboxAsk: {
              key,
              title: item.title,
              url: item.url,
              provider: item.provider,
              description,
            },
          };
          sessionsRef.current = [...sessionsRef.current, session];
          setSessions(sessionsRef.current);
        }
        return session.id;
      })();
      openingInboxSessions.current.set(key, opening);
      void opening.then(
        () => openingInboxSessions.current.delete(key),
        () => openingInboxSessions.current.delete(key),
      );
      return opening;
    },
    [sidebarCwd],
  );

  const onRestartInboxAsk = useCallback(
    async (item: InboxItem): Promise<string> => {
      const id = await onAskInboxItem(item);
      const current = sessionsRef.current.find((session) => session.id === id)!;
      const hold = chatHolds.take("reset", [id]);
      try {
        await stopSessionForRemoval(id);
        const stopped =
          sessionsRef.current.find((session) => session.id === id) ?? current;
        await Promise.all(
          sessionChildHarnesses(stopped).map((harness) =>
            forgetHarnessSession(harness, id),
          ),
        );
        const imagePaths = stopped.blocks.flatMap((block) =>
          block.role === "image" && block.image ? [block.image.path] : [],
        );
        await deleteSession(id, imagePaths);
        const fresh = {
          ...newSession(
            stopped.harness,
            stopped.cwd,
            stopped.model,
            stopped.runtimeMode,
            stopped.modelSettings,
          ),
          title: stopped.title,
          inboxAsk: stopped.inboxAsk,
        };
        handOverDraft(id, fresh.id);
        const next = sessionsRef.current.map((session) =>
          session.id === id ? fresh : session,
        );
        sessionsRef.current = next;
        setSessions(next);
        setInboxAskPortal((portal) =>
          portal?.sessionId === id
            ? { ...portal, sessionId: fresh.id }
            : portal,
        );
        return fresh.id;
      } finally {
        hold.release();
      }
    },
    [onAskInboxItem, stopSessionForRemoval],
  );

  useEffect(() => {
    if (!inboxAskPortal || !inboxViewOpen) return;
    setComposerFocused(true);
  }, [inboxAskPortal, inboxViewOpen]);

  /** The last Ante opened, which the shortcut brings back. */
  const lastAnteIdRef = useRef<string | undefined>(undefined);

  /** An Ante's conversation is a view over the existing workspace tabs. */
  const onOpenAnte = useCallback(
    async (anteId: string) => {
      setAnteActivity(null);
      workspaceNavigation.cancel();
      const request = ++anteViewRequest.current;
      lastAnteIdRef.current = anteId;
      const session = await ensureAnteSession(anteId, {
        home: homeDir,
        load: ensureOpenSession,
        create: (path) => newDefaultSession(path),
        add: (created) => {
          sessionsRef.current = [...sessionsRef.current, created];
          setSessions(sessionsRef.current);
        },
      });
      if (!session) {
        const elsewhere = findAnte(anteId)?.sessionId;
        if (elsewhere) void revealInOtherWindow(elsewhere);
        return;
      }
      if (request !== anteViewRequest.current) return;
      // What the last Ante had open over its overview is its own; another
      // Ante opens on its list.
      if (anteViewIdRef.current !== session.id) {
        setAnteShownSession(null);
        setAnteShownSessionFocused(false);
        setAnteOverviewDocument(null);
      }
      anteViewIdRef.current = session.id;
      saveOpenAnte(anteId);
      // App views close with the Ante's arrival, not before the await, so
      // the workspace tab never shows between them.
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      setAnteViewId(session.id);
      if (insetLayoutRef.current) {
        setOpenAnteTabs((current) =>
          current.includes(anteId) ? current : [...current, anteId],
        );
      }
      setProjectTerminalFocused(false);
      setComposerFocused(true);
      setComposerFocusToken((token) => token + 1);
    },
    [ensureOpenSession, workspaceNavigation.cancel],
  );

  // An Ante open when the app last closed opens again; a moved window keeps
  // what it carried.
  const reopenedAnte = useRef(false);
  useEffect(() => {
    if (reopenedAnte.current) return;
    reopenedAnte.current = true;
    if (windowTransfer || fresh || !antesEnabled) return;
    const anteId = loadOpenAnte();
    if (anteId && findAnte(anteId)) void onOpenAnte(anteId);
    else if (anteId) saveOpenAnte(undefined);
  }, [fresh, antesEnabled, onOpenAnte, windowTransfer]);

  /** The shortcut opens the last Ante, or the first on the rail. */
  const onToggleAnte = useCallback(() => {
    if (anteViewIdRef.current) {
      closeAnteView();
      setComposerFocused(true);
      return;
    }
    if (!antesEnabled) return;
    const last = lastAnteIdRef.current;
    const anteId =
      (last && findAnte(last) ? last : undefined) ?? listAntes()[0]?.id;
    if (anteId) void onOpenAnte(anteId);
  }, [closeAnteView, antesEnabled, onOpenAnte]);

  /**
   * The workspace agent opens in the floating chat (a panel above the app, so
   * the view the user is in stays visible); where that is unavailable it
   * opens as the in-app Ante view.
   */
  const openWorkspaceAgent = useCallback(() => {
    const ante = ensureWorkspaceAgent();
    if (IS_MAC && isTauri() && antesEnabled) {
      void invoke("ante_chat_open", { anteId: ante.id }).catch(
        () => void onOpenAnte(ante.id),
      );
      return;
    }
    void onOpenAnte(ante.id);
  }, [antesEnabled, onOpenAnte]);
  const openWorkspaceAgentRef = useRef(openWorkspaceAgent);
  openWorkspaceAgentRef.current = openWorkspaceAgent;

  // The built-in agent exists from first launch, and for existing users from
  // this upgrade; ensuring it again is a no-op.
  useEffect(() => {
    ensureWorkspaceAgent();
    const onAsk = () => openWorkspaceAgentRef.current();
    window.addEventListener(ASK_ANTE_EVENT, onAsk);
    return () => window.removeEventListener(ASK_ANTE_EVENT, onAsk);
  }, []);

  /** A new Ante opens straight away, ready to be told what it works on. */
  const onCreateAnte = useCallback((projects?: readonly string[]) => {
    const anteId = createAnte(projects).id;
    setAnteSettingsFor(anteId);
    void onOpenAnte(anteId);
  }, [onOpenAnte]);

  const onResetAnte = useCallback(
    async (sessionId: string): Promise<void> => {
      const current = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (!current || !isAnteSession(sessionId))
        throw new Error("This Ante agent's conversation is no longer available.");
      if (chatHolds.removing.has(sessionId))
        throw new Error("This conversation is already being reset.");

      const hold = chatHolds.take("reset", [sessionId]);
      pendingPersist.current.delete(sessionId);
      invalidateLoadedSession(sessionId);
      try {
        await resetAnteSession(current, {
          stop: async (id) => {
            const latest = (await stopSessionForRemoval(id)) ?? current;
            const stopped = {
              ...stopStreaming(latest),
              queueStatus: "paused" as const,
              queuePauseReason: "interrupted" as const,
            };
            sessionsRef.current = sessionsRef.current.map((session) =>
              session.id === id ? stopped : session,
            );
            setSessions(sessionsRef.current);
            return stopped;
          },
          remove: async (stopped) => {
            await Promise.all(
              sessionChildHarnesses(stopped).map((harness) =>
                forgetHarnessSession(harness, sessionId),
              ),
            );
            await flushSessionCheckpoint(sessionId);
            const imagePaths = stopped.blocks.flatMap((block) =>
              block.role === "image" && block.image ? [block.image.path] : [],
            );
            await orchestrator.deleteSession(sessionId, () =>
              deleteSession(sessionId, imagePaths),
            );
          },
          replace: (fresh) => {
            pendingPersist.current.delete(sessionId);
            lastPersisted.current.delete(sessionId);
            lastPersistedUserBlock.current.delete(sessionId);
            lastBoundProvider.current.delete(sessionId);
            invalidateLoadedSession(sessionId);
            // What is typed there and was not taken.
            handOverDraft(sessionId, fresh.id);
            sessionsRef.current = sessionsRef.current.map((session) =>
              session.id === sessionId ? fresh : session,
            );
            setSessions(sessionsRef.current);
            setHistory((history) =>
              history.filter((entry) => entry.id !== sessionId),
            );
            setStoredLinkedSessions((history) =>
              history.filter((entry) => entry.id !== sessionId),
            );
            if (anteViewIdRef.current === sessionId) {
              anteViewRequest.current += 1;
              anteViewIdRef.current = fresh.id;
              setAnteViewId(fresh.id);
              setComposerFocused(true);
              setComposerFocusToken((token) => token + 1);
            }
          },
        });
      } finally {
        hold.release();
      }
    },
    [invalidateLoadedSession, stopSessionForRemoval],
  );

  const onSelectHistorySession = useCallback(
    async (sessionId: string) => {
      workspaceNavigation.cancel();
      let session = await ensureOpenSession(sessionId);
      if (!session) {
        void revealInOtherWindow(sessionId);
        return;
      }
      if (session.inboxAsk) return;
      const ante = anteForSession(session.id);
      if (ante) {
        await onOpenAnte(ante.id);
        return;
      }
      const parentId =
        session.orchestrationLeadId ??
        orchestrator.forSession(sessionId)?.leadId;
      if (parentId && parentId !== sessionId) {
        setInspectedWorkerId(sessionId);
        session = await ensureOpenSession(parentId);
        if (!session) return;
      }
      setSearchViewOpen(false);
      setSettingsOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      if (looksLikeProject(session.cwd))
        setProjectCwd(normalizeProjectPath(session.cwd));
      const linkedUpdate = linkedSessionUpdatesRef.current.get(session.id);
      if (focusOpenSession(session.id)) {
        if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
        return;
      }
      if (replaceBlankPaneWithSession(session)) {
        if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
        return;
      }
      const tab = newTab(session.id);
      appendTab(tab, session.cwd);
      setActiveTabId(tab.id);
      setComposerFocused(true);
      if (linkedUpdate) revealLinkedSessionUpdate(session.id, linkedUpdate);
    },
    [
      appendTab,
      ensureOpenSession,
      onOpenAnte,
      focusOpenSession,
      replaceBlankPaneWithSession,
      revealLinkedSessionUpdate,
    ],
  );

  const onOpenAnteLaunchedSession = useCallback(
    async (sessionId: string) => {
      const session = await ensureOpenSession(sessionId);
      if (!session) {
        if (await revealInOtherWindow(sessionId)) return;
        throw new Error("This session is no longer available.");
      }
      closeAnteView();
      setSidebarTab("sessions", session.cwd);
      await onSelectHistorySession(sessionId);
    },
    [ensureOpenSession, closeAnteView, setSidebarTab, onSelectHistorySession],
  );
  // J-D4: the scope each session's current grant was decided with. Set at
  // turn start and replaced by the next turn, so an output grant stays output
  // even when its launcher disappears while the grant is still live.
  const turnAccessScopeRef = useRef(new Map<string, "output">());
  // J-D4: a session started by an agent, or by an /operator thread, may publish its output.
  const launchedWithOutputAccess = useCallback((sessionId: string) => {
    const launcher = launcherOf(
      sessionId,
      new Set(sessionsRef.current.map((s) => s.id)),
      listAntes().map((m) => ({
        id: m.id,
        sessionId: m.sessionId,
        name: anteLook(m).name,
      })),
    );
    if (!launcher || launcher.kind === "lead") return false;
    if (launcher.kind === "ante") return true;
    const caller = sessionsRef.current.find((s) => s.id === launcher.sessionId);
    return (
      !!caller &&
      (isAnteSession(caller.id) || operatorEnabledInThread(caller.blocks))
    );
  }, []);
  const onOpenAnteLaunchPreview = useCallback(
    async (launchedId: string, url: string) => {
      await onOpenAnteLaunchedSession(launchedId);
      const launched = sessionsRef.current.find((s) => s.id === launchedId);
      requestPreview(url, launched ? sessionWorkCwd(launched) : undefined);
    },
    [onOpenAnteLaunchedSession],
  );
  const selectHistorySessionRef = useRef(onSelectHistorySession);
  selectHistorySessionRef.current = onSelectHistorySession;

  // A launched session opens over the overview, where it can be followed,
  // answered or stopped without leaving the chat. Back lands on every session
  // the Ante started; opening the one already shown hides it again.
  const showAnteLaunchedSession = useCallback(
    async (anteSessionId: string, launchedId: string) => {
      if (shownAnteSessionIdRef.current === launchedId) {
        setAnteShownSession(null);
        return;
      }
      // Load it first, then switch in one step: the overview goes straight
      // from what it shows to this session, never through the list.
      const session = await ensureOpenSession(launchedId).catch(() => null);
      if (anteViewIdRef.current !== anteSessionId) return;
      setAnteOverviewTab("sessions");
      setAnteOverviewDocument(null);
      setAnteOverviewOpen(true);
      // One that is gone leaves the sessions list open, which says so.
      if (!session) {
        setAnteShownSession(null);
        return;
      }
      setAnteShownSession(launchedId);
      setAnteShownSessionFocused(true);
      setProjectTerminalFocused(false);
      setComposerFocused(true);
    },
    [ensureOpenSession],
  );
  const launcherLinks = useRef(
    new Map<string, { key: string; link: SessionLauncherLink }>(),
  );
  const historyRef = useRef(history);
  historyRef.current = history;
  const sessionLauncher = useCallback(
    (sessionId: string): SessionLauncherLink | undefined => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      const ids = new Set([
        ...sessionsRef.current.map((s) => s.id),
        ...historyRef.current.map((h) => h.id),
      ]);
      const launcher = launcherOf(
        sessionId,
        ids,
        listAntes().map((m) => ({
          id: m.id,
          sessionId: m.sessionId,
          name: anteLook(m).name,
        })),
        session?.orchestrationLeadId,
      );
      if (!launcher) {
        if (!sessionId.startsWith("app-")) return undefined;
        const gone = launcherLinks.current.get(sessionId);
        if (gone?.key === "gone") return gone.link;
        const link = { label: "a session that was removed" };
        launcherLinks.current.set(sessionId, { key: "gone", link });
        return link;
      }
      const caller =
        launcher.kind === "ante"
          ? undefined
          : (sessionsRef.current.find((s) => s.id === launcher.sessionId) ??
            historyRef.current.find((h) => h.id === launcher.sessionId));
      const label =
        launcher.kind === "ante"
          ? launcher.name
          : caller
            ? sessionDisplayTitle(caller.title, caller.harness)
            : "another session";
      const key = `${launcher.kind}:${launcher.sessionId}:${label}`;
      const cached = launcherLinks.current.get(sessionId);
      if (cached?.key === key) return cached.link;
      const link: SessionLauncherLink = {
        label,
        onOpen: () =>
          void (
            launcher.kind === "ante"
              ? onOpenAnte(launcher.anteId)
              : onSelectHistorySession(launcher.sessionId)
          )
            .then(() => revealLaunchCard(sessionId))
            .catch(console.error),
      };
      launcherLinks.current.set(sessionId, { key, link });
      return link;
    },
    [onOpenAnte, onSelectHistorySession],
  );
  const onOpenAnteSession = useCallback(
    (
      anteSessionId: string,
      _turnId: string,
      _blocks: Block[],
      launchedId: string,
    ) => showAnteLaunchedSession(anteSessionId, launchedId),
    [showAnteLaunchedSession],
  );

  const openReminderSession = useCallback(
    async (sessionId: string) => {
      const session = await ensureOpenSession(sessionId);
      if (!session) {
        if (await revealInOtherWindow(sessionId)) return;
        throw new Error("This conversation is no longer available.");
      }
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      setSettingsOpen(false);
      setFilePickerOpen(false);
      setSidebarTab("sessions", session.cwd);
      setProjectCwd(session.cwd);
      setRecents(rememberProject(session.cwd));
      await onSelectHistorySession(sessionId);
    },
    [ensureOpenSession, onSelectHistorySession],
  );

  const ensureReminderSessionsSaved = useCallback(
    async (ids: readonly string[]) => {
      for (const id of ids) {
        const session = sessionsRef.current.find(
          (session) => session.id === id,
        );
        if (session && !(await upsertSession(session))) {
          throw new Error(
            "Send a message in this conversation before setting a reminder.",
          );
        }
      }
    },
    [],
  );

  const sessionReminders = useSessionReminders(
    openReminderSession,
    ensureReminderSessionsSaved,
    sessions
      .filter((session) => !session.inboxAsk)
      .map((session) => session.id),
    { busyIds: busySessionIds, needsInputIds: approvalSessionIds },
  );

  const dismissNoticesForContinuedSession = useCallback(
    (sessionId: string) => {
      void sessionReminders.dismissDue(sessionId);
      const updatedAt = sessionsRef.current.find(
        (session) => session.id === sessionId,
      )?.linkedWorkItemUpdateCard?.updatedAt;
      if (updatedAt == null) return;
      markLinkedSessionUpdateSeen(sessionId, updatedAt);
      setLinkedWorkItemUpdateCard(sessionId, (card) =>
        card?.updatedAt === updatedAt ? undefined : card,
      );
    },
    [sessionReminders.dismissDue, setLinkedWorkItemUpdateCard],
  );

  const onPlaceSessionOnPane = useCallback(
    async (sessionId: string, targetId: string, edge: PaneEdge) => {
      if (sessionId === targetId) return;
      const targetTab = tabsRef.current.find((tab) =>
        leafIds(tab.layout).includes(targetId),
      );
      if (!targetTab) return;

      const alreadyHere = leafIds(targetTab.layout).includes(sessionId);
      if (!alreadyHere) {
        const session = await ensureOpenSession(sessionId);
        if (!session) return;
      }

      const tab = tabsRef.current.find((entry) => entry.id === targetTab.id);
      if (!tab || !leafIds(tab.layout).includes(targetId)) return;

      const replaceTarget =
        !leafIds(tab.layout).includes(sessionId) &&
        isDisposableSession(
          sessionsRef.current.find((entry) => entry.id === targetId),
        );

      if (replaceTarget) {
        lastPersisted.current.delete(targetId);
        const blank = sessionsRef.current.find(
          (entry) => entry.id === targetId,
        );
        if (blank) void forgetHarnessSession(blank.harness, targetId);
      }

      const result = applyPlaceSessionOnPane({
        tabs: tabsRef.current,
        sessions: sessionsRef.current,
        sessionId,
        targetId,
        edge,
        replaceTarget,
        scope: tabCloseScope,
        createReplacement: (seed) =>
          newDefaultSession(
            seed?.cwd ?? projectCwdRef.current,
            seed?.runtimeMode,
          ),
      });
      if (!result) return;

      sessionsRef.current = result.sessions;
      tabsRef.current = result.tabs;
      setSessions(result.sessions);
      setTabs(result.tabs);
      setActiveTabId(result.activeTabId);
      setProjectTerminalFocused(false);
      setComposerFocused(true);
    },
    [ensureOpenSession, tabCloseScope],
  );

  const onPlaceTabOnPane = useCallback(
    (sourceTabId: string, targetId: string, edge: PaneEdge) => {
      const targetTab = tabsRef.current.find((tab) =>
        leafIds(tab.layout).includes(targetId),
      );
      if (!targetTab || targetTab.id === sourceTabId) return;

      const blankTarget = sessionsRef.current.find(
        (session) => session.id === targetId && isDisposableSession(session),
      );
      const result = applyPlaceTabOnPane({
        tabs: tabsRef.current,
        sessions: sessionsRef.current,
        sourceTabId,
        targetId,
        edge,
        replaceTarget: blankTarget != null,
      });
      if (!result) return;

      if (blankTarget) {
        lastPersisted.current.delete(blankTarget.id);
        void forgetHarnessSession(blankTarget.harness, blankTarget.id);
      }
      sessionsRef.current = result.sessions;
      tabsRef.current = result.tabs;
      setSessions(result.sessions);
      setTabs(result.tabs);
      setActiveTabId(result.activeTabId);
      setProjectTerminalFocused(false);
      setComposerFocused(
        result.sessions.some((session) => session.id === result.focusedId),
      );
    },
    [],
  );

  /** Rejects when the title is not changed, or for a chat that is open, not saved yet. */
  const renameSession = useCallback(
    async (sessionId: string, displayTitle: string): Promise<void> => {
      const trimmed = displayTitle.trim();
      if (!trimmed) return;
      invalidateLoadedSession(sessionId);
      try {
        await renameChat(sessionId, trimmed, {
          open: (id) => sessionsRef.current.find((session) => session.id === id),
          show: (updated) => {
            setSessions((prev) => prev.map((session) => (session.id === sessionId ? updated : session)));
            loadedSessionCache.current.delete(sessionId);
          },
          persist: persistSession,
        });
        if (sessionsRef.current.some((session) => session.id === sessionId)) return;
        lastPersisted.current.delete(sessionId);
        invalidateLoadedSession(sessionId);
      } finally {
        void refreshHistory(sidebarCwd);
      }
    },
    [invalidateLoadedSession, persistSession, refreshHistory, sidebarCwd],
  );

  const onRenameHistorySession = useCallback(
    async (sessionId: string, displayTitle: string) => {
      // The window that has the chat saves its own copy over this one.
      if (!sessionsRef.current.some((session) => session.id === sessionId) && (await revealInOtherWindow(sessionId))) {
        void message(`This conversation is open in another window, which is in front now. Rename it there to “${displayTitle.trim()}”.`, {
          title: "Not renamed",
          kind: "info",
        });
        return;
      }
      await renameSession(sessionId, displayTitle).catch((error: unknown) => {
        // A save that failed is told, and tried again, by itself.
        if (isAfterSubmit(error)) return;
        void message(`Could not rename this conversation to “${displayTitle.trim()}”.\n\n${errorText(error)}`, { title: "Ante Desktop", kind: "error" });
      });
    },
    [renameSession],
  );

  const checkOpenWorktreeFiles = useCallback((path: string) => {
    assertWorktreeFilesClosed(path, [
      ...filesInWorkspaceTabs(tabsRef.current),
      ...projectTerminalsRef.current.flatMap((dock) => dock.pane.files),
    ]);
  }, []);

  const onCheckWorktreeRemoval = useCallback(
    async (cwd: string, path: string, force: boolean) => {
      checkOpenWorktreeFiles(path);
      await checkWorktreeRemoval(cwd, path, force);
      // Re-read UI state after the native check, before deleting sessions.
      checkOpenWorktreeFiles(path);
    },
    [checkOpenWorktreeFiles],
  );

  const onRemoveWorktree = useCallback(
    async (cwd: string, path: string, force: boolean, keepSessions = false, keepIgnored = false) => {
      if (removingWorktreePaths.current.has(path)) {
        throw new Error("This worktree is already being deleted.");
      }
      removingWorktreePaths.current.add(path);
      const hold = chatHolds.take("worktree", []);
      const forgottenIds = new Set<string>();
      try {
        if (
          chatHolds.targets().some((target) =>
            isEqualOrInside(target, path),
          )
        ) {
          throw new Error(
            "A session is selecting this worktree. Try deleting it again once selection finishes.",
          );
        }
        await onCheckWorktreeRemoval(cwd, path, force);
        const listed = await listWorktrees(cwd);
        const tree = listed.worktrees.find(
          (entry) => pathKey(entry.path) === pathKey(path),
        );
        if (!tree) throw new Error("This worktree is no longer available.");
        const ids = worktreeSessionIds(tree, sessionsRef.current);
        if (!keepSessions && ids.length) {
          throw new Error(
            "Move or delete the sessions using this worktree first.",
          );
        }
        if (
          ids.some(chatHolds.held.has)
        ) {
          throw new Error(
            "Wait for these sessions to finish changing before deleting the worktree.",
          );
        }
        for (const id of ids) {
          hold.add(id);
          pendingPersist.current.delete(id);
          invalidateLoadedSession(id);
        }
        for (const id of ids) {
          await stopSessionForRemoval(id);
          const session = sessionsRef.current.find((entry) => entry.id === id);
          if (!session) continue;
          await flushSessionCheckpoint(id);
          forgottenIds.add(id);
          for (const harness of sessionChildHarnesses(session)) {
            await forgetHarnessSession(harness, id);
          }
          const latest = sessionsRef.current.find((entry) => entry.id === id);
          if (!latest) continue;
          const stopped = {
            ...stopStreaming(latest.busy ? cutTurnShort(latest) : latest),
            busy: false,
            queueStatus: "paused" as const,
            queuePauseReason: "interrupted" as const,
            pendingQuestion: undefined,
          };
          sessionsRef.current = sessionsRef.current.map((entry) =>
            entry.id === id ? stopped : entry,
          );
          setSessions(sessionsRef.current);
          if (shouldPersistSession(stopped)) await upsertSession(stopped);
        }
        await flushSessionWrites();
        checkOpenWorktreeFiles(path);
        const removed = await removeWorktree(cwd, path, force, keepSessions, keepIgnored);
        const affected = new Set([...ids, ...removed.sessionIds]);
        if (isEqualOrInside(projectCwdRef.current, path)) {
          setProjectCwd(removed.projectCwd);
          setRecents(rememberProject(removed.projectCwd));
        }
        for (const id of affected) {
          invalidateLoadedSession(id);
          pendingPersist.current.delete(id);
          lastPersisted.current.delete(id);
        }
        for (const session of updateUnsaved((session) =>
          affected.has(session.id) ? detachSessionWorktree(session, removed.projectCwd, path) : session,
        ))
          void persistSession(session);
        sessionsRef.current = sessionsRef.current.map((session) =>
          affected.has(session.id)
            ? detachSessionWorktree(session, removed.projectCwd, path)
            : session,
        );
        setSessions(sessionsRef.current);
        const patchSummary = (entry: SessionSummary) =>
          affected.has(entry.id)
            ? detachSessionWorktree(entry, removed.projectCwd, path)
            : entry;
        setHistory((current) => current.map(patchSummary));
        setStoredLinkedSessions((current) => current.map(patchSummary));
        for (const id of affected) notifyReviewChanged(id);
      } catch (error) {
        // Removal may fail after idle agent processes were stopped. Rebind
        // their saved threads so the unchanged working copy can still resume.
        const kept = sessionsRef.current.filter(
          (session) => forgottenIds.has(session.id) && !session.worktreeRemoved,
        );
        bindResumedSessions(kept);
        for (const session of kept) {
          const pending = session.pendingSwitch;
          if (pending?.fromProviderSessionId) {
            bindHarnessSession(
              pending.from,
              session.id,
              pending.fromProviderSessionId,
              sessionWorkCwd(session),
              pending.fromProviderAccountId,
              session.blocks,
            );
          }
        }
        throw error;
      } finally {
        removingWorktreePaths.current.delete(path);
        hold.release();
      }
    },
    [
      checkOpenWorktreeFiles,
      invalidateLoadedSession,
      onCheckWorktreeRemoval,
      stopSessionForRemoval,
    ],
  );

  const onRemoveHistorySession = useCallback(
    async (
      sessionId: string,
      mode: "archive" | "delete",
      skipDeleteConfirm = false,
      origin: "ui" | "cli" = "ui",
    ): Promise<boolean> => {
      if (
        chatHolds.held.has(sessionId) ||
        deleteQuestion.current
      )
        return false;
      const open = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      const summary = history.find((entry) => entry.id === sessionId);
      const seed = open ?? summary;
      const label = seed
        ? sessionDisplayTitle(seed.title, seed.harness)
        : "this session";
      // From here on, so that whatever fails below, the chat does not stay held.
      const hold = chatHolds.take(mode, [sessionId]);
      try {
        // Removing it here would leave the other window's turn running, and that
        // window would save the chat again. It is removed where it is open.
        if (
          !open &&
          (origin === "cli"
            ? await isOpenInAnotherWindow(sessionId)
            : await revealInOtherWindow(sessionId))
        ) {
          return false;
        }
        let deleteWorktreePath: string | undefined;
        let deleteWorktreeShown: Worktree | undefined;
        if (mode === "delete" && !skipDeleteConfirm) {
          // Another one may have asked while this one looked in the other windows.
          if (deleteQuestion.current) return false;
          deleteQuestion.current = hold;
          let unusedWorktree: string | undefined;
          let lost: string[] = [];
          if (seed?.worktreeCwd) {
            try {
              const { worktrees } = await listWorktrees(seed.cwd);
              const tree = worktrees.find(
                (entry) => pathKey(entry.path) === pathKey(seed.worktreeCwd!),
              );
              if (
                tree &&
                !tree.isMain &&
                !tree.locked &&
                tree.branch &&
                worktreeSessionIds(tree, sessionsRef.current).every(
                  (id) => id === sessionId,
                )
              ) {
                unusedWorktree = tree.path;
                deleteWorktreeShown = tree;
                lost = [...(tree.ignored ?? []), ...(tree.submodules ?? []), ...(tree.unseen ?? [])];
              }
            } catch {
              // A failed lookup must never offer filesystem cleanup.
            }
          }
          const also = () => alsoGone([{ id: sessionId, title: label, busy: open?.busy ?? false }]);
          if (!unusedWorktree) {
            const confirmed = await askFirst([`Delete “${label}”?`, also(), "This can’t be undone."].filter(Boolean).join(" "));
            deleteQuestion.current = null;
            if (!confirmed) return false;
          } else {
            const choice = await new Promise<SessionDeleteChoice>((resolve) => {
              setSessionDeleteDialog({ title: label, also: also(), unusedWorktree, lost, resolve });
            });
            deleteQuestion.current = null;
            if (!choice.confirmed) {
              return false;
            }
            if (choice.deleteWorktree) deleteWorktreePath = unusedWorktree;
          }
        }
        invalidateLoadedSession(sessionId);
        pendingPersist.current.delete(sessionId);
        try {
          const remover = createSessionRemover({
            mode,
            preserveOpenFiles: origin === "cli",
            scope: tabCloseScope,
            replacement: {
              harness: seed?.harness ?? "cursor",
              cwd: seed?.cwd ?? sidebarCwd,
              model: seed?.model,
              runtimeMode: seed?.runtimeMode,
              modelSettings: open?.modelSettings,
            },
            workspace: {
              snapshot: () => ({
                tabs: tabsRef.current,
                sessions: sessionsRef.current,
                activeTabId: activeTabIdRef.current,
                dirtyFiles: dirtyFilesRef.current,
              }),
              apply: (change) => {
                if (change.type === "stopped") {
                  const next = sessionsRef.current.map((session) =>
                    session.id === sessionId ? change.session : session,
                  );
                  sessionsRef.current = next;
                  setSessions(next);
                  return;
                }

                if (change.type === "orchestrationReleased") {
                  const released = sessionsRef.current.map((session) =>
                    releaseOrchestrationWorker(session, change.leadId),
                  );
                  sessionsRef.current = released;
                  setSessions(released);
                  for (const [id, cached] of loadedSessionCache.current) {
                    if (
                      releaseOrchestrationWorker(cached, change.leadId) !== cached
                    )
                      invalidateLoadedSession(id);
                  }
                  // Pending reads may still carry the deleted lead's ownership.
                  for (const id of sessionLoads.current.keys()) {
                    invalidateLoadedSession(id);
                  }
                  const releaseSummary = (entry: SessionSummary) =>
                    entry.orchestrationLeadId === change.leadId
                      ? { ...entry, orchestrationLeadId: undefined }
                      : entry;
                  setHistory((current) => current.map(releaseSummary));
                  setStoredLinkedSessions((current) =>
                    current.map(releaseSummary),
                  );
                  return;
                }

                const { removal } = change;
                lastPersisted.current.delete(sessionId);
                pendingPersist.current.delete(sessionId);
                const closingFiles = filesInWorkspaceTabs(removal.closedTabs);
                setDirtyFiles((current) => {
                  const next = new Set(current);
                  for (const file of closingFiles) next.delete(file.id);
                  return next;
                });
                sessionsRef.current = removal.sessions;
                tabsRef.current = removal.tabs;
                setSessions(removal.sessions);
                setTabs(removal.tabs);
                if (removal.activeTabId !== activeTabIdRef.current) {
                  activateTab(removal.activeTabId);
                }
                const activeTab = removal.tabs.find(
                  (tab) => tab.id === removal.activeTabId,
                );
                setComposerFocused(
                  removal.sessions.some(
                    (session) => session.id === activeTab?.focusedId,
                  ),
                );
                if (change.mode === "archive") {
                  if (change.session && shouldPersistSession(change.session)) {
                    rememberLoadedSession(
                      loadedSessionCache.current,
                      change.session,
                    );
                  }
                  const archived =
                    change.savedSummary ??
                    summary ??
                    (change.session && summaryFromSession(change.session));
                  if (archived) {
                    setHistory((current) =>
                      mergeHistorySummary(current, {
                        ...archived,
                        archived: true,
                      }),
                    );
                  }
                } else {
                  setHistory((current) =>
                    current.filter((entry) => entry.id !== sessionId),
                  );
                  void refreshHistory(sidebarCwd);
                }
              },
            },
            confirm: async (closedTabs, removalMode) => {
              if (origin === "cli") return true;
              const unsent = removalMode === "archive" ? unsentChats(sessionsRef.current, [sessionId]) : [];
              if (unsent.length && !(await askFirst(unsentQuestion(unsent), "Close"))) return false;
              const files = filesInWorkspaceTabs(closedTabs);
              const unsaved = files.some(
                (file) =>
                  isFilesystemTab(file) && dirtyFilesRef.current.has(file.id),
              );
              if (
                unsaved &&
                !(await confirmDiscardUnsaved(
                  `${removalMode === "archive" ? "Archive" : "Delete"} this conversation with unsaved files?`,
                ))
              )
                return false;
              const terminals = files.filter((file) => file.terminal);
              return (
                terminals.length === 0 || (await confirmCloseTerminals(terminals))
              );
            },
            stop: stopSessionForRemoval,
            ...changedChatQuestion(origin, label, (text) =>
              ask(text, { title: "Ante Desktop", kind: "warning", okLabel: "Delete" }),
            ),
          });
          const removed = await remover.remove(sessionId);
          if (removed && deleteWorktreePath && seed) {
            try {
              // Its agent may have gone on writing until the chat was gone.
              if (deleteWorktreeShown) await refuseIfItHoldsMore(seed.cwd, deleteWorktreeShown);
              await onRemoveWorktree(seed.cwd, deleteWorktreePath, false);
            } catch (error) {
              void message(
                `The session was deleted. Its worktree was kept.\n\n${String(error)}\n\nYou can manage it in Settings → Worktrees.`,
                { title: "Ante Desktop", kind: "warning" },
              );
            }
          }
          return removed;
        } catch (error) {
          if (origin === "cli") throw error;
          const detail = error instanceof Error ? error.message : String(error);
          void message(`Could not ${mode} this conversation.\n\n${detail}`, {
            title: "Ante Desktop",
            kind: "error",
          });
          return false;
        }
      } finally {
        if (deleteQuestion.current === hold) deleteQuestion.current = null;
        hold.release();
      }
    },
    [
      activateTab,
      history,
      invalidateLoadedSession,
      refreshHistory,
      sidebarCwd,
      stopSessionForRemoval,
      tabCloseScope,
      onRemoveWorktree,
    ],
  );

  const onArchiveHistorySession = useCallback(
    async (sessionId: string, archived: boolean) => {
      if (archived) return onRemoveHistorySession(sessionId, "archive");
      if (chatHolds.removing.has(sessionId)) return false;
      try {
        await setSessionArchived(sessionId, false);
        setHistory((current) =>
          current.map((entry) =>
            entry.id === sessionId ? { ...entry, archived: false } : entry,
          ),
        );
        return true;
      } catch (error) {
        void message(
          `Could not unarchive this conversation.\n\n${String(error)}`,
          {
            title: "Ante Desktop",
            kind: "error",
          },
        );
        return false;
      }
    },
    [onRemoveHistorySession],
  );

  const onArchiveFocusedSession = useCallback(
    (event: KeyboardEvent) => {
      archiveFocusedSession(
        event,
        {
          activeTabId: activeTabIdRef.current,
          tabs: tabsRef.current,
          sessions: sessionsRef.current,
          projectTerminalFocused: projectTerminalFocusedRef.current,
          surfaceOpen: Boolean(
            anteViewIdRef.current ||
            searchViewOpenRef.current ||
            inboxViewOpenRef.current ||
            notesViewOpenRef.current ||
            automationsViewOpenRef.current ||
            marketsViewOpenRef.current ||
            settingsOpenRef.current ||
            filePickerOpenRef.current ||
            whatsNewVersionRef.current,
          ),
        },
        (sessionId) => {
          void onArchiveHistorySession(sessionId, true);
        },
      );
    },
    [onArchiveHistorySession],
  );

  const onPinHistorySession = useCallback(
    async (sessionId: string, pinned: boolean, quiet = false): Promise<string | null> => {
      const open = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      try {
        if (open && shouldPersistSession(open)) await upsertSession(open);
        await setSessionPinned(sessionId, pinned);
      } catch (error) {
        const why = errorText(error);
        if (!quiet) void sayNotPinned(pinned, why);
        return why;
      }
      setHistory((current) => {
        const existing = current.find((entry) => entry.id === sessionId);
        if (existing) {
          return mergeProjectHistorySummary(current, { ...existing, pinned });
        }
        if (!open) return current;
        return mergeProjectHistorySummary(current, {
          ...summaryFromSession(open),
          pinned,
        });
      });
      return null;
    },
    [],
  );

  const onSetHistorySessionLinkedWorkItem = useCallback(
    (sessionId: string, linkedWorkItem: LinkedWorkItem | undefined) => {
      const previousLinkedWorkItem =
        sessionsRef.current.find((session) => session.id === sessionId)
          ?.linkedWorkItem ??
        history.find((session) => session.id === sessionId)?.linkedWorkItem;
      invalidateLoadedSession(sessionId);
      loadedSessionCache.current.delete(sessionId);

      const nextSessions = sessionsRef.current.map((session) =>
        session.id === sessionId ? { ...session, linkedWorkItem } : session,
      );
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      setHistory((current) =>
        current.map((session) =>
          session.id === sessionId ? { ...session, linkedWorkItem } : session,
        ),
      );
      setStoredLinkedSessions((current) =>
        linkedWorkItem
          ? current.map((session) =>
              session.id === sessionId
                ? { ...session, linkedWorkItem }
                : session,
            )
          : current.filter((session) => session.id !== sessionId),
      );
      setLinkedWorkItemPanels((current) => {
        if (!current.has(sessionId)) return current;
        const next = new Map(current);
        next.delete(sessionId);
        return next;
      });

      void setSessionLinkedWorkItem(sessionId, linkedWorkItem).catch(
        (error) => {
          const rolledBackSessions = sessionsRef.current.map((session) =>
            session.id === sessionId &&
            session.linkedWorkItem === linkedWorkItem
              ? { ...session, linkedWorkItem: previousLinkedWorkItem }
              : session,
          );
          sessionsRef.current = rolledBackSessions;
          setSessions(rolledBackSessions);
          setHistory((current) =>
            current.map((session) =>
              session.id === sessionId &&
              session.linkedWorkItem === linkedWorkItem
                ? { ...session, linkedWorkItem: previousLinkedWorkItem }
                : session,
            ),
          );
          setStoredLinkedSessions((current) =>
            previousLinkedWorkItem
              ? current.map((session) =>
                  session.id === sessionId
                    ? {
                        ...session,
                        linkedWorkItem: previousLinkedWorkItem,
                      }
                    : session,
                )
              : current.filter((session) => session.id !== sessionId),
          );
          void refreshHistory(sidebarCwd);
          void message(
            `Could not update this conversation's GitHub link.\n\n${String(error)}`,
            { title: "Ante Desktop", kind: "error" },
          );
        },
      );
    },
    [history, invalidateLoadedSession, refreshHistory, sidebarCwd],
  );

  const onArchiveHistorySessions = useCallback(
    async (sessionIds: readonly string[], archived: boolean) => {
      for (const sessionId of sessionIds) {
        if (!(await onArchiveHistorySession(sessionId, archived))) break;
      }
    },
    [onArchiveHistorySession],
  );

  const onPinHistorySessions = useCallback(
    async (sessionIds: readonly string[], pinned: boolean) => {
      const failed = await Promise.all(
        sessionIds.map((sessionId) => onPinHistorySession(sessionId, pinned, true)),
      );
      const why = failed.find((error) => error !== null);
      if (why) void sayNotPinned(pinned, why);
    },
    [onPinHistorySession],
  );

  const onDeleteWorktreeSessions = useCallback(
    async (sessionIds: readonly string[]): Promise<boolean> => {
      for (const sessionId of sessionIds) {
        if (!(await onRemoveHistorySession(sessionId, "delete", true))) {
          return false;
        }
      }
      return true;
    },
    [onRemoveHistorySession],
  );

  const onDeleteHistorySession = useCallback(
    (sessionId: string) => onRemoveHistorySession(sessionId, "delete"),
    [onRemoveHistorySession],
  );

  /** Deletes the Ante's conversation, then the Ante. Its files stay on disk. */
  const onDeleteAnte = useCallback(
    async (anteId: string) => {
      const ante = findAnte(anteId);
      if (!ante || isWorkspaceAgent(ante)) return;
      const { name } = anteLook(ante);
      const confirmed = await ask(
        `Delete ${name}? Its conversation will be deleted and its habits stop. This can’t be undone.`,
        { title: "Ante Desktop", kind: "warning" },
      );
      if (!confirmed) return;
      if (ante.sessionId) {
        if (anteViewIdRef.current === ante.sessionId) closeAnteView();
        // Also one that was not opened since the start: it is stored all the same.
        if (!(await onRemoveHistorySession(ante.sessionId, "delete", true))) return;
      }
      removeAnte(anteId);
      if (lastAnteIdRef.current === anteId) lastAnteIdRef.current = undefined;
    },
    [closeAnteView, onRemoveHistorySession],
  );

  const onDeleteHistorySessions = useCallback(
    async (sessionIds: readonly string[]) => {
      if (sessionIds.length === 0) return;
      const chats = sessionIds.map((id) => {
        const open = sessionsRef.current.find((session) => session.id === id);
        const seed = open ?? history.find((entry) => entry.id === id);
        return { id, title: seed ? sessionDisplayTitle(seed.title, seed.harness) : "Untitled", busy: open?.busy ?? false };
      });
      if (!(await askFirst([`Delete ${sessionIds.length} selected conversations?`, alsoGone(chats), "This can’t be undone."].filter(Boolean).join(" ")))) return;
      for (const sessionId of sessionIds) {
        if (!(await onRemoveHistorySession(sessionId, "delete", true))) break;
      }
    },
    [history, onRemoveHistorySession],
  );

  const sessionIdsInTitleTab = useCallback((tabId: string): string[] => {
    const tab = tabsRef.current.find((entry) => entry.id === tabId);
    if (!tab) return [];
    const openSessionIds = new Set(
      sessionsRef.current.map((session) => session.id),
    );
    return leafIds(tab.layout).filter((id) => openSessionIds.has(id));
  }, []);

  const onArchiveTitleTab = useCallback(
    (tabId: string) => {
      const sessionIds = sessionIdsInTitleTab(tabId);
      void onArchiveHistorySessions(sessionIds, true);
    },
    [onArchiveHistorySessions, sessionIdsInTitleTab],
  );

  const onDeleteTitleTab = useCallback(
    (tabId: string) => {
      const sessionIds = sessionIdsInTitleTab(tabId);
      if (sessionIds.length === 1) {
        void onDeleteHistorySession(sessionIds[0]);
      } else if (sessionIds.length > 1) {
        void onDeleteHistorySessions(sessionIds);
      }
    },
    [onDeleteHistorySession, onDeleteHistorySessions, sessionIdsInTitleTab],
  );

  const onFocusDir = useCallback(
    (dir: FocusDir) => {
      if (!activeTab) return;
      const next = neighborLeafId(activeTab.layout, activeTab.focusedId, dir);
      if (next) onFocusPane(next);
    },
    [activeTab, onFocusPane],
  );

  const onRatio = useCallback(
    (tabId: string, splitId: string, index: number, ratio: number) => {
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, layout: setSplitRatio(t.layout, splitId, index, ratio) }
            : t,
        ),
      );
    },
    [],
  );

  const onCwdChange = useCallback(
    (sessionId: string, cwd: string, machineFrom?: string) => {
      const normalized = normalizeProjectPath(cwd);
      const current = sessionsRef.current.find((s) => s.id === sessionId);
      const previous = current?.cwd;
      // Only the explicit picker can move an unbound remote draft. A host
      // conversation may have no local blocks while its transcript loads.
      if (machineFrom !== undefined) {
        const source = remoteProjectFor(machineFrom);
        if (
          !current ||
          previous !== machineFrom ||
          current.busy ||
          current.blocks.length ||
          current.providerSessionId ||
          current.worktreeCwd ||
          remoteSessionFor(sessionId) ||
          remotePendingWorktree(sessionId) ||
          (isRemoteProjectPath(machineFrom) && !source) ||
          (source &&
            pendingRemoteCommand(
              source.key,
              source.environmentId,
              null,
              sessionId,
            )) ||
          (isRemoteProjectPath(normalized) && !remoteProjectFor(normalized))
        )
          return false;
      }
      // Threads stay bound to their project. Switching from the composer opens a
      // new tab instead of retargeting the conversation.
      if (
        current &&
        previous &&
        looksLikeProject(previous) &&
        !sameProjectPath(previous, normalized) &&
        machineFrom === undefined &&
        !isBlankSession(current)
      ) {
        setProjectCwd(normalized);
        setRecents(rememberProject(normalized));
        const session = newSession(
          current.harness,
          normalized,
          current.model,
          current.runtimeMode,
          current.modelSettings,
        );
        const tab = newTab(session.id);
        setSessions((prev) => [...prev, session]);
        appendTab(tab, normalized);
        setActiveTabId(tab.id);
        setComposerFocused(true);
        return;
      }
      if (previous && !sameProjectPath(previous, normalized)) {
        // Clear bindings left by older versions before reusing a local shell.
        if (remoteSessionFor(sessionId)) rememberRemoteSession(sessionId);
        if (remotePendingWorktree(sessionId))
          rememberRemotePendingWorktree(sessionId);
      }
      if (
        previous &&
        !sameProjectPath(previous, normalized) &&
        previous !== "~" &&
        !isRemoteProjectPath(previous)
      ) {
        void keepSessionChanges(sessionId, previous).catch(() => undefined);
      }
      setProjectCwd(normalized);
      setRecents(rememberProject(normalized));
      setSessions((prev) =>
        prev.map((s) => {
          if (s.id !== sessionId) return s;
          // A blank session moving into a project adopts its provider defaults;
          // a conversation keeps its own provider.
          const base = machineFrom !== undefined || isBlankSession(s)
            ? retargetSessionToProject(s, normalized)
            : s;
          return {
            ...base,
            cwd: normalized,
            branch: undefined,
            worktreeCwd: undefined,
            worktreeRemoved: undefined,
            workspaceMode: undefined,
            worktreeBase: undefined,
          };
        }),
      );
      // The session's project just moved in place; a group only holds tabs that
      // share one project, so drop this tab out if it no longer matches.
      setTabs((prev) => {
        const tab = prev.find((t) => leafIds(t.layout).includes(sessionId));
        // The tab's visible project follows its focused pane; a background
        // pane changing project doesn't change what the group check should see.
        if (!tab?.groupId || tab.focusedId !== sessionId) return prev;
        const newProject = projectName(normalized);
        const othersProject = tabGroupProject(
          prev.filter((t) => t.id !== tab.id),
          tab.groupId,
          projectOfTab,
        );
        if (othersProject && newProject && othersProject !== newProject) {
          return removeTabFromGroup(prev, tab.id);
        }
        return prev;
      });
      notifyReviewChanged(sessionId);
      return true;
    },
    [appendTab, projectOfTab],
  );

  const onBranchChange = useCallback(
    (sessionId: string) => {
      notifyGitChanged();
      const current = sessionsRef.current.find((s) => s.id === sessionId);
      if (!current) return;
      // By the chat's id, so it would stop the agent that another window runs in it.
      if (refusedReason(sessionId)) return;
      void forgetHarnessSession(current.harness, sessionId);
      const next = {
        ...current,
        branch: undefined,
        providerSessionId: undefined,
        context: undefined,
      };
      sessionsRef.current = sessionsRef.current.map((s) =>
        s.id === sessionId ? next : s,
      );
      setSessions((prev) => prev.map((s) => (s.id === sessionId ? next : s)));
      persistSession(next);
      notifyReviewChanged(sessionId);
    },
    [persistSession],
  );

  const onWorkspaceModeChange = useCallback(
    (sessionId: string, mode: WorkspaceMode, base?: string) => {
      setSessions((prev) =>
        prev.map((session) => {
          if (
            session.id !== sessionId ||
            (!isBlankSession(session) &&
              !(session.workspaceMode && !session.worktreeCwd && !session.busy))
          ) {
            return session;
          }
          return mode === "worktree"
            ? base || session.worktreeBase
              ? {
                  ...session,
                  workspaceMode: "worktree",
                  worktreeBase: base || session.worktreeBase,
                }
              : session
            : {
                ...session,
                workspaceMode: undefined,
                worktreeBase: undefined,
              };
        }),
      );
    },
    [],
  );

  const onWorktreeBaseChange = useCallback(
    (sessionId: string, base: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId &&
          (isBlankSession(session) ||
            (!!session.workspaceMode &&
              !session.worktreeCwd &&
              !session.busy)) &&
          session.workspaceMode === "worktree"
            ? { ...session, worktreeBase: base }
            : session,
        ),
      );
    },
    [],
  );

  const onWorktreeChange = useCallback(
    async (
      sessionId: string,
      tree: Worktree,
      fromComposer = false,
      isCurrent: () => boolean = () => true,
    ) => {
      if (!isCurrent()) return;
      const refused = refusedReason(sessionId);
      if (refused) throw new Error(refused);
      const current = sessionsRef.current.find((s) => s.id === sessionId);
      if (
        !current ||
        current.busy ||
        chatHolds.held.has(sessionId)
      ) {
        throw new Error(
          "Wait for this session to finish before changing working copies.",
        );
      }
      if (
        !current.worktreeRemoved &&
        pathKey(sessionWorkCwd(current)) === pathKey(tree.path)
      )
        return;
      if (
        [...removingWorktreePaths.current].some((path) =>
          isEqualOrInside(tree.path, path),
        )
      ) {
        throw new Error(
          "This worktree is being deleted. Select another working copy.",
        );
      }
      if (!current.worktreeRemoved && current.queuedMessages?.length) {
        throw new Error(
          "Clear queued messages before changing working copies.",
        );
      }
      const run = orchestrator.forSession(sessionId);
      if (run && ["active", "paused"].includes(run.status)) {
        throw new Error(
          "Stop this orchestration run before changing working copies.",
        );
      }
      const hold = chatHolds.take("move", [sessionId], tree.path);
      pendingPersist.current.delete(sessionId);
      try {
        const listed = await listWorktrees(current.cwd);
        if (!isCurrent()) return;
        const target = listed.worktrees.find(
          (entry) =>
            pathKey(entry.path) === pathKey(tree.path) && !entry.missing,
        );
        if (!target) {
          throw new Error(
            "This worktree is no longer available. Refresh the picker.",
          );
        }
        const source = sessionsRef.current.find((s) => s.id === sessionId);
        if (
          !source ||
          source.busy ||
          source.cwd !== current.cwd ||
          sessionWorkCwd(source) !== sessionWorkCwd(current)
        ) {
          throw new Error(
            "The session changed. Try selecting the working copy again.",
          );
        }
        const selected = sessionInWorktree(source, target);
        if (selected.id !== sessionId) {
          // Leave the original conversation, checkpoints, and live provider
          // context attached to the files they describe.
          const tab = newTab(selected.id);
          if (fromComposer)
            workspacePins.current.set(
              selected.id,
              currentWorkspace(source.cwd),
            );
          sessionsRef.current = [...sessionsRef.current, selected];
          setSessions(sessionsRef.current);
          appendTab(tab, selected.cwd);
          setActiveTabId(tab.id);
          setComposerFocused(true);
          return;
        }
        await flushSessionCheckpoint(sessionId);
        if (!isCurrent()) return;
        for (const harness of sessionChildHarnesses(source)) {
          await forgetHarnessSession(harness, sessionId);
          if (!isCurrent()) return;
        }
        const latest = sessionsRef.current.find((s) => s.id === sessionId);
        if (
          !latest ||
          (!latest.worktreeRemoved && !isBlankSession(latest)) ||
          latest.cwd !== current.cwd ||
          sessionWorkCwd(latest) !== sessionWorkCwd(current)
        ) {
          throw new Error(
            "The session changed. Try selecting the working copy again.",
          );
        }
        if (fromComposer)
          workspacePins.current.set(sessionId, currentWorkspace(latest.cwd));
        else workspacePins.current.delete(sessionId);
        if (latest.worktreeRemoved)
          await keepSessionChanges(sessionId, target.path);
        pendingPersist.current.delete(sessionId);
        const next = await moveWithSession(
          () => (isCurrent() ? sessionsRef.current.find((s) => s.id === sessionId) : undefined),
          target,
          async (session) => {
            if (shouldPersistSession(session)) await upsertSession(session);
          },
        );
        if (!next) return;
        invalidateLoadedSession(sessionId);
        sessionsRef.current = sessionsRef.current.map((s) =>
          s.id === sessionId ? next : s,
        );
        setSessions(sessionsRef.current);
        notifyGitChanged();
        notifyReviewChanged(sessionId);
        void refreshHistory(next.cwd);
      } finally {
        hold.release();
      }
    },
    [appendTab, invalidateLoadedSession, refreshHistory],
  );

  const onComposerWorktreeChange = useCallback(
    (sessionId: string, tree: Worktree) =>
      onWorktreeChange(sessionId, tree, true),
    [onWorktreeChange],
  );

  const onSelectWorkspace = useCallback(
    (focus?: WorktreeFocus) => {
      closeAnteView();
      setProjectCwd(sidebarCwdRef.current);
      workspaceNavigation.selectWorkspace(sidebarCwdRef.current, focus);
    },
    [workspaceNavigation.selectWorkspace, closeAnteView],
  );

  /**
   * Open a run of folders from one snapshot, committed in a single transition.
   *
   * Planning per folder from refs would read state React has not rendered yet,
   * so the whole run is planned first and applied here in selection order.
   */
  const openProjects = useCallback(
    (paths: readonly string[]) => {
      const steps = planProjectOpenRun({
        memory: readProjectReturnMemory(),
        tabs: tabsRef.current,
        sessions: sessionsRef.current,
        activeTabId: activeTabIdRef.current,
        paths,
      });
      const last = steps[steps.length - 1];
      if (!last) return;

      // After the early return, not before it. `pickFolders` hands back an
      // empty list when the picker is dismissed, and every path failing
      // `looksLikeProject` comes out the same way — so closing these first
      // meant cancelling a folder picker shut whatever the user had open.
      // Nothing below opens a project without also leaving one of these views.
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);

      // At most one folder can take the blank session, and it keeps the
      // retargeting rules `onCwdChange` already owns.
      const blank = steps.find(
        (step): step is Extract<ProjectOpenStep, { action: "reuse-blank" }> =>
          step.action === "reuse-blank",
      );
      if (blank) onCwdChange(blank.sessionId, blank.path);

      const created = steps.filter(
        (step): step is Extract<ProjectOpenStep, { action: "create" }> =>
          step.action === "create",
      );
      if (created.length > 0) {
        setSessions((prev) => [
          ...prev,
          ...created.map((step) => step.session),
        ]);
        // Each tab sits beside the one before it in the run, so the folders keep
        // their selection order.
        setTabs((prev) =>
          created.reduce(
            (tabs, step) =>
              insertBeside(tabs, step.tab, step.besideTabId, step.path),
            prev,
          ),
        );
      }

      // The folder chosen last ends up focused.
      switch (last.action) {
        case "create":
          setProjectCwd(last.path);
          setActiveTabId(last.tab.id);
          setComposerFocused(true);
          break;
        case "activate":
          setProjectCwd(last.path);
          activateTab(last.tabId, last.paneId);
          break;
        case "keep":
          setProjectCwd(last.path);
          break;
        case "reuse-blank":
          // `onCwdChange` already moved to it.
          break;
      }
      // Every project opened is remembered, the one chosen last most recently.
      for (const step of steps) setRecents(rememberProject(step.path));
    },
    [activateTab, insertBeside, onCwdChange, readProjectReturnMemory],
  );

  const onSelectProject = useCallback(
    (path: string) => {
      closeAnteView();
      workspaceNavigation.cancel();
      openProjects([path]);
      workspaceNavigation.selectProject(path);
    },
    [
      openProjects,
      closeAnteView,
      workspaceNavigation.cancel,
      workspaceNavigation.selectProject,
    ],
  );

  const pickProject = useCallback(async () => {
    // Several folders can be taken at once; each opens as its own project, and
    // the last one selected ends up focused.
    openProjects(await pickFolders());
  }, [openProjects]);

  const onPlaceSessionInFolder = useCallback(
    (sessionId: string, target: SessionFolderTarget) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (!source || !looksLikeProject(source.cwd)) return;
      const folders = loadSessionFolders(source.cwd);
      if (
        target.kind === "existing" &&
        !folders.some((folder) => folder.id === target.folderId)
      ) {
        return;
      }
      saveSessionFolders(
        source.cwd,
        placeSessionInFolder(
          folders,
          isRemoteProjectPath(source.cwd)
            ? (remoteSessionFor(sessionId) ?? sessionId)
            : sessionId,
          target,
        ),
      );
    },
    [],
  );

  const removeProject = useCallback(
    (path: string, options: RemoveProjectOptions) => {
      const normalized = normalizeProjectPath(path);
      const wasCurrent = sameProjectPath(projectCwdRef.current, normalized);
      // The cleanup dialog archives or keeps conversations; only the plain
      // delete paths (Settings › Archive) remove them.
      const sessionsChoice: ProjectSessionsChoice = options.purgeData
        ? (options.sessions ?? "delete")
        : "keep";
      const deleteSessions = options.purgeData && sessionsChoice === "delete";
      const remaining = options.purgeData
        ? forgetProject(normalized)
        : archiveProject(normalized);
      if (options.purgeData) {
        forgetProjectLocation(normalized);
        setSidebarTabSelection((current) =>
          sameProjectPath(current.project, normalized)
            ? { project: "~", tab: loadProjectSidebarTab("~") }
            : current,
        );
      }
      setRecents(remaining);

      const tabs = tabsRef.current;
      const sessions = sessionsRef.current;
      const projectTabs = filterTabsForProject(tabs, sessions, normalized);
      const projectTabIds = new Set(projectTabs.map((tab) => tab.id));
      const projectSessions = sessions.filter((session) =>
        sameProjectPath(session.cwd, normalized),
      );
      const projectSessionIds = new Set(
        projectSessions.map((session) => session.id),
      );
      // They leave when what is under way with them is done.
      const kept = new Set(chatHolds.kept(projectSessions));

      if (deleteSessions) {
        const cachedOrLoading = new Set([
          ...loadedSessionCache.current.keys(),
          ...sessionLoads.current.keys(),
        ]);
        for (const sessionId of cachedOrLoading) {
          invalidateLoadedSession(sessionId);
        }
        for (const session of projectSessions) {
          pendingPersist.current.delete(session.id);
          if (session.busy) {
            turnGen.current.set(
              session.id,
              (turnGen.current.get(session.id) ?? 0) + 1,
            );
            for (const id of sessionChildHarnesses(session)) {
              void cancelHarnessTurn(id, session.id);
            }
          }
          for (const id of sessionChildHarnesses(session)) {
            void forgetHarnessSession(id, session.id);
          }
          lastPersisted.current.delete(session.id);
        }
      } else {
        for (const session of projectSessions) {
          if (session.busy || kept.has(session.id)) continue;
          if (shouldPersistSession(session)) {
            rememberLoadedSession(loadedSessionCache.current, session);
          }
          persistSession(session);
          pendingPersist.current.delete(session.id);
          for (const id of sessionChildHarnesses(session)) {
            void forgetHarnessSession(id, session.id);
          }
        }
      }
      if (options.purgeData) {
        void removeProjectData(normalized, {
          sessions: sessionsChoice,
          sessionIds: projectSessions.map((session) => session.id),
        }).catch((error: unknown) => {
          // Kept where it can be deleted again, with whatever is left of it.
          setRecents(archiveProject(normalized));
          void message(
            `This project was not removed completely. It is under Settings › Archive, where you can delete it again.\n\n${errorText(error)}`,
            { title: "Ante Desktop", kind: "error" },
          );
        });
      }

      let nextTabs = tabs.filter((tab) => !projectTabIds.has(tab.id));
      let nextSessions = sessions.filter((session) => {
        if (!projectSessionIds.has(session.id)) return true;
        return !deleteSessions && (session.busy || kept.has(session.id));
      });
      let nextActiveTabId = activeTabIdRef.current;

      if (nextTabs.length === 0) {
        const fallback = nextSessions[0];
        const session = newDefaultSession("~", fallback?.runtimeMode);
        const tab = newTab(session.id);
        nextSessions = [...nextSessions, session];
        nextTabs = [tab];
        nextActiveTabId = tab.id;
      } else if (projectTabIds.has(nextActiveTabId)) {
        nextActiveTabId = nextTabs[0]?.id ?? nextActiveTabId;
      }

      sessionsRef.current = nextSessions;
      tabsRef.current = nextTabs;
      activeTabIdRef.current = nextActiveTabId;
      setSessions(nextSessions);
      setTabs(nextTabs);
      if (nextActiveTabId !== activeTabId) {
        setActiveTabId(nextActiveTabId);
      }
      setDirtyFiles((prev) => {
        const updated = new Set(prev);
        for (const tab of projectTabs) {
          for (const file of [
            ...tab.editorPanes.flatMap((pane) => pane.files),
            ...(tab.terminalPanes ?? []).flatMap((pane) => pane.files),
          ]) {
            updated.delete(file.id);
          }
        }
        return updated;
      });
      setProjectTerminals((prev) =>
        prev.filter((dock) => !sameProjectPath(dock.projectPath, normalized)),
      );

      if (wasCurrent) {
        const next = remaining.find((item) => looksLikeProject(item.path));
        if (next) {
          onSelectProject(next.path);
          setProjectCwd(next.path);
        } else {
          setProjectCwd("~");
          setComposerFocused(true);
        }
      }
    },
    [activeTabId, invalidateLoadedSession, onSelectProject, persistSession],
  );
  const onRemoveProject = useCallback(
    async (path: string, options: RemoveProjectOptions): Promise<boolean> => {
      const filesNotSaved = () =>
        unsavedFiles(
          filterTabsForProject(tabsRef.current, sessionsRef.current, normalizeProjectPath(path)),
          dirtyFilesRef.current,
        );
      let asked = editCount();
      const unsaved = filesNotSaved();
      // Its editors close with it, and what was typed there goes with them.
      if (
        unsaved.length > 0 &&
        !(await confirmDiscardUnsaved(
          options.purgeData
            ? "Remove this project with unsaved files? The unsaved changes will be lost."
            : "Archive this project with unsaved files? The unsaved changes will be lost.",
        ))
      )
        return false;
      const tabsNow = () =>
        filterTabsForProject(tabsRef.current, sessionsRef.current, normalizeProjectPath(path));
      const chats = () => [
        ...chatsInTabs(tabsNow()),
        ...sessionsRef.current.filter((session) => sameProjectPath(session.cwd, normalizeProjectPath(path))).map((session) => session.id),
      ];
      const terminals = () => [
        ...filesInWorkspaceTabs(tabsNow()),
        ...projectTerminalsRef.current
          .filter((dock) => sameProjectPath(dock.projectPath, normalizeProjectPath(path)))
          .flatMap((dock) => dock.pane.files),
      ].filter((file) => file.terminal);
      if (!(await confirmClosing("", terminals, undefined, chats))) return false;
      if (options.cleanUp && !(await options.cleanUp())) return false;
      // Typed while the question or the cleanup was going on.
      while (editCount() !== asked && filesNotSaved().length > 0) {
        asked = editCount();
        if (!(await confirmDiscardUnsaved("Files in this project were edited meanwhile. Remove it and lose the unsaved changes?")))
          return false;
      }
      removeProject(path, options);
      return true;
    },
    [confirmClosing, removeProject],
  );

  const onRestoreProject = useCallback(
    (path: string) => {
      setRecents(rememberProject(path));
      onSelectProject(path);
    },
    [onSelectProject],
  );

  const onFileMoved = useCallback((from: string, to: string) => {
    invalidateProjectFiles();
    // Before the tabs change, so that an open editor knows its file by the new name.
    noteFileMoved(from, to);
    setTabs((prev) =>
      prev.map((tab) => {
        return {
          ...tab,
          editorPanes: tab.editorPanes.map((pane) => rebasePane(pane, from, to)),
          terminalPanes: tab.terminalPanes?.map((pane) => rebasePane(pane, from, to)),
        };
      }),
    );
  }, []);

  const applyProjectLocationChange = useCallback(
    async (from: string, to: string) => {
      await rebaseProjectSessions(from, to);
      rebaseCiRepairs(from, to);

      const nextSessions = sessionsRef.current.map((session) =>
        sameProjectPath(session.cwd, from) ? { ...session, cwd: to } : session,
      );
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      for (const [id, session] of loadedSessionCache.current) {
        if (sameProjectPath(session.cwd, from)) {
          loadedSessionCache.current.set(id, { ...session, cwd: to });
        }
      }
      for (const session of updateUnsaved((session) =>
        sameProjectPath(session.cwd, from) ? { ...session, cwd: to } : session,
      ))
        void persistSession(session);
      setHistory((current) =>
        current.map((session) =>
          sameProjectPath(session.cwd, from)
            ? { ...session, cwd: to }
            : session,
        ),
      );
      setStoredLinkedSessions((current) =>
        current.map((session) =>
          sameProjectPath(session.cwd, from)
            ? { ...session, cwd: to }
            : session,
        ),
      );
      setLoadedProjects((current) => {
        const next = new Set(current);
        next.delete(normalizeProjectPath(from));
        next.add(normalizeProjectPath(to));
        return next;
      });

      if (sameProjectPath(projectCwdRef.current, from)) {
        projectCwdRef.current = to;
        setProjectCwd(to);
      }
      const nextDocks = projectTerminalsRef.current.map((dock) =>
        sameProjectPath(dock.projectPath, from)
          ? { ...dock, projectPath: to, pane: rebasePane(dock.pane, from, to) }
          : dock,
      );
      projectTerminalsRef.current = nextDocks;
      setProjectTerminals(nextDocks);
      rebaseProjectData(from, to);
      setSidebarTabSelection((current) =>
        sameProjectPath(current.project, from)
          ? { ...current, project: pathKey(to) }
          : current,
      );
      setRecents(replaceProjectPath(from, to));
      onFileMoved(from, to);
      notifyDirsChanged();
    },
    [onFileMoved],
  );

  const unsavedFilesIn = useCallback(
    (path: string) =>
      filesInWorkspaceTabs(tabsRef.current)
        .filter((file) => isFilesystemTab(file) && dirtyFilesRef.current.has(file.id) && isEqualOrInside(file.path, path))
        .map((file) => file.path),
    [],
  );

  const onFileDeleted = useCallback((path: string) => {
    invalidateProjectFiles();
    const dropped = new Set<string>();
    for (const tab of tabsRef.current) {
      for (const pane of tab.editorPanes) {
        for (const file of pane.files) {
          if (isFilesystemTab(file) && isEqualOrInside(file.path, path)) {
            dropped.add(file.id);
          }
        }
      }
    }
    setTabs((prev) =>
      prev.map((tab) =>
        dropOpenFiles(tab, (filePath) => isEqualOrInside(filePath, path)),
      ),
    );
    if (dropped.size === 0) return;
    setDirtyFiles((prev) => {
      const next = new Set(prev);
      for (const id of dropped) next.delete(id);
      return next;
    });
  }, []);

  const onOpenFile = useCallback<OpenFileFn>(
    (path, navigation, options) => {
      closeAnteView();
      void (async () => {
        const fileCwd = gitCwdRef.current;
        const fileProjectCwd = sidebarCwdRef.current;
        const resolved = await resolveFileOpenRequest(fileCwd, path, options);
        rememberOpenedFile(fileCwd, resolved);
        const tab = tabsRef.current.find(
          (entry) => entry.id === activeTabIdRef.current,
        );
        if (!tab) return;
        const file = newFileTab(
          resolved,
          fileCwd,
          false,
          undefined,
          fileProjectCwd,
        );
        const pin = !!options?.pin;
        if (loadFileTabMode() === "workspace") {
          // Built once: the updater may run twice in StrictMode.
          const created = newEditorWorkspaceTab(
            pin ? file : { ...file, preview: true },
          );
          let target: { tabId: string; paneId?: string } | undefined;
          // Select inside the updater, not from `tabsRef`: two opens resuming
          // before a render would otherwise both miss the preview and append
          // twice. flushSync runs the updater now so `target` is set below.
          flushSync(() => {
            setTabs((prev) => {
              const result = openWorkspaceFile(
                prev,
                file,
                created,
                (tabs, tab) => insertBesideActive(tabs, tab, fileProjectCwd),
                pin,
              );
              target = result;
              return result.tabs;
            });
          });
          if (target?.paneId) activateTab(target.tabId, target.paneId);
          else if (target) setActiveTabId(target.tabId);
          setProjectTerminalFocused(false);
          setComposerFocused(false);
          if (navigation) {
            editorNavigationToken.current += 1;
            setEditorNavigation({
              path: resolved,
              ...navigation,
              token: editorNavigationToken.current,
            });
          }
          return;
        }
        setTabs((prev) =>
          prev.map((entry) => {
            if (entry.id !== tab.id) return entry;
            const focusedSession = sessionsRef.current.find(
              (session) => session.id === entry.focusedId,
            );
            return openEditorTab(entry, file, {
              split: focusedSession?.blocks.length === 0 ? "left" : "right",
              pin,
            });
          }),
        );
        if (navigation) {
          editorNavigationToken.current += 1;
          setEditorNavigation({
            path: resolved,
            ...navigation,
            token: editorNavigationToken.current,
          });
        }
        setComposerFocused(false);
      })();
    },
    [activateTab, insertBesideActive, closeAnteView],
  );

  const onOpenPlan = useCallback(
    (sessionId: string, blockId: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === activeTabId);
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      const block = session?.blocks.find((entry) => entry.id === blockId);
      if (!tab || !session || !block) return;
      const file = {
        ...newPlanTab(
          session.id,
          block.id,
          planTitle(block.text),
          sessionWorkCwd(session),
        ),
        ...(session.worktreeCwd ? { projectCwd: session.cwd } : {}),
      };
      setTabs((prev) =>
        prev.map((entry) =>
          entry.id === tab.id ? openEditorTab(entry, file) : entry,
        ),
      );
      setComposerFocused(false);
    },
    [activeTabId],
  );

  const onPinFile = useCallback((fileId: string) => {
    setTabs((prev) => {
      const next = prev.map((tab) => pinEditorFile(tab, fileId));
      return next.some((tab, index) => tab !== prev[index]) ? next : prev;
    });
  }, []);

  const onFileDirtyChange = useCallback(
    (fileId: string, dirty: boolean) => {
      // An edited preview must not be replaced by the next click.
      if (dirty) onPinFile(fileId);
      // At once, not with the next render: something may be about to close it.
      if (dirtyFilesRef.current.has(fileId) !== dirty) {
        const now = new Set(dirtyFilesRef.current);
        if (dirty) now.add(fileId);
        else now.delete(fileId);
        dirtyFilesRef.current = now;
      }
      setDirtyFiles((prev) => {
        if (prev.has(fileId) === dirty) return prev;
        const next = new Set(prev);
        if (dirty) next.add(fileId);
        else next.delete(fileId);
        return next;
      });
    },
    [onPinFile],
  );

  /** The editor reports 0 as it unmounts, so closed tabs drop out on their own. */
  const onFileErrorCountChange = useCallback(
    (fileId: string, count: number) => {
      setFileErrorCounts((prev) => {
        if ((prev.get(fileId) ?? 0) === count) return prev;
        const next = new Map(prev);
        if (count > 0) next.set(fileId, count);
        else next.delete(fileId);
        return next;
      });
    },
    [],
  );

  const onSelectFileSurface = useCallback((paneId: string, fileId: string) => {
    closeAnteView();
    setTabs((prev) =>
      prev.map((tab) => {
        const found = findSurfacePane(tab, paneId);
        if (!found) return tab;
        return withSurfacePanes(
          { ...tab, focusedId: paneId },
          found.kind,
          surfacePanes(tab, found.kind).map((pane) =>
            pane.id === paneId ? { ...pane, activeFileId: fileId } : pane,
          ),
        );
      }),
    );
    setComposerFocused(false);
  }, []);

  const onModelChange = useCallback(
    (sessionId: string, harness: HarnessId, model: string, phoneAsked = false) => {
      const current = sessionsRef.current.find((s) => s.id === sessionId);
      if (!current || isRetiredHarness(harness)) return;
      if (isPreparingHandoff(current)) return;
      const resolved = resolveModel(harness, model);
      saveRecentModelChoice(resolved.harness, resolved.id);
      if (current.modelSettings) {
        saveLastModelSettings(current.modelSettings, "fill");
      }
      const modelSettings = preferredModelSettings(
        resolved,
        current.modelSettings,
      );
      const plan = planComposerSwitch(current, harness);
      const recoverLimit =
        !current.busy &&
        !!current.usageLimit &&
        (current.harness !== harness || current.model !== resolved.id);
      if (plan.kind === "empty" && !refusedReason(sessionId)) {
        void forgetHarnessSession(plan.forget, sessionId);
      }
      setSessions((prev) =>
        prev.map((s) => {
          if (s.id !== sessionId) return s;
          let next = withHarnessChoice(s, harness, resolved.id, modelSettings);
          if (plan.kind === "arm") {
            next = { ...next, pendingSwitch: plan.pending };
          } else if (plan.kind === "revert") {
            next = {
              ...next,
              pendingSwitch: undefined,
              ...(plan.restoreProviderSessionId
                ? { providerSessionId: plan.restoreProviderSessionId }
                : { providerSessionId: undefined }),
              ...(plan.restoreProviderAccountId
                ? { providerAccountId: plan.restoreProviderAccountId }
                : { providerAccountId: undefined }),
            };
          } else if (plan.kind === "empty") {
            next = { ...next, pendingSwitch: undefined };
          }
          return recoverLimit
            ? isAnteSession(sessionId)
              // The phone asked, so any continuation is the phone's, whoever started the stopped turn.
              ? resumeAnteUsageLimit(next, phoneAsked || resumeOrigin(next, false, turnGrants.current) === "phone", undefined, !phoneAsked)
              // A phone's model change never releases a stopped outbox.
              : phoneAsked && next.queuedMessages?.length ? next : resumeUsageLimitedSession(next)
            : next;
        }),
      );
    },
    [],
  );

  const onModelSettingsChange = useCallback(
    (sessionId: string, modelSettings: Record<string, string>) => {
      saveLastModelSettings(modelSettings);
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, modelSettings } : s)),
      );
    },
    [],
  );

  const onRuntimeModeChange = useCallback(
    (sessionId: string, runtimeMode: RuntimeMode) => {
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, runtimeMode } : s)),
      );
    },
    [],
  );

  const onSaveDraft = useCallback(
    (
      sessionId: string,
      text: string,
      attachments: Attachment[] = [],
      /** How it is to be sent: as a plan or to delegate. */
      mode?: ComposerTurnOptions,
      appRequestId?: string,
      /** An agent wrote it: it is sent as it is, also when the owner presses Send. */
      verbatim = false,
    ) => {
      if (!groupRunsEnabled() && mode?.intent === "orchestrate") return false;
      const current = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (current && remoteProjectFor(current.cwd))
        return !!remoteSessionActions(sessionId)?.saveDraft(text, attachments);
      if (current?.cwd === "~") {
        // Nothing of a chat without a project is saved, and this would say it is.
        void message("Choose a project first. A draft is saved with its project.", { title: "Ante Desktop", kind: "info" });
        return false;
      }
      if (
        !current ||
        current.busy ||
        sessionDraftBlock(current) ||
        resendUnderWay(current) ||
        current.inboxAsk ||
        current.worktreeRemoved ||
        (!text.trim() && attachments.length === 0)
      ) {
        return false;
      }
      const ending = chatHolds.refusal(sessionId);
      if (ending) {
        if (!appRequestId) void message(ending, { title: "Ante Desktop", kind: "info" });
        return false;
      }
      const placeholderTitle = canReplaceSessionTitle(
        current.title,
        current.harness,
        HARNESS_LABEL[current.harness],
      );
      const title = placeholderTitle
        ? titleFromPrompt(text, current.harness, attachments)
        : current.title;
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId && !sessionDraftBlock(session)
            ? {
                ...session,
                title,
                blocks: [
                  ...session.blocks,
                  {
                    id: crypto.randomUUID(),
                    role: "user",
                    text,
                    ...(attachments.length > 0 ? { attachments } : {}),
                    draft: true,
                    ...(appRequestId ? { appRequestId } : {}),
                    ...(verbatim ? { verbatim: true } : {}),
                    intent: mode?.intent ?? "default",
                    ...(mode?.intent === "orchestrate" ? { delegate: submissionDelegate(session, mode) } : {}),
                  },
                ],
              }
            : session,
        ),
      );
      return true;
    },
    [],
  );

  /** An open chat has nothing left to save: its record goes, and the chat stays, empty. */
  const dropRecord = useRef((_sessionId: string): void => undefined);
  dropRecord.current = (sessionId) => {
    pendingPersist.current.delete(sessionId);
    lastPersisted.current.delete(sessionId);
    lastPersistedUserBlock.current.delete(sessionId);
    invalidateLoadedSession(sessionId);
    // The record may be that of its copy, or stay because another window has the chat.
    void discardRecord(sessionId, (gone) => {
      setHistory((history) => history.filter((session) => session.id !== gone));
      setStoredLinkedSessions((history) => history.filter((session) => session.id !== gone));
    });
  };

  const onRemoveDraft = useCallback(
    (sessionId: string, draftBlockId: string) => {
      const current = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (!current) return false;
      const withoutDraft = removeSessionDraft(current, draftBlockId);
      if (!withoutDraft) return false;

      if (!shouldPersistSession(withoutDraft)) {
        dropRecord.current(sessionId);
      }

      setSessions((sessions) =>
        sessions.map((session) =>
          session.id === sessionId
            ? (removeSessionDraft(session, draftBlockId) ?? session)
            : session,
        ),
      );
      return true;
    },
    [invalidateLoadedSession],
  );

  const submitSession = useCallback(
    (
      sessionId: string,
      text: string,
      attachments: Attachment[] = [],
      options?: SubmitOptions,
    ): SubmissionAcceptance => {
      // Every rejection says why (Milestone I-1b); Parallel/Council rows show it.
      const reject = (reason: string, code?: "missing"): false => {
        options?.onRejected?.(reason, code);
        return false;
      };
      if (!groupRunsEnabled() && options?.parallel) return reject(groupRunsUnavailable);
      const remote = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      // Remote (SSH) sessions carry no origin and no mode clamp: only the owner's
      // own desktop action may reach them; phone and untagged input is refused (G2).
      if (
        remote &&
        remoteProjectFor(remote.cwd) &&
        !isHabitRun(sessionId) &&
        effectiveTurnOrigin(submitOrigin(remote, options)) !== "desktop"
      )
        return reject("Remote project sessions cannot take phone input; use the desktop.");
      if (remote && remoteProjectFor(remote.cwd))
        return (
          !!remoteSessionActions(sessionId)?.submit(
            text,
            attachments,
            options,
          ) || reject("The remote project did not accept the message.")
        );
      if (options?.parallel && !options.managed) {
        // Parallel (C-7): N worktree sessions instead of a turn in this one.
        if (!remote)
          return reject("The chat's session is no longer loaded.", "missing");
        if (options.parallel.placement && effectiveTurnOrigin(submitOrigin(remote, options)) !== "desktop")
          return reject("Remote swarms can only be started from the desktop.");
        if (attachments.length)
          return reject("Use Single to send attachments.");
        return startParallelRef.current(remote, text, options.parallel, reject);
      }
      if (editedResends.isActive(sessionId))
        return reject("An edited message is still being resent in this chat.");
      // Output already received belongs before the submitted user message.
      // Flush before reading the session too, since pending errors can settle it.
      flushHarnessEvents();
      const controlError = orchestrator.submissionError(
        sessionId,
        options?.managed,
      );
      if (controlError) {
        enqueueHarnessEvent(sessionId, { type: "status", text: controlError });
        flushHarnessEvents();
        return reject(controlError);
      }
      if (options?.managed) {
        const target = sessionsRef.current.find((s) => s.id === sessionId);
        if (
          !target ||
          target.busy ||
          target.pendingSwitch ||
          isPreparingHandoff(target) ||
          chatHolds.removing.has(sessionId)
        ) {
          options.onSettled?.({
            status: "failed",
            text: "",
            error: "Session is unavailable or already running",
          });
          return reject("Session is unavailable or already running");
        }
      }
      if (chatHolds.removing.has(sessionId))
        return reject(chatHolds.refusal(sessionId) ?? "This chat is being removed.");
      if (chatHolds.moving.has(sessionId))
        return reject(
          "This chat is switching worktrees. Try again when it has finished.",
        );
      if (workspaceNavigation.isSwitching(sessionId))
        return reject(
          "This chat is switching workspace. Try again when it has opened.",
        );
      const found = sessionsRef.current.find((s) => s.id === sessionId);
      if (found && resendUnderWay(found, options?.waitingId))
        return reject("An edited message is still being resent in this chat.");
      const storedCurrent = found && withoutWaiting(found, options?.waitingId);
      if (options?.appRequestId && !options.followsUp && storedCurrent?.busy)
        return reject("This chat is already running a turn.");
      if (
        options?.ciRepair &&
        storedCurrent &&
        (storedCurrent.busy ||
          storedCurrent.pendingSwitch ||
          isPreparingHandoff(storedCurrent))
      )
        return reject(
          "This chat is busy, switching models or preparing a handoff.",
        );
      if (!storedCurrent)
        return reject(
          "The chat's session is no longer loaded (it was closed before its first turn).",
          "missing",
        );
      if (storedCurrent.worktreeRemoved)
        return reject("This chat's worktree was removed.");
      if (isRetiredHarness(storedCurrent.harness)) return reject(chooseAnother(storedCurrent.harness));
      // Another window may drive its provider session by now. A turn that runs here may still be answered.
      const refused = refusedReason(sessionId, storedCurrent.busy);
      if (refused) return reject(refused);
      if (options?.recovery && (storedCurrent.busy || !isLiveHarness(storedCurrent.harness)))
        return reject("The provider is not ready to retry this turn.");
      if (
        [...removingWorktreePaths.current].some((path) =>
          isEqualOrInside(sessionWorkCwd(storedCurrent), path),
        )
      )
        return reject("This chat's worktree is being removed.");
      const draftBlock = options?.draftBlockId
        ? storedCurrent.blocks.find(
            (block) =>
              block.id === options.draftBlockId &&
              block.role === "user" &&
              block.draft,
          )
        : undefined;
      if (options?.draftBlockId && !draftBlock)
        return reject("The draft to send is no longer in this chat.");
      // Written by an agent, whoever sends it now: a saved draft, a lead's task for its worker, a report.
      const verbatim =
        !!options?.verbatim || !!options?.managed || !!options?.anteSessionCompletion || !!draftBlock?.verbatim ||
        // Sent again from Edit without a change. Changed, it is the person's own.
        (!!options?.resendEdited && resendsAgentPrompt(storedCurrent.blocks, text));
      const continues =
        options?.continues ??
        (options?.queuedMessageId
          ? storedCurrent.queuedMessages?.find((message) => message.id === options.queuedMessageId)?.continues
          : undefined);
      const draftCleared = draftBlock
        ? {
            ...storedCurrent,
            blocks: storedCurrent.blocks.filter(
              (block) => block.id !== draftBlock.id,
            ),
          }
        : storedCurrent;
      let current = options?.buildTarget
        ? withPlanBuildTarget(draftCleared, options.buildTarget)
        : draftCleared;
      const editedResend = options?.resendEdited
        ? createEditedResendAttempt(current, options.onResendRejected)
        : undefined;
      if (options?.resendEdited && !editedResend)
        return reject("The edited message can no longer be resent.");
      const editedProviderTurnId = editedResend?.providerTurnId;
      if (editedResend) {
        current = { ...current, blocks: editedResend.blocks };
      }
      // As stored: a draft is already taken out of `current`.
      const intent = submissionIntent(storedCurrent, options);
      const delegate = submissionDelegate(storedCurrent, options);
      if (intent === "orchestrate") {
        if (!groupRunsEnabled()) return reject(groupRunsUnavailable);
        try {
          const run = orchestrator.forSession(sessionId);
          if (run && ["active", "paused"].includes(run.status))
            throw new Error(
              "Stop the current orchestration run before preparing another proposal.",
            );
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          enqueueHarnessEvent(sessionId, {
            type: "status",
            text: reason,
          });
          flushHarnessEvents();
          return reject(reason);
        }
      }
      const approvedPlan = options?.planBlockId
        ? current.blocks.find(
            (block) =>
              block.id === options.planBlockId && block.role === "plan",
          )
        : undefined;
      if (intent === "build" && !approvedPlan?.text.trim())
        return reject("There is no approved plan to build.");
      if (options?.queuedMessageId) {
        const mode =
          options.followUpBehavior === "steer" ? "steer" : "dispatch";
        if (!queuedMessageForSubmit(current, options.queuedMessageId, mode, text)) {
          return reject("The queued message was changed or is no longer in this chat.");
        }
      }
      // Where this turn came from, failing closed: "desktop" only when a desktop
      // UI action (or the owner's own habit or automation) tagged it so, or the
      // queued message it drains was; anything untagged, internal or unknown is
      // phone. The mode clamp and the action clamp share this one rule.
      // A habit run's session is no exception: its own launcher tags its prompt desktop
      // (useAnteHabits `run`); anything else entering it is phone.
      const authority = submissionAuthority(current, options);
      const { origin: turnOrigin, shownMode } = authority;
      const worktreeAction = draftWorktreeAction(current, turnOrigin);
      if (worktreeAction === "refuse")
        return reject("Create this worktree on the desktop before sending from the phone.");
      const createDraftWorktree = worktreeAction === "create";
      const requestCards = submissionRequestCards(turnOrigin, { ...options, verbatim, continues });
      // A phone turn may only run on a harness whose permission contract is verified (G0).
      if (turnOrigin === "phone" && !phoneSafeHarness(current.harness))
        return reject(
          `${HARNESS_LABEL[current.harness]} cannot take phone input; use the desktop.`,
        );
      // A phone turn's cap: supervised unless the cwd is inside a listed project.
      const phoneCtx: PhoneTurnContext = {
        ...phoneBaseContext(),
        projectPaths: mobileProjectPaths(),
        isAnte: isAnteSession(sessionId) || isAnteCopy(sessionId),
        shownMode,
      };
      // A phone message must not ride a turn running above what a turn of its
      // own would run in here (`phoneCap`: auto in a listed project, supervised
      // for an Ante or chief chat and outside the projects): it waits for its
      // own, clamped turn. Judged by the running turn's grant (origin, the mode
      // it actually runs in, busy), never by the session's current mode, which
      // a configure may have changed since.
      // "Sandbox phone turns": a phone-origin turn runs its harness in the sandbox, and (the
      // setting on) a phone message may only ride a turn whose process is itself sandboxed.
      // Round 10 (R8-F1): not the window's cached setting. A phone origin is sandbox-required here and
      // Rust decides (it reads the stored setting at spawn and at every write).
      const sandboxThisTurn = sandboxClaim(turnOrigin);
      if (turnOrigin === "phone") void refreshPhoneSandbox();
      // A desktop UI turn on this session is the owner's: Rust must not sandbox it (or refuse its
      // approval answers) because a phone is looking at the session. Not before it is sure to be sent:
      // nothing would end one that was refused or only queued.
      const beginsHere = () => {
        if (turnOrigin !== "phone") reportTurnBoundary(sessionId, "desktop-begin");
      };
      const phoneMaySteerIntoTurn =
        turnOrigin !== "phone" ||
        phoneMaySteerInto(
          turnGrants.current.turnOf(current, isHabitRun(sessionId)),
          phoneCap(current, phoneCtx),
          true,
        );
      // What goes on with the turn before, or sends it again, leaves the cards for the person's next message.
      const resends = !!options?.recovery || !!options?.continues || !!options?.orchestrationRetry;
      const noteCard =
        resends || (options && "noteCard" in options) ? options?.noteCard : current.noteCard;
      const handoffCard =
        resends || (options && "handoffCard" in options)
          ? options?.handoffCard
          : current.handoffCard;
      if (
        !text.trim() &&
        attachments.length === 0 &&
        !noteCard &&
        !handoffCard
      ) {
        return reject("The prompt is empty.");
      }
      if (isPreparingHandoff(current))
        return reject("This chat is preparing a handoff.");
      saveRecentModelChoice(current.harness, current.model);
      const initialWorkCwd = sessionWorkCwd(current);
      const accountProvider = supportsProviderAccounts(current.harness)
        ? current.harness
        : undefined;
      const providerAccountId = accountProvider
        ? (current.providerAccountId ??
          selectedProviderAccountId(accountProvider, current.cwd))
        : undefined;
      if (
        accountProvider &&
        providerAccountId &&
        !providerAccountExists(accountProvider, providerAccountId)
      ) {
        enqueueHarnessEvent(sessionId, {
          type: "session.error",
          message:
            "This conversation uses a removed provider account. Switch accounts from the usage control to start a new conversation.",
        });
        flushHarnessEvents();
        return reject(
          "This conversation uses a removed provider account. Switch accounts from the usage control to start a new conversation.",
        );
      }
      const submittedText = intent === "build" ? "Build approved plan" : text;
      const operatorCommand = consumeOperatorCommand(submittedText);
      // /operator grants a thread standing app access: the owner's to type (G9).
      if (operatorCommand.matched && turnOrigin === "phone")
        return reject("/operator can only be used from the desktop.");
      if (
        operatorCommand.matched &&
        (intent !== "default" ||
          current.orchestrationLeadId ||
          current.inboxAsk ||
          orchestrator.run(sessionId))
      ) {
        enqueueHarnessEvent(sessionId, {
          type: "status",
          text: "Use /operator from a regular session turn, outside an orchestration run.",
        });
        flushHarnessEvents();
        return reject(
          "Use /operator from a regular session turn, outside an orchestration run.",
        );
      }
      // The Ante has app access in every turn, without the command.
      const ante = isAnteSession(sessionId);
      const queuedAnteMessage =
        ante && options?.queuedMessageId
          ? current.queuedMessages?.find(
              (message) => message.id === options.queuedMessageId,
            )
          : undefined;
      const appAccessPolicy = loadAppAccessPolicy();
      const operatorAccess =
        operatorCommand.matched ||
        ante ||
        operatorEnabledInThread(current.blocks);
      // The policy decides the app grant; orchestration control keeps the
      // /operator rule above.
      const launchedOutputAccess =
        !operatorAccess && launchedWithOutputAccess(sessionId);
      // Output scope when the grant exists only because of the launch.
      if (
        launchedOutputAccess &&
        !appAccessForTurn(appAccessPolicy, current.harness, false)
      )
        turnAccessScopeRef.current.set(sessionId, "output");
      else turnAccessScopeRef.current.delete(sessionId);
      const appGrantAccess = appAccessForTurn(
        appAccessPolicy,
        current.harness,
        operatorAccess || launchedOutputAccess,
      );
      // Policy Off removes agent control and the app brief, except for an
      // active orchestration run the user started.
      const activeOrchestration =
        orchestrator.run(sessionId)?.status === "active";
      const controlsAgentsThisTurn = controlsAgentsForTurn(
        appAccessPolicy,
        operatorAccess,
        activeOrchestration,
      );
      const briefAllowed = appBriefAllowed(
        appAccessPolicy,
        activeOrchestration,
      );
      const anteFirstTurn =
        ante &&
        !current.blocks.some((block) => block.role === "user" && !block.draft);
      const promptText = operatorCommand.matched
        ? operatorCommand.text.trim() ||
          "Explain what you can do in Ante Desktop with the app CLI."
        : submittedText;
      const rawCommand =
        !operatorCommand.matched &&
        isNativeCommandPrompt(submittedText, current.harness);
      const ciContext = options?.ciRepair?.prompt ?? options?.ciContext;
      const harnessText =
        options?.ciRepair?.prompt ??
        // The request of a second opinion has it in its text.
        (options?.recovery && !options.secondOpinion ? options.ciContext : undefined) ??
        (rawCommand ? submittedText : composeNoteMessage(noteCard, promptText));

      const pendingSwitch = pendingComposerSwitch(current);

      // An Ante accepts consecutive messages before its provider is connected.
      // The pending head is delivered once ready; later messages cannot overtake it.
      if (
        ante &&
        !options?.queuedMessageId &&
        !options?.recovery &&
        (current.busy || current.queuedMessages?.length)
      ) {
        const next = sessionsRef.current.map((session) =>
          session.id === sessionId
            ? enqueueAnteMessage(
                {
                  ...withoutDraft(withoutWaiting(session, options?.waitingId), options?.draftBlockId),
                  inboxCard: rawCommand ? session.inboxCard : undefined,
                  noteCard: rawCommand || resends ? session.noteCard : undefined,
                  handoffCard: rawCommand || resends ? session.handoffCard : undefined,
                },
                {
                  id: options?.appRequestId ?? crypto.randomUUID(),
                  text,
                  attachments,
                  noteCard,
                  handoffCard,
                  intent,
                  ...(delegate ? { delegate } : {}),
                  ...authority,
                  ...(verbatim ? { verbatim: true } : {}),
                  ...(continues ? { continues } : {}),
                },
                rawCommand ? undefined : userTurnCards(noteCard),
              )
            : session,
        );
        sessionsRef.current = next;
        setSessions(next);
        dismissNoticesForContinuedSession(sessionId);
        return true;
      }

      if (ante && current.busy && options?.queuedMessageId) {
        const message = current.queuedMessages?.find(
          (entry) => entry.id === options.queuedMessageId,
        );
        if (
          !message ||
          !canSteerQueued(current, message) ||
          !previewSteering(current.harness) ||
          !canSteerHarness(current.harness) ||
          !phoneMaySteerIntoTurn ||
          operatorCommand.matched
        )
          return reject(
            "The queued message cannot be delivered while the agent is replying.",
          );
        beginsHere();
        const gen = turnGen.current.get(sessionId);
        const change = (update: (session: Session) => Session) => {
          const next = sessionsRef.current.map((session) =>
            session.id === sessionId ? update(session) : session,
          );
          sessionsRef.current = next;
          setSessions(next);
        };
        return deliverQueuedFollowUp({
          message,
          current: () =>
            sessionsRef.current.find((session) => session.id === sessionId),
          isCurrentTurn: () => turnGen.current.get(sessionId) === gen,
          prepare: async () => {
            const latest = sessionsRef.current.find(
              (session) => session.id === sessionId,
            );
            if (latest) await upsertSession(latest);
            return {
              attachments: await prepareAttachments(attachments),
              text: await preparePrompt(harnessText, {
                verbatim,
                fromPhone: turnOrigin === "phone",
                harness: current.harness,
                sessionId,
                cwd: initialWorkCwd,
              }),
            };
          },
          steer: (prepared) =>
            steerHarnessTurn({
              harness: current.harness,
              sessionId,
              cwd: initialWorkCwd,
              model: current.model,
              modelSettings: current.modelSettings,
              text: inboxAskPrompt(
                rawCommand ? undefined : current.inboxAsk,
                prepared.text,
              ),
              attachments: prepared.attachments,
              isCurrentTurn: () =>
                turnGen.current.get(sessionId) === gen &&
                !!sessionsRef.current.find((s) => s.id === sessionId)?.busy,
            }),
          delivered: () => {
            // A steer takes the lowest authority of the running turn and the
            // steer, and the block says so.
            const steered = turnGrants.current.steer(sessionId, turnOrigin);
            // As the chat is now: other input may have joined while this was on its way.
            const joined = steeredAuthority(
              sessionsRef.current.find((s) => s.id === sessionId) ?? current,
              steered,
              shownMode,
            );
            change((session) =>
              acknowledgeAnteMessage(session, { ...message, shownMode: undefined, ...joined }, {
                mode: "follow-up",
                text: submittedText,
                attachments: displayAttachments(attachments),
                cards: { ...userTurnCards(noteCard), ...requestCards },
              }),
            );
            flushHarnessEvents();
          },
          deferred: () =>
            change((session) => ({ ...session, turnReady: false })),
          failed: (error) =>
            change((session) => ({
              ...session,
              queueStatus: "paused",
              queuedMessages: session.queuedMessages?.map((entry) =>
                entry.id === message.id ? { ...entry, error } : entry,
              ),
            })),
        });
      }

      if (current.busy && !pendingSwitch) {
        if (
          operatorCommand.matched &&
          options?.queuedMessageId &&
          options.followUpBehavior === "steer"
        ) {
          enqueueHarnessEvent(sessionId, {
            type: "status",
            text: "/operator starts a new turn after the current turn finishes.",
          });
          flushHarnessEvents();
          return reject(
            "/operator starts a new turn after the current turn finishes.",
          );
        }
        const steerable =
          previewSteering(current.harness) &&
          isLiveHarness(current.harness) && canSteerHarness(current.harness);
        const followUpBehavior =
          current.worktreePreparing ||
          // Still waiting for a running-turn slot: nothing is running to
          // steer, so the message goes after the turn that waits.
          current.slotWait ||
          !phoneMaySteerIntoTurn ||
          intent === "plan" ||
          intent === "orchestrate" ||
          operatorCommand.matched
            ? "queue"
            : // The agent has yielded and only background work is left, which
              // may never end (a dev server). Queuing would park the message
              // behind it, so hand it to the agent now.
              current.backgroundTasks?.length
              ? "steer"
              : // Messaging an Ante agent mid-reply is like texting a friend twice:
                // it reads the new message now, or right after if it can't.
                ante
                ? steerable
                  ? "steer"
                  : "queue"
                : (options?.followUpBehavior ?? loadFollowUpBehavior());
        const delivery = followUpDelivery({
          wanted: followUpBehavior,
          steerable,
          alreadyQueued: !!options?.queuedMessageId,
        });
        if (delivery === "stay-queued")
          return reject("The message stays queued until this turn finishes.");
        if (delivery === "queue") {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === sessionId
                ? {
                    ...withoutDraft(s, options?.draftBlockId),
                    inboxCard: rawCommand ? s.inboxCard : undefined,
                    noteCard: rawCommand || resends ? s.noteCard : undefined,
                    handoffCard: rawCommand || resends ? s.handoffCard : undefined,
                    queuedMessages: [
                      ...(withoutWaiting(s, options?.waitingId).queuedMessages ?? []),
                      {
                        // An app request's ID, so a retried request finds it queued.
                        id: options?.appRequestId ?? crypto.randomUUID(),
                        text,
                        attachments,
                        noteCard,
                        handoffCard,
                        intent,
                        ...(delegate ? { delegate } : {}),
                        ...authority,
                        ...(verbatim ? { verbatim: true } : {}),
                        ...(continues ? { continues } : {}),
                      },
                    ],
                    queueStatus:
                      s.queueStatus === "paused" ? "paused" : "active",
                  }
                : s,
            ),
          );
          dismissNoticesForContinuedSession(sessionId);
          return true;
        }
        if (delivery === "refuse") {
          // Steer pressed on a queued row: it keeps its place in the queue.
          enqueueHarnessEvent(sessionId, {
            type: "status",
            text: `${HARNESS_LABEL[current.harness]} cannot take a follow-up mid-turn — wait for this turn to finish, or stop it first.`,
          });
          flushHarnessEvents();
          return reject(
            `${HARNESS_LABEL[current.harness]} cannot take a follow-up mid-turn — wait for this turn to finish, or stop it first.`,
          );
        }
        beginsHere();
        dismissNoticesForContinuedSession(sessionId);
        // A steer takes the lowest authority of the running turn and the steer (G4).
        const steeredTo = turnGrants.current.steer(sessionId, turnOrigin);
        // The running turn's limit goes on with it, whoever steers.
        const joined = steeredAuthority(current, steeredTo, shownMode);
        const visible = displayAttachments(attachments);
        const cards = userTurnCards(noteCard);
        const steeredGen = turnGen.current.get(sessionId);
        let steeredBlockId: string | undefined;
        const nextSessions = sessionsRef.current.map((s) => {
          if (s.id !== sessionId) return s;
          let next: Session = {
            ...withoutDraft(withoutWaiting(s, options?.waitingId), options?.draftBlockId),
            inboxCard: rawCommand ? s.inboxCard : undefined,
            noteCard: rawCommand || resends ? s.noteCard : undefined,
            handoffCard: rawCommand || resends ? s.handoffCard : undefined,
          };
          if (options?.queuedMessageId) {
            next = dequeueQueuedMessage(next, options.queuedMessageId);
          }
          next = appendSteerUser(next, submittedText, visible, {
            ...cards,
            ...requestCards,
            ...joined,
          });
          steeredBlockId = next.blocks[next.blocks.length - 1]?.id;
          return next;
        });
        sessionsRef.current = nextSessions;
        setSessions(nextSessions);
        void (async () => {
          try {
            const prepared = await prepareAttachments(attachments);
            const prompt = await preparePrompt(harnessText, {
                verbatim,
                fromPhone: turnOrigin === "phone",
              harness: current.harness,
              sessionId,
              cwd: initialWorkCwd,
            });
            await steerHarnessTurn({
              harness: current.harness,
              sessionId,
              cwd: initialWorkCwd,
              model: current.model,
              modelSettings: current.modelSettings,
              text: inboxAskPrompt(
                rawCommand ? undefined : current.inboxAsk,
                prompt,
              ),
              attachments: prepared,
              isCurrentTurn: () =>
                turnGen.current.get(sessionId) === steeredGen &&
                !!sessionsRef.current.find((s) => s.id === sessionId)?.busy,
            });
          } catch (error: unknown) {
            flushHarnessEvents();
            if (error instanceof TurnNotReadyError && steeredBlockId) {
              // The harness never took it: send it after this turn instead.
              const blockId = steeredBlockId;
              const undelivered: QueuedMessage = {
                id:
                  options?.queuedMessageId ??
                  options?.appRequestId ??
                  crypto.randomUUID(),
                text,
                attachments,
                noteCard,
                handoffCard,
                intent,
                ...(delegate ? { delegate } : {}),
                ...authority,
                ...(verbatim ? { verbatim: true } : {}),
                ...(continues ? { continues } : {}),
              };
              const stopped = turnGen.current.get(sessionId) !== steeredGen;
              const next = sessionsRef.current.map((s) =>
                s.id === sessionId
                  ? requeueUndeliveredSteer(s, blockId, undelivered, stopped, !!options?.queuedMessageId)
                  : s,
              );
              sessionsRef.current = next;
              setSessions(next);
              return;
            }
            // Delivery is unknown, so it is not resent. The turn itself still
            // runs: `session.error` would mark it idle and drop its approvals.
            enqueueHarnessEvent(sessionId, {
              type: "response.failed",
              message: `Your follow-up may not have reached ${HARNESS_LABEL[current.harness]}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            });
            flushHarnessEvents();
          }
        })();
        return true;
      }

      if (
        !options?.projectLocationReady &&
        looksLikeProject(current.cwd) &&
        !current.worktreeCwd
      ) {
        const key = pathKey(current.cwd);
        let sync = projectLocationSyncs.current.get(key);
        if (!sync) {
          sync = synchronizeProjectLocation(current.cwd);
          projectLocationSyncs.current.set(key, sync);
          void sync.then(
            () => projectLocationSyncs.current.delete(key),
            () => projectLocationSyncs.current.delete(key),
          );
        }
        return submitAfterProjectSync({
          cwd: current.cwd,
          sync,
          applyLocationChange: applyProjectLocationChange,
          onRejected: options?.onRejected,
          submit: async () => {
            const accepted = await submitAfterProjectSyncRef.current(
              sessionId,
              text,
              attachments,
              // With the authority it had when it was submitted: the chat may have taken other input since.
              { ...options, ...authority, projectLocationReady: true },
            );
            if (!accepted) {
              editedResend?.reject();
              options?.onSettled?.({
                status: "failed",
                text: "",
                error:
                  "The chat became unavailable before the request could start. Try again when it is ready.",
              });
            }
            return accepted;
          },
          onError: (error: unknown) => {
            const message =
              error instanceof Error
                ? error.message
                : "The project folder could not be opened.";
            enqueueHarnessEvent(sessionId, {
              type: "session.error",
              message,
            });
            flushHarnessEvents();
            editedResend?.reject();
            options?.onSettled?.({
              status: "failed",
              text: "",
              error: message,
            });
          },
        });
      }

      // An Ante's chat never ends, but the provider session behind it does:
      // once it fills most of the model's context window, this turn starts
      // a fresh one, briefed on where the conversation was.
      const anteRotationReason =
        ante && !pendingSwitch && !editedResend
          ? rotationReason(current)
          : undefined;
      const anteRotation = anteRotationReason
        ? planRotation(
            current.blocks,
            loadAnteRotation(sessionId),
            anteRotationReason,
            Date.now(),
          )
        : undefined;

      beginsHere();
      const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
      turnGen.current.set(sessionId, gen);
      const proposalId =
        intent === "orchestrate" ? crypto.randomUUID() : undefined;
      let proposalDraft: OrchestrationProposal | undefined = proposalId
        ? {
            version: 1,
            leadId: sessionId,
            cwd: current.cwd,
            checkoutCwd: initialWorkCwd,
            request: (continues && continuedTask(current)) || harnessText,
            author: {
              harness: current.harness,
              model: current.model,
              name: resolveModel(current.harness, current.model).name,
            },
            settings: {
              choices: [],
              maxWorkers: clampWorkerBudget(delegate?.workerBudget),
            },
            status: "planning",
            title: "Delegate plan",
            summary: "",
            tasks: [],
          }
        : undefined;
      const isFirstTurn = current.blocks.length === 0;
      const placeholderTitle =
        canReplaceSessionTitle(
          current.title,
          current.harness,
          HARNESS_LABEL[current.harness],
        ) || !!draftBlock;
      const titleSeed =
        isFirstTurn &&
        !current.inboxCard &&
        !current.noteCard &&
        placeholderTitle
          ? titleFromPrompt(
              operatorCommand.matched ? promptText : submittedText,
              current.harness,
              attachments,
            )
          : current.title;
      const visible = displayAttachments(attachments);
      const card =
        options?.secondOpinion ??
        (handoffCard ? handoffTurnCard(handoffCard) : undefined);
      const visibleText = operatorCommand.matched
        ? promptText
        : card?.kind === "handoff"
          ? submittedText
          : card
            ? SECOND_OPINION_TITLE
            : submittedText;
      const cards = {
        ...(rawCommand ? undefined : userTurnCards(noteCard, card)),
        ...(ciContext ? { ciContext } : {}),
        ...(operatorCommand.matched ? { operatorAccess: true } : {}),
        intent,
        ...(intent === "build" && approvedPlan ? { planBlockId: approvedPlan.id } : {}),
        ...(handoffCard && !rawCommand ? { handoffCard } : {}),
        ...(delegate ? { delegate } : {}),
        ...requestCards,
        ...authority,
        // The orchestrator writes these turns, not the user; hide them.
        ...(options?.managed || options?.anteSessionCompletion
          ? { internal: true }
          : {}),
        ...(options?.anteSessionCompletion
          ? { anteSessionCompletion: options.anteSessionCompletion }
          : {}),
      };
      const live = isLiveHarness(current.harness);
      const queuedHandoff =
        live && !pendingSwitch ? pendingHandoff(current) : null;

      if (pendingSwitch && current.busy) {
        void cancelHarnessTurn(pendingSwitch.from, sessionId);
      }

      dismissNoticesForContinuedSession(sessionId);
      const commitSubmittedTurn = () => {
        // The turn that starts now is granted the origin it was submitted with (G4).
        turnGrants.current.begin(
          sessionId,
          turnOrigin,
          turnRuntimeMode(current, turnOrigin, phoneCtx),
          sandboxThisTurn,
        );
        setSessions((prev) =>
          prev.map((entry) => {
            if (entry.id !== sessionId) return entry;
            const own = withoutWaiting(entry, options?.waitingId);
            // One that failed before goes with it: this is the turn it was for.
            const s = continues ? withoutContinue(own) : own;
            const draftRemoved = draftBlock
              ? {
                  ...s,
                  blocks: s.blocks.filter(
                    (block) => block.id !== draftBlock.id,
                  ),
                }
              : s;
            const selected = options?.buildTarget
              ? withPlanBuildTarget(draftRemoved, options.buildTarget)
              : draftRemoved;
            const titled = isFirstTurn ? titleSeed : selected.title;
            let next: Session = {
              ...selected,
              providerAccountId,
              usageLimit: undefined,
              worktreePreparing: createDraftWorktree
                ? true
                : selected.worktreePreparing,
              inboxCard:
                rawCommand || options?.ciRepair ? s.inboxCard : undefined,
              noteCard:
                rawCommand || resends || options?.ciRepair ? s.noteCard : undefined,
              handoffCard:
                rawCommand || resends || options?.ciRepair ? s.handoffCard : undefined,
            };
            if (editedResend) {
              next = editedResend.replace(next);
            }
            if (options?.recovery === "interrupted") {
              next = withInterruptedRetryApplied(next);
            }
            if (approvedPlan && intent === "build") {
              next = {
                ...next,
                blocks: next.blocks.map((block) =>
                  block.id === approvedPlan.id && block.role === "plan"
                    ? {
                        ...block,
                        plan: {
                          ...(block.plan ?? { status: "ready" as const }),
                          status: "building" as const,
                          approvedText: block.text,
                        },
                      }
                    : block,
                ),
              };
            }
            if (options?.queuedMessageId) {
              next = dequeueQueuedMessage(next, options.queuedMessageId);
            }
            if (!live) {
              return {
                ...next,
                title: titled,
                pendingSwitch: undefined,
                busy: false,
                blocks: [
                  ...next.blocks,
                  ...(queuedAnteMessage?.blockId
                    ? []
                    : [
                        {
                          id: crypto.randomUUID(),
                          role: "user",
                          text: visibleText,
                          ...(visible.length > 0
                            ? { attachments: visible }
                            : {}),
                          ...cards,
                        } as Block,
                      ]),
                  {
                    id: crypto.randomUUID(),
                    role: "system",
                    text: `${next.harness} is not connected yet — install and sign in to that provider, then retry.`,
                    notice: "error",
                  },
                ],
              };
            }
            if (pendingSwitch) {
              const sealed = stopStreaming({
                ...next,
                title: titled,
                pendingSwitch: undefined,
              });
              const prepared = appendPreparingHandoff(
                sealed,
                pendingSwitch.from,
                next.harness,
              );
              return queuedAnteMessage
                ? acknowledgeAnteMessage(prepared, queuedAnteMessage, {
                    mode: "new-turn",
                    text: visibleText,
                    attachments: visible,
                    cards,
                  })
                : appendUser(prepared, visibleText, visible, cards);
            }
            return queuedAnteMessage
              ? acknowledgeAnteMessage(
                  { ...next, title: titled },
                  queuedAnteMessage,
                  {
                    mode: "new-turn",
                    text: visibleText,
                    attachments: visible,
                    cards,
                  },
                )
              : appendUser(
                  { ...next, title: titled },
                  visibleText,
                  visible,
                  cards,
                );
          }),
        );
      };
      if (!options?.resendEdited) {
        flushSync(commitSubmittedTurn);
      }

      const launchTitleGeneration = (workCwd: string) => {
        if (
          !live ||
          !shouldGenerateSessionTitle(
            isFirstTurn,
            placeholderTitle,
            options?.refreshTitle,
          )
        ) {
          return;
        }
        const titleBefore = sessionsRef.current.find((s) => s.id === sessionId)?.title;
        const titleMessage =
          harnessText || attachments.map((file) => file.name).join(", ");
        // A phone's text goes to no helper (`beginTextHelper`): the title is the one cut from the message.
        const title = turnOrigin === "phone" ? Promise.resolve(null) : generateHarnessTitle(current.harness, {
          sessionId,
          cwd: workCwd,
          message: titleMessage,
          providerAccountId,
          model: current.model,
        }).catch(() => null);
        void title
          .then(async (generated) => {
            if (
              options?.refreshTitle &&
              !isFirstTurn &&
              turnGen.current.get(sessionId) !== gen
            ) {
              return;
            }
            const linkedWorkItem = await resolveLinkedWorkItem(
              titleMessage,
              workCwd,
              generated?.workItem ?? null,
            );
            if (!generated && !linkedWorkItem) return;
            setSessions((prev) =>
              prev.map((s) => {
                if (s.id !== sessionId) return s;
                let next = s;
                if (
                  generated &&
                  // Renamed while the title was made: that name stays.
                  (options?.refreshTitle
                    ? s.title === titleBefore
                    : canReplaceSessionTitle(s.title, s.harness, titleSeed))
                ) {
                  next = {
                    ...next,
                    title: formatSessionTitle(s.harness, generated.title),
                  };
                }
                if (linkedWorkItem && !next.linkedWorkItem) {
                  next = { ...next, linkedWorkItem };
                }
                return next;
              }),
            );
          })
          .catch(() => undefined);
      };

      if (!live) {
        if (pendingSwitch) {
          void forgetHarnessSession(pendingSwitch.from, sessionId);
        }
        editedResend?.reject();
        options?.onSettled?.({
          status: "failed",
          text: "",
          error: "Harness is not connected",
        });
        return true;
      }
      if (editedResend && canRewindHarnessLastTurn(current.harness)) {
        editedResends.start(sessionId);
        const locked = sessionsRef.current.map((session) =>
          session.id === sessionId ? { ...session, busy: true } : session,
        );
        sessionsRef.current = locked;
        syncDockBadge(locked);
        setSessions(locked);
      }

      if (proposalId && proposalDraft) {
        const draft = proposalDraft;
        setSessions((prev) =>
          prev.map((session) =>
            session.id === sessionId
              ? {
                  ...session,
                  blocks: [...session.blocks, proposalBlock(proposalId, draft)],
                }
              : session,
          ),
        );
      }

      let controlOutcome: ControlOutcome = {
        status: "failed",
        text: "",
        error: "Turn did not complete",
      };
      let controlText = "";
      let proposalText = "";
      let nativeProposalText = "";
      let completedProposal: OrchestrationProposal | undefined;
      void (async () => {
        let workCwd = initialWorkCwd;
        if (createDraftWorktree) {
          const tree = await createWorktree(
            current.cwd,
            temporaryWorktreeBranchName(),
            current.worktreeBase || "HEAD",
            false,
            !current.automationId && !habitRunAnte(sessionId) && !parallelController.forSession(sessionId) && turnOrigin !== "phone",
          );
          workCwd = tree.path;
          workspacePins.current.set(sessionId, currentWorkspace(current.cwd));
          if (proposalDraft)
            proposalDraft = { ...proposalDraft, checkoutCwd: tree.path };
          setSessions((prev) =>
            prev.map((session) =>
              session.id === sessionId
                ? {
                    ...session,
                    worktreeCwd: tree.path,
                    branch: tree.branch ?? undefined,
                    workspaceMode: undefined,
                    worktreeBase: undefined,
                    worktreePreparing: undefined,
                  }
                : session,
            ),
          );
          notifyReviewChanged(sessionId);

          const branchMessage =
            harnessText || attachments.map((file) => file.name).join(", ");
          // As with the title, a phone's text goes to no helper: the branch keeps the name it has.
          const branchName = turnOrigin === "phone" ? Promise.resolve(null) : generateHarnessBranchName(
            pickTextHarness(current.harness),
            workCwd,
            branchMessage,
            sessionId,
          );
          void branchName
            .then(async (fragment) => {
              const branch = fragment ? namedWorktreeBranch(fragment) : null;
              if (!branch) return;
              const renamed = await renameWorktreeBranch(
                current.cwd,
                tree.path,
                branch,
              );
              setSessions((prev) =>
                prev.map((session) =>
                  session.id === sessionId &&
                  pathKey(sessionWorkCwd(session)) === pathKey(tree.path)
                    ? { ...session, branch: renamed.branch ?? undefined }
                    : session,
                ),
              );
            })
            .catch(() => undefined);
        }
        launchTitleGeneration(workCwd);
        if (turnGen.current.get(sessionId) !== gen) return;
        if (proposalDraft && proposalId) {
          const settings = await discoverOrchestrationSettings({
            maxWorkers: delegate?.workerBudget,
            preferred: delegate?.delegateWorker ?? {
              harness: current.harness,
              model: current.model,
            },
            defaultWorker: delegate?.delegateWorker,
            composer: { harness: current.harness, model: current.model },
            routingRules: delegate?.delegateRules,
          });
          if (turnGen.current.get(sessionId) !== gen) return;
          proposalDraft = { ...proposalDraft, settings };
          const discovering = proposalDraft;
          setSessions((prev) =>
            prev.map((session) =>
              session.id === sessionId
                ? withOrchestrationProposal(session, proposalId, discovering)
                : session,
            ),
          );
        }
        let wrap = handoffCard
          ? {
              from: handoffCard.from,
              to: current.harness,
              text: handoffCard.brief,
            }
          : queuedHandoff;
        if (pendingSwitch) {
          let agentText = "";
          if (
            shouldAskOutgoingAgent(current) &&
            isLiveHarness(pendingSwitch.from)
          ) {
            try {
              agentText = await requestOutgoingHandoff({
                harness: pendingSwitch.from,
                sessionId,
                cwd: workCwd,
                model: pendingSwitch.fromModel,
                modelSettings: pendingSwitch.fromSettings,
                providerAccountId: pendingSwitch.fromProviderAccountId,
                userRequest: text,
                sandbox: sandboxClaim(turnOrigin),
              });
            } catch {
              agentText = "";
            }
          }
          if (turnGen.current.get(sessionId) !== gen) return;
          const latest = sessionsRef.current.find((s) => s.id === sessionId);
          const brief = chooseHandoffBrief(agentText, latest ?? current, text);
          await forgetHarnessSession(pendingSwitch.from, sessionId);
          if (turnGen.current.get(sessionId) !== gen) return;
          wrap = { from: pendingSwitch.from, to: current.harness, text: brief };
        }

        const revealHandoff = (brief: string) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== sessionId || !isPreparingHandoff(s)) return s;
              return { ...completeHandoff(s, brief), busy: true };
            }),
          );
        };

        const planEventKey = planTurnKey(gen);
        let nativePlanSeen = false;
        let providerFailureSeen = false;
        const routePlanEvent = (event: HarnessEvent): HarnessEvent | null => {
          if (event.type === "session.error") providerFailureSeen = true;
          if (proposalDraft) {
            if (event.type === "message.delta") {
              proposalText = (proposalText + event.text).slice(-200_000);
              return null;
            }
            if (event.type === "message.completed") {
              proposalText += "\n";
              return null;
            }
            if (event.type === "plan") {
              nativeProposalText = event.append
                ? nativeProposalText + event.text
                : event.text;
              return null;
            }
          }
          if (intent !== "plan") return event;
          if (event.type === "plan") {
            nativePlanSeen = true;
            return {
              ...event,
              key: planEventKey,
            };
          }
          return event;
        };

        const pendingEditedEvents: HarnessEvent[] = [];
        const applyTurnEvent = (event: HarnessEvent) => {
          orchestrator.observe(sessionId, event);
          if (event.type === "response.failed" && event.approvalId !== undefined) {
            const relay = relayForRun(sessionId, event.approvalId, false);
            if (relay) {
              decideAnteBlockRef.current(relay.anteId, relay.blockId, relay.id, "retry");
              enqueueHarnessEvent(relay.anteId, { type: "response.failed", message: event.message });
            }
          }
          if (event.type === "approval.staged" || event.type === "approval.resolved") {
            const relay = relayForRun(sessionId, event.requestId, event.type === "approval.resolved");
            if (relay) {
              decideAnteBlockRef.current(relay.anteId, relay.blockId, relay.id,
                event.type === "approval.resolved" ? event.decision : "staged");
            }
          }
          if (options?.onSettled && event.type === "message.delta")
            controlText = (controlText + event.text).slice(-20_000);
          if (options?.onSettled && event.type === "message.completed")
            controlText += "\n";
          if (event.type === "session.error")
            controlOutcome.error = event.message;
          if (
            wrap &&
            (event.type === "session.started" ||
              event.type === "session.providerBound")
          ) {
            revealHandoff(wrap.text);
          }
          nudgeOpenEditors(event, workCwd);
          if (!orchestrator.forSession(sessionId))
            trackSessionEdits(sessionId, workCwd, event);
          const routed = routePlanEvent(event);
          if (routed) enqueueHarnessEvent(sessionId, routed);
        };
        const routeTurnEvent = (event: HarnessEvent) => {
          if (turnGen.current.get(sessionId) !== gen) return;
          if (editedResend && !editedResend.isAccepted()) {
            pendingEditedEvents.push(event);
            return;
          }
          applyTurnEvent(event);
        };
        const acceptEditedResend = () => {
          if (!editedResend || editedResend.isAccepted()) return;
          flushSync(commitSubmittedTurn);
          editedResend.markAccepted();
          for (const event of pendingEditedEvents) applyTurnEvent(event);
          pendingEditedEvents.length = 0;
        };
        const recoverEditedResend = () => {
          if (!editedResend || editedResend.isAccepted()) return;
          pendingEditedEvents.length = 0;
          const previous = sessionsRef.current.find(
            (session) => session.id === sessionId,
          );
          const recovered = previous
            ? editedResend.recoverAfterFailure(previous)
            : undefined;
          flushSync(() => {
            setSessions((prev) =>
              prev.map((session) =>
                session.id === sessionId && recovered ? recovered : session,
              ),
            );
          });
        };

        const checkpointTurnId =
          !current.inboxAsk && !orchestrator.forSession(sessionId)
            ? await beginSessionTurn(
                sessionId,
                workCwd,
                sessionEditPaths(current.blocks),
              )
            : undefined;
        if (turnGen.current.get(sessionId) !== gen) {
          if (checkpointTurnId) {
            await finishSessionTurn(sessionId, workCwd, {
              turnId: checkpointTurnId,
            });
          }
          return;
        }
        let buildSucceeded = false;
        // Preparing the prompt takes time; a turn stopped meanwhile must not
        // rewind, forget or prompt the provider session.
        const throwIfStopped = () => {
          if (turnGen.current.get(sessionId) !== gen)
            throw new Error("Stopped before it started");
        };
        try {
          const prepared = await prepareAttachments(attachments);
          const prompt =
            intent === "build" && approvedPlan
              ? buildPlanPrompt(approvedPlan.text)
              : await preparePrompt(harnessText, {
                verbatim,
                fromPhone: turnOrigin === "phone",
                  harness: current.harness,
                  sessionId,
                  cwd: workCwd,
                });
          const turnPrompt = proposalDraft
            ? options?.orchestrationRetry?.response
              ? orchestrationRepairPrompt({
                  ...proposalDraft,
                  error: options.orchestrationRetry.error,
                  response: options.orchestrationRetry.response,
                })
              : orchestrationPlanningPrompt(
                  prompt,
                  proposalDraft.settings,
                  proposalDraft.checkoutCwd ?? proposalDraft.cwd,
                )
            : intent === "plan" && !rawCommand
              ? planTurnPrompt(prompt)
              : prompt;
          const earlier = queuedHandoff
            ? userMessagesAfterHandoff(current)
            : [];
          throwIfStopped();
          if (editedResend && canRewindHarnessLastTurn(current.harness)) {
            try {
              await rewindHarnessLastTurn({
                harness: current.harness,
                sessionId,
                cwd: workCwd,
                model: current.model,
                modelSettings: current.modelSettings,
                providerAccountId,
                runtimeMode: turnRuntimeMode(current, turnOrigin, phoneCtx),
                sandbox: sandboxClaim(turnOrigin),
                ephemeral: current.ephemeral === true,
                codexStore: ante ? "ante" : undefined,
                controlsAgents: controlsAgentsThisTurn,
                ...(editedProviderTurnId
                  ? { providerTurnId: editedProviderTurnId }
                  : {}),
                onEvent: (event) => {
                  if (turnGen.current.get(sessionId) !== gen) return;
                  enqueueHarnessEvent(sessionId, event);
                },
              });
            } catch (error) {
              flushHarnessEvents();
              editedResend.reject();
              throw error;
            }
            editedResend.markProviderRewound();
            flushHarnessEvents();
            if (turnGen.current.get(sessionId) !== gen) {
              const latest = sessionsRef.current.find(
                (session) => session.id === sessionId,
              );
              if (
                !latest ||
                (!latest.busy &&
                  latest.providerSessionId === current.providerSessionId)
              ) {
                await forgetHarnessSession(current.harness, sessionId);
                if (latest) {
                  setSessions((prev) =>
                    prev.map((session) =>
                      session.id === sessionId &&
                      session.providerSessionId === current.providerSessionId
                        ? { ...session, providerSessionId: undefined }
                        : session,
                    ),
                  );
                }
              }
              recoverEditedResend();
              return;
            }
          }
          // Fixed rules for Ante's StartSession `append_system_prompt` (F-2);
          // set below, read when the turn is sent.
          let anteRules: string | undefined;
          // The app-wide running-turn limit (turnScheduler.ts). The lead of
          // an active Delegate run never takes a slot: its turn stays open
          // while it waits on workers that do, so holding one could leave the
          // workers waiting on a lead that is waiting on them.
          const leadSlot: TurnSlotPolicy = activeOrchestration
            ? { kind: "exempt", reason: "delegate-lead" }
            : { kind: "scheduled" };
          // Read-only council members and the synthesizer run in the harness's plan/read-only mode so a write attempt is
          // denied instead of waiting on an approval nobody sees.
          const harnessIntent = intent === "orchestrate" ? "plan" : await harnessIntentFor(intent, sessionId, loadParallelState);
          const sendTurn = (
            text: string,
            turnAttachments = prepared,
            freshText?: string,
            slot: TurnSlotPolicy = leadSlot,
          ) => {
            throwIfStopped();
            return sendHarnessTurn({
              slot,
              harness: current.harness,
              sessionId,
              cwd: workCwd,
              model: current.model,
              modelSettings: current.modelSettings,
              providerAccountId,
              // A phone-origin turn never runs above auto-accept-edits, whatever
              // the session's own mode (the harness applies it for this turn).
              runtimeMode: turnRuntimeMode(current, turnOrigin, phoneCtx),
              // A phone-origin turn runs its harness in the phone sandbox: the raw claim goes to Rust,
              // which ANDs it with the stored setting (not this window's cache).
              sandbox: sandboxClaim(turnOrigin),
              ephemeral: current.ephemeral === true,
              codexStore: ante ? "ante" : undefined,
              intent: harnessIntent,
              // A /operator user turn enables app access for this thread;
              // orchestration leads retain their separate control access.
              controlsAgents: controlsAgentsThisTurn,
              appAccess: appGrantAccess,
              ...(anteRules ? { appendSystemPrompt: anteRules } : {}),
              // Automation runs and Parallel members have no human to answer AskUser.
              ...(current.automationId || parallelController.forSession(sessionId)
                ? { unattended: true }
                : {}),
              ...(habitRunAnte(sessionId) ? { nobodyPresent: true } : {}),
              text,
              ...(freshText !== undefined ? { freshText } : {}),
              attachments: turnAttachments,
              ...(editedResend ? { onAccepted: acceptEditedResend } : {}),
              onEvent: routeTurnEvent,
            });
          };
          let sendText = orchestrator.prompt(
            sessionId,
            inboxAskPrompt(
              rawCommand ? undefined : current.inboxAsk,
              wrap && !rawCommand
                ? wrapHandoffPrompt(
                    wrap.text,
                    wrap.from,
                    turnPrompt.trim() || CONTINUE_PROMPT,
                    earlier,
                  )
                : turnPrompt,
            ),
          );
          if (anteRotation) {
            if (current.harness === "codex" && current.providerSessionId) {
              await migrateAnteCodexSession({
                sessionId,
                threadId: current.providerSessionId,
                cwd: workCwd,
                providerAccountId,
              });
            }
            throwIfStopped();
            await forgetHarnessSession(current.harness, sessionId);
            const fresh = (session: Session) =>
              session.id === sessionId
                ? {
                    ...session,
                    providerSessionId: undefined,
                    context: undefined,
                  }
                : session;
            current = fresh(current);
            sessionsRef.current = sessionsRef.current.map(fresh);
            setSessions((prev) => prev.map(fresh));
            saveAnteRotation(sessionId, anteRotation.rotation);
          }
          // The agent's soul and memory live in its folder. A native session
          // is handed them once, and memory again only when it changes.
          const anteRecord = ante ? anteForSession(sessionId) : undefined;
          const agentLook = anteRecord ? anteLook(anteRecord) : undefined;
          // Signed files (ante.rs): a soul or memory changed outside the app is not handed to any
          // turn until the owner has reviewed it (desktop-only attention item and review dialog).
          const agentFiles =
            anteRecord && (await guardAnteFiles(anteRecord.id))
              ? await loadAnteFiles(anteRecord.id).catch(() => undefined)
              : undefined;
          // Who it is counts as part of its soul: a rename or a change to its
          // projects is handed over too, and so is a change to the fixed rules.
          const handedFiles = agentFiles &&
            agentLook && {
              ...agentFiles,
              soulHash: `${agentFiles.soulHash}:${agentLook.name}:${agentLook.projects
                .map((project) => project.path)
                .join("|")}:${ANTE_PROMPT_VERSION}`,
            };
          // Habit posts land in the chat outside any turn, so the Ante's
          // session has not seen them; the next message carries them once.
          const habitPosts = ante ? unseenHabitPosts(current.blocks) : [];
          let appCli: string | undefined;
          const appCliPath = async () => {
            if (appCli === undefined)
              appCli = `${shellPath(await invoke<string>("app_cli_path"))} app`;
            return appCli;
          };
          // Passed on every turn but only read when Ante starts a session
          // (StartSession `append_system_prompt`). A resumed Ante session keeps
          // the system prompt it was started with (0.3.4), so a resume needs
          // none of this re-sent; only a change to it rides the user turn.
          // `.ante/AGENTS.md` and the app-data AGENTS.md ride along on every
          // session of every harness (G-5).
          const workspaceRules = await loadWorkspaceRules(current.cwd);
          if (current.harness === "ante") {
            // A named agent already has this guidance in its standing rules.
            const directChat =
              turnOrigin !== "phone" && !rawCommand && !current.automationId &&
              !activeOrchestration && !parallelController.forSession(sessionId);
            anteRules = [
              ...(agentFiles && agentLook
                ? [
                    anteContext(agentLook, agentFiles, {
                      soul: true,
                      memory: false,
                    }),
                    briefAllowed ? appBrief(true, await appCliPath()) : "",
                  ]
                : directChat ? [DESKTOP_REPLY_GUIDE] : []),
              workspaceRules.text,
            ]
              .filter(Boolean)
              .join("\n\n");
          }
          // An Ante turn the policy always grants gets the short app brief as
          // system prompt too, without needing /operator.
          if (current.harness === "ante" && appAccessPolicy === "always") {
            const brief = appBrief(true, await appCliPath());
            if (!anteRules?.includes("<ante_desktop>"))
              anteRules = [anteRules, brief].filter(Boolean).join("\n\n");
          }
          // The turn text for the provider session `providerSessionId` names
          // (undefined: a fresh one that has seen none of the app's context).
          const turnFor = async (providerSessionId: string | undefined, request = sendText) => {
            const agentPlan = handedFiles
              ? planAgentContext(sessionId, providerSessionId, handedFiles)
              : undefined;
            const handAgent = agentPlan ? agentPlan.soul : anteFirstTurn;
            // Ante takes the fixed rules (identity, soul, app CLI brief) as a
            // system prompt when it starts a session, so a brand-new provider
            // session needs none of them in the user text. A running session
            // whose rules changed still gets them in the turn.
            const rulesViaSystem =
              current.harness === "ante" &&
              !!agentPlan?.soul &&
              !providerSessionId &&
              !!agentFiles &&
              !!agentLook;
            // What the app adds to the user's message rather than them.
            const appContext: string[] = [];
            if (anteRotation) {
              appContext.push(anteRotation.brief(sessionId));
            }
            if (habitPosts.length) {
              appContext.push(habitPostsContext(habitPosts));
            }
            if (
              agentFiles &&
              agentLook &&
              agentPlan &&
              (agentPlan.soul || agentPlan.memory)
            ) {
              const turnPlan = rulesViaSystem
                ? { ...agentPlan, soul: false }
                : agentPlan;
              if (turnPlan.soul || turnPlan.memory)
                appContext.push(anteContext(agentLook, agentFiles, turnPlan));
            }
            // The workspace agent also learns where the user is, when it changed.
            const workspaceContext =
              anteRecord && isWorkspaceAgent(anteRecord)
                ? planWorkspaceContext(sessionId, providerSessionId)
                : undefined;
            if (workspaceContext) appContext.push(workspaceContext.text);
            // Workspace rules: Ante's brand-new session takes them as its
            // system prompt; everything else (and an Ante session whose rules
            // changed) gets them in the turn. A raw command keeps its text.
            const rulesPlan = planWorkspaceRules(
              sessionId,
              providerSessionId,
              workspaceRules,
            );
            const rulesViaSystemPrompt =
              current.harness === "ante" && !providerSessionId;
            if (rulesPlan && !rulesViaSystemPrompt && !rawCommand)
              appContext.push(rulesPlan.text);
            if (
              briefAllowed &&
              (operatorCommand.matched || handAgent) &&
              !rulesViaSystem
            ) {
              appContext.push(appBrief(handAgent, await appCliPath()));
            }
            // An Ante reads who it is ahead of the message, so it never takes it
            // for something the user pasted. A command must stay first.
            let text = request;
            if (ante && !rawCommand) text = anteTurn(text, appContext);
            else if (appContext.length)
              text += `\n\n${appContext.join("\n\n")}`;
            return {
              text,
              workspaceContext,
              rulesPlan:
                rulesPlan && (rulesViaSystemPrompt || !rawCommand)
                  ? rulesPlan
                  : undefined,
            };
          };
          const turn = await turnFor(current.providerSessionId);
          // If Ante cannot continue the saved session (resume refused, or no
          // resume record), it starts a fresh one for this turn. That session
          // gets the fixed rules as its system prompt but has not seen memory
          // or where the user is, so it is sent the turn planned from scratch.
          // Grok keeps nothing of the conversation then, nor when its access was lowered, so it gets the note that
          // another agent would get.
          const fresh = !current.providerSessionId
            ? undefined
            : current.harness === "ante"
              ? await turnFor(undefined)
              : current.harness === "grok" && !wrap
                ? await turnFor(
                    undefined,
                    wrapHandoffPrompt(
                      chooseHandoffBrief("", sessionsRef.current.find((entry) => entry.id === sessionId) ?? current, text),
                      "grok",
                      sendText.trim() || CONTINUE_PROMPT,
                    ),
                  )
                : undefined;
          await sendTurn(
            turn.text,
            prepared,
            fresh && fresh.text !== turn.text ? fresh.text : undefined,
          );
          const boundProviderSessionId =
            sessionsRef.current.find((session) => session.id === sessionId)
              ?.providerSessionId ?? current.providerSessionId;
          const startedFresh =
            !!fresh && boundProviderSessionId !== current.providerSessionId;
          (startedFresh
            ? fresh.workspaceContext
            : turn.workspaceContext
          )?.record(boundProviderSessionId);
          (startedFresh ? fresh.rulesPlan : turn.rulesPlan)?.record(
            boundProviderSessionId,
          );
          if (agentFiles) {
            recordAgentContext(
              sessionId,
              boundProviderSessionId,
              handedFiles ?? agentFiles,
            );
          }
          acceptEditedResend();
          if (proposalDraft && !providerFailureSeen) {
            completedProposal = await completeOrRepairOrchestrationProposal(
              proposalDraft,
              nativeProposalText || proposalText,
              async (repairPrompt) => {
                proposalText = "";
                nativeProposalText = "";
                // Part of the planning turn that just ran: not a new start.
                await sendTurn(repairPrompt, [], undefined, {
                  kind: "exempt",
                  reason: "continuation",
                });
                if (providerFailureSeen)
                  throw new Error(
                    controlOutcome.error ??
                      "The lead could not repair the proposal.",
                  );
                return nativeProposalText || proposalText;
              },
              () =>
                turnGen.current.get(sessionId) === gen &&
                !isProviderFailureText(nativeProposalText || proposalText),
            );
          }
          if (turnGen.current.get(sessionId) !== gen) return;
          if (wrap) {
            // Settle the ref too: the flush in `finally` rebuilds sessions from
            // it, and a stale ref would drop the consumed flag and resend the
            // recap with every later turn.
            sessionsRef.current = sessionsRef.current.map((s) => {
              if (s.id !== sessionId) return s;
              const ready = isPreparingHandoff(s)
                ? completeHandoff(s, wrap.text)
                : s;
              // A command owns its arguments; deliver the recap with the next chat prompt.
              return rawCommand ? ready : consumeHandoff(ready);
            });
            setSessions(sessionsRef.current);
          }
          buildSucceeded = true;
        } catch (error: unknown) {
          recoverEditedResend();
          if (turnGen.current.get(sessionId) !== gen) return;
          if (wrap) revealHandoff(wrap.text);
          const message =
            error instanceof ResumeStateMissingError
              ? withSavedContextOffer(error, hasSavedConversation(current.blocks))
              : error instanceof Error
                ? error.message
                : String(error) || `${current.harness} adapter failed`;
          controlOutcome.error = message;
          if (isHarnessInterrupted(error) && !providerFailureSeen) {
            // The harness died mid-turn and was restarted (or could not be):
            // an interrupted turn with Retry, not a provider failure. A
            // reconnected harness stays alive; a dead one is stopped below.
            enqueueHarnessEvent(sessionId, {
              type: "turn.interrupted",
              message,
              reconnected: error.reconnected,
            });
            if (!error.reconnected) providerFailureSeen = true;
          } else {
            if (!providerFailureSeen) {
              enqueueHarnessEvent(sessionId, {
                type: "session.error",
                message,
                ...(error instanceof ResumeStateMissingError
                  ? {
                      resumeMissing: {
                        savedContext: hasSavedConversation(current.blocks),
                      },
                    }
                  : {}),
              });
            }
            providerFailureSeen = true;
          }
        } finally {
          // A failed provider can leave its process writing after the event
          // stream ends. Stop it before recording the final workspace state.
          if (providerFailureSeen && turnGen.current.get(sessionId) === gen) {
            await stopHarnessSession(current.harness, sessionId).catch(
              () => undefined,
            );
          }
          if (checkpointTurnId) {
            await finishSessionTurn(sessionId, workCwd, {
              turnId: checkpointTurnId,
            });
          }
          // Another turn can have begun meanwhile. One that was cut short before it was done ends here, as Stop left it.
          if (turnGen.current.get(sessionId) !== gen && !buildSucceeded) return;
          flushHarnessEvents();
          controlOutcome = {
            status:
              providerFailureSeen ||
              isProviderFailureText(controlText) ||
              !buildSucceeded
                ? "failed"
                : "completed",
            text: controlText.trim(),
            ...(providerFailureSeen ? { error: controlOutcome.error } : {}),
          };
          await flushSessionCheckpoint(sessionId);
          const overtaken = turnGen.current.get(sessionId) !== gen;
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== sessionId) return s;
              // The plan and the proposal are still this turn's. The rest of the chat is the other one's by now.
              const stopped = overtaken ? s : stopStreaming(s);
              const providerFailed =
                providerFailureSeen ||
                isProviderFailureText(overtaken ? controlText : lastAssistantTextInTurn(stopped));
              const finalized =
                proposalDraft && proposalId
                  ? withOrchestrationProposal(
                      stopped,
                      proposalId,
                      completedProposal && !providerFailed && buildSucceeded
                        ? completedProposal
                        : completeOrchestrationProposal(
                            proposalDraft,
                            nativeProposalText || proposalText,
                            providerFailed || !buildSucceeded
                              ? (controlOutcome.error ??
                                  "The lead could not finish planning.")
                              : undefined,
                          ),
                    )
                  : intent === "plan" && !nativePlanSeen && !providerFailed && !overtaken
                    ? promoteLastAssistantToPlan(stopped, planEventKey)
                    : stopped;
              return approvedPlan && intent === "build"
                ? withPlanStatus(
                    finalized,
                    approvedPlan.id,
                    buildSucceeded && !providerFailed ? "built" : "ready",
                  )
                : finalized;
            }),
          );
          if (overtaken) return;
          // A worktree removed outside the app fails every turn. Detach the
          // session as an in-app removal would, so it can pick a new checkout.
          const worktreePath = current.worktreeCwd;
          if (providerFailureSeen && worktreePath) {
            void worktreeDeletedExternally(worktreePath)
              .then((deleted) => {
                if (!deleted || chatHolds.moving.has(sessionId))
                  return;
                // Through the ref too, or a pending event flush puts it back.
                sessionsRef.current = sessionsRef.current.map((s) =>
                  s.id === sessionId &&
                  !s.busy &&
                  !s.worktreeRemoved &&
                  s.worktreeCwd === worktreePath
                    ? detachSessionWorktree(s, s.cwd, worktreePath)
                    : s,
                );
                setSessions(sessionsRef.current);
              })
              .catch(() => undefined);
          }
          // Next tick: the flush above has rendered by then, so the banner
          // quotes the reply's final text rather than the previous batch.
          window.setTimeout(() => {
            const finished = sessionsRef.current.find(
              (s) => s.id === sessionId,
            );
            const visible = sessionId === activeSessionIdRef.current;
            // A habit's hidden run speaks through its Ante's chat instead.
            if (finished && !isHabitRun(sessionId))
              void announceSessionFinished(finished, visible, sessionsRef.current);
            // The model's first try can be missing or fail, which leaves the title cut from the prompt; the first
            // exchange is a better basis than a prompt that may have been "hi".
            if (finished && !isHabitRun(sessionId) && !isAnteSession(sessionId))
              void retitleFromExchange(finished, lastAssistantTextInTurn(finished), (message) =>
                generateHarnessTitle(finished.harness, {
                  sessionId,
                  cwd: sessionWorkCwd(finished),
                  message,
                  providerAccountId: finished.providerAccountId,
                }),
              )
                .then((generated) => {
                  if (!generated) return;
                  setSessions((prev) =>
                    prev.map((s) =>
                      s.id === sessionId && hasPromptTitle(s)
                        ? { ...s, title: formatSessionTitle(s.harness, generated.title) }
                        : s,
                    ),
                  );
                })
                .catch(() => undefined);
          }, 0);
          notifyReviewChanged(sessionId);
          notifyGitChanged();
          nudgeWorkspace(workCwd);
          nudgeWatchedFiles();
          window.setTimeout(() => nudgeWatchedFiles(), 150);
        }
      })()
        .catch((error: unknown) => {
          controlOutcome = {
            status: "failed",
            text: controlText,
            error: error instanceof Error ? error.message : String(error),
          };
          if (turnGen.current.get(sessionId) === gen) {
            enqueueHarnessEvent(sessionId, {
              type: "session.error",
              message: controlOutcome.error!,
            });
            flushHarnessEvents();
            setSessions((prev) =>
              prev.map((session) => {
                if (session.id !== sessionId) return session;
                const stopped = {
                  ...stopStreaming(session),
                  worktreePreparing: undefined,
                };
                return proposalId && proposalDraft
                  ? withOrchestrationProposal(
                      stopped,
                      proposalId,
                      completeOrchestrationProposal(
                        proposalDraft,
                        "",
                        controlOutcome.error,
                      ),
                    )
                  : stopped;
              }),
            );
          }
        })
        .finally(() => {
          // The turn is over: its grant ends with it (a newer turn has its own).
          if (turnGen.current.get(sessionId) === gen) {
            turnGrants.current.end(sessionId);
            reportTurnBoundary(sessionId, "end");
          }
          editedResend?.reject();
          if (editedResend) editedResends.finish(sessionId);
          options?.onSettled?.(
            turnGen.current.get(sessionId) !== gen
              ? { status: "cancelled", text: controlText }
              : controlOutcome,
          );
        });
      return true;
    },
    [
      applyProjectLocationChange,
      dismissNoticesForContinuedSession,
      enqueueHarnessEvent,
      flushHarnessEvents,
      launchedWithOutputAccess,
    ],
  );
  submitAfterProjectSyncRef.current = submitSession;
  // Interactive callers use the immediate result to clear their composer. The
  // queued-launch receiver uses submitSession to await the actual acceptance.
  const onSubmit = useCallback(
    (...args: Parameters<Submit>): boolean => {
      // Reject before async preparation can make the composer clear its draft.
      if (workspaceNavigation.isSwitching(args[0])) return false;
      // Explicit origin only: the caller states it (or delivers a queued message, which
      // keeps the origin it was queued with). Nothing defaults to desktop here; an
      // untagged call fails closed to phone inside submitSession.
      let reason = "This message could not be sent. Retry or edit it.";
      const tagged: SubmitOptions = {
        ...args[3],
        onRejected: (why, code) => {
          reason = why;
          args[3]?.onRejected?.(why, code);
        },
      };
      // The composer clears itself now, so what it sent is kept in the queue
      // until the turn has it, and stays there when it is refused late. A
      // submission that still has its own source (a queued row, a saved draft,
      // a card's button) keeps that. An edited message waits there too, but goes
      // back to the composer when it can.
      // A run beside the chat replaces nothing in it, and a remote chat keeps its own messages: nothing here would
      // take the message out again.
      const target = sessionsRef.current.find((session) => session.id === args[0]);
      const resend =
        !!tagged.resendEdited &&
        !tagged.parallel &&
        !(target && remoteProjectFor(target.cwd));
      const typed =
        !tagged.parallel &&
        !tagged.queuedMessageId &&
        !tagged.draftBlockId &&
        !resend &&
        !tagged.planBlockId &&
        !tagged.ciRepair &&
        !tagged.secondOpinion &&
        !tagged.orchestrationRetry &&
        !tagged.recovery;
      const waitingId = tagged.appRequestId ?? crypto.randomUUID();
      // As it is now: what the chat does while this waits changes nothing about it.
      const authority = target ? submissionAuthority(target, tagged) : { origin: tagged.origin };
      const row = (session: Session): QueuedMessage => ({
        id: waitingId,
        text: args[1],
        attachments: args[2] ?? [],
        noteCard: tagged.noteCard ?? (tagged.continues ? undefined : session.noteCard),
        handoffCard: tagged.handoffCard ?? (tagged.continues ? undefined : session.handoffCard),
        intent: target ? submissionIntent(target, tagged) : tagged.intent,
        ...(target && submissionDelegate(target, tagged) ? { delegate: submissionDelegate(target, tagged) } : {}),
        ...authority,
        ...(tagged.verbatim ? { verbatim: true } : {}),
        ...(tagged.continues ? { continues: true } : {}),
      });
      const taken = () => {
        endWaiting(waitingId);
        updateSessionState(sessionsRef, setSessions, (prev) =>
          prev.some((session) => withoutWaiting(session, waitingId) !== session)
            ? prev.map((session) => withoutWaiting(session, waitingId))
            : prev,
        );
        // Its project was closed meanwhile, and the chat with it: there it would still wait to be sent.
        const closed = loadedSessionCache.current.get(args[0]);
        if (closed && !sessionsRef.current.some((session) => session.id === args[0])) {
          const settled = withoutWaiting(closed, waitingId);
          if (settled === closed) return;
          loadedSessionCache.current.set(args[0], settled);
          void persistSession(settled);
        }
      };
      const hold = () => {
        if (!typed && !resend) return;
        endWaiting(waitingId);
        const next = sessionsRef.current.map((session) =>
          session.id === args[0]
            ? holdRejectedMessage(
                session,
                row(session),
                resend
                  ? "The edited message was not sent. Retry sends it as a new message in this chat."
                  : reason,
              )
            : session,
        );
        sessionsRef.current = next;
        setSessions(next);
      };
      let returned = false;
      let refused = false;
      const giveBack = (recovery: EditedResendRejection) => {
        if (refused) return;
        refused = true;
        // Before that the composer still has it, and is told by the answer.
        if (!returned) return;
        if (args[3]?.onResendRejected?.(recovery) === true) taken();
        else hold();
      };
      const refuse = () => (resend ? giveBack({ providerRewound: false }) : hold());
      const result = submitSession(
        args[0],
        args[1],
        args[2],
        typed ? { ...tagged, waitingId } : resend
          ? {
              ...tagged,
              waitingId,
              onResendRejected: giveBack,
              // However the turn ends, the message no longer stands in the way of others.
              onSettled: (outcome) => {
                if (!refused) taken();
                args[3]?.onSettled?.(outcome);
              },
            }
          : tagged,
      );
      returned = true;
      if (tagged.parallel) {
        // The original composer owns this run, including its item list and mode.
        // The ordinary chat queue cannot represent or retry a fleet launch.
        const outcome = Promise.resolve(result).then(
          (started) => started ? undefined : reason,
          (error) => fleetLaunchFailure("run", error),
        );
        if (tagged.onParallelLaunch) tagged.onParallelLaunch(outcome);
        else void outcome.then(problem => {
          if (problem) void message(problem, { title: "Ante Desktop", kind: "error" });
        });
        return result !== false;
      }
      if (refused || result === false) return false;
      if (resend || (typed && result !== true))
        updateSessionState(sessionsRef, setSessions, (prev) =>
          prev.map((session) => (session.id === args[0] ? addWaiting(session, row(session), resend) : session)),
        );
      if (result === true) return true;
      void result.then((accepted) => {
        if (!accepted) refuse();
        else if (typed) taken();
      }, refuse);
      return true;
    },
    [submitSession, persistSession],
  );
  // What the desktop UI's own controls (the composer, buttons) call: the owner's
  // gesture, so a desktop turn, unless it delivers a queued message.
  const onSubmitFromDesktopUi = useCallback(
    (...args: Parameters<Submit>): boolean => {
      const ending = chatHolds.refusal(args[0]);
      if (ending) {
        void message(ending, { title: "Ante Desktop", kind: "info" });
        return false;
      }
      return onSubmit(
        args[0],
        args[1],
        args[2],
        args[3]?.origin || args[3]?.queuedMessageId
          ? args[3]
          : { ...args[3], origin: "desktop" },
      );
    },
    [onSubmit],
  );

  // The hidden run and its visible approval can live across renders.
  const decideAnteBlockRef = useRef<
    (
      anteId: string,
      blockId: string,
      requestId: number,
      decided: "allow" | "deny" | "cancelled" | "staged" | "retry",
    ) => void
  >(() => {});
  /** Adds a block to an Ante's chat outside any turn, once no reply is streaming. */
  const appendToAnte = (
    anteId: string,
    block: Block,
    then?: (ante: Session) => void,
    attempt = 0,
  ) => {
    const ante = sessionsRef.current.find((session) => session.id === anteId);
    if (!ante) return;
    if (ante.busy && attempt < 120) {
      window.setTimeout(
        () => appendToAnte(anteId, block, then, attempt + 1),
        5_000,
      );
      return;
    }
    const next: Session = { ...ante, blocks: [...ante.blocks, block] };
    sessionsRef.current = sessionsRef.current.map((session) =>
      session.id === anteId ? next : session,
    );
    setSessions(sessionsRef.current);
    persistSession(next);
    then?.(next);
  };
  /** The full call behind a relayed approval, kept so a failed answer can show it again. */
  const relayedRequests = useRef(new Map<string, NonNullable<Block["approval"]>["request"]>());
  const decideAnteBlock: typeof decideAnteBlockRef.current = (anteId, blockId, requestId, decided) => {
    const approval = decided === "staged" ? undefined : decided === "retry" ? relayedApprovalCard(requestId, relayedRequests.current.get(blockId)) : { requestId, decided };
    if (approval && "decided" in approval) relayedRequests.current.delete(blockId);
    const decide = (session: Session) =>
      session.id === anteId
        ? {
            ...session,
            blocks: session.blocks.map((block) =>
              block.id === blockId && !block.approval?.decided
                ? { ...block, approval }
                : block,
            ),
          }
        : session;
    sessionsRef.current = sessionsRef.current.map(decide);
    setSessions(sessionsRef.current);
    persistSession(
      sessionsRef.current.find((session) => session.id === anteId),
    );
  };
  decideAnteBlockRef.current = decideAnteBlock;

  useAnteHabits({
    sessions: () => sessionsRef.current,
    open: async (id) => (await ensureOpenSession(id)) ?? undefined,
    add: (session) => {
      sessionsRef.current = [...sessionsRef.current, session];
      setSessions(sessionsRef.current);
    },
    run: (id, prompt) =>
      new Promise((resolve) => {
        void submitWithSettlement({
          // The owner's own habit: its prompt is the owner's (memory writes from the phone are approvals).
          submit: (onSettled) => submitSession(id, prompt, [], { onSettled, origin: "desktop" }),
          onSettled: resolve,
          rejectionMessage: "The habit's run could not start.",
        });
      }),
    remove: async (id) => {
      const open = await stopSessionForRemoval(id);
      if (open)
        await Promise.all(
          sessionChildHarnesses(open).map((harness) =>
            forgetHarnessSession(harness, id),
          ),
        );
      await deleteSession(id, []);
      sessionsRef.current = sessionsRef.current.filter(
        (session) => session.id !== id,
      );
      setSessions(sessionsRef.current);
    },
    post: (anteId, habit, text, name, artifacts, launches) =>
      appendToAnte(
        anteId,
        {
          id: crypto.randomUUID(),
          role: "assistant",
          text,
          anteHabit: { id: habit.id, name: habit.name, at: Date.now() },
          ...(artifacts?.length ? { artifactCards: artifacts } : {}),
          ...(launches?.length ? { anteSpawnedSessions: launches } : {}),
        },
        (posted) => {
          anteReplies.noteReply(anteId);
          void announceSessionFinished(
            { ...posted, title: name },
            anteId === activeSessionIdRef.current,
          );
        },
      ),
    // The chat shows it like any approval, and the usual approval banner
    // fires for the Ante; the answer is routed back in onApproval.
    askApproval: (anteId, habit, runId, block) => {
      const blockId = crypto.randomUUID();
      const requestId = relayApproval({
        anteId,
        runId,
        requestId: block.approval!.requestId,
        blockId,
      });
      const { request } = block.approval!;
      relayedRequests.current.set(blockId, request);
      appendToAnte(anteId, {
        id: blockId,
        role: "approval",
        text: block.text,
        ...(block.tool ? { tool: block.tool } : {}),
        approval: relayedApprovalCard(requestId, request),
        anteHabit: { id: habit.id, name: habit.name, at: Date.now() },
      });
    },
    endApprovals: (runId) => {
      for (const relay of dropRelays(runId))
        decideAnteBlock(relay.anteId, relay.blockId, relay.id, "cancelled");
    },
  });

  const automationSessionReservations = useRef(new Set<string>());
  const automationRecoveryRef = useRef<Promise<void> | null>(null);
  const automationRecoveryCutoffRef = useRef(Date.now());

  const openAppViewRef = useRef<(view: AppView, options?: { coin?: string }) => void>(() => undefined);
  const launchAutomationRef = useRef<
    (automation: Automation, run: AutomationRun, reveal?: boolean) => Promise<unknown>
  >(async () => undefined);
  const launchAutomation = useCallback(
    async (
      automation: Automation,
      run: AutomationRun,
      reveal = false,
      prompt = run.prompt ?? automation.prompt,
      sourceWorkItem?: LinkedWorkItem,
    ) => {
      let reservationId: string | undefined;
      let releaseAfterSettle = false;
      const releaseReservation = () => {
        if (!reservationId) return;
        automationSessionReservations.current.delete(reservationId);
        reservationId = undefined;
      };
      try {
        if (isRetiredHarness(automation.harness))
          throw new Error(`${retiredNotice(automation.harness)} Choose another agent for this automation.`);
        const eventRun = run.trigger === "event";
        const linkedWorkItem =
          sourceWorkItem ?? linkedWorkItemFromAutomationEvent(run);
        let session =
          automation.reuseSession && automation.lastSessionId
            ? sessionsRef.current.find(
                (entry) =>
                  entry.id === automation.lastSessionId &&
                  entry.harness === automation.harness &&
                  !entry.busy &&
                  !entry.worktreeRemoved &&
                  !automationSessionReservations.current.has(entry.id) &&
                  (automation.workspaceMode === "current"
                    ? entry.workspaceMode !== "worktree" &&
                      !entry.worktreeCwd &&
                      pathKey(entry.cwd) === pathKey(automation.cwd)
                    : automation.workspaceMode === "existing"
                      ? pathKey(sessionWorkCwd(entry)) ===
                        pathKey(automation.worktreeCwd ?? "")
                      : false),
              )
            : undefined;

        if (!session) {
          session = {
            ...newSession(
              automation.harness,
              automation.cwd,
              automation.model,
              automation.runtimeMode,
              automation.modelSettings,
            ),
            title: eventRun
              ? HARNESS_LABEL[automation.harness]
              : formatSessionTitle(automation.harness, automation.name),
            automationId: automation.id,
            ...(linkedWorkItem ? { linkedWorkItem } : {}),
            ...(automation.workspaceMode === "worktree"
              ? { workspaceMode: "worktree" as const, worktreeBase: "HEAD" }
              : automation.workspaceMode === "existing" &&
                  automation.worktreeCwd
                ? { worktreeCwd: automation.worktreeCwd }
                : {}),
          };
          const nextSessions = [...sessionsRef.current, session];
          sessionsRef.current = nextSessions;
          setSessions(nextSessions);
          const tab = newTab(session.id);
          appendTab(tab, automation.cwd);
          if (reveal) {
            setActiveTabId(tab.id);
            setComposerFocused(false);
          }
        } else {
          const stamped = {
            ...session,
            automationId: automation.id,
            model: automation.model,
            modelSettings: automation.modelSettings ?? {},
            runtimeMode: automation.runtimeMode,
            ...(linkedWorkItem ? { linkedWorkItem } : {}),
          };
          session = stamped;
          const nextSessions = sessionsRef.current.map((entry) =>
            entry.id === stamped.id ? stamped : entry,
          );
          sessionsRef.current = nextSessions;
          setSessions(nextSessions);
          if (reveal) {
            focusOpenSession(session.id);
          }
        }

        reservationId = session.id;
        automationSessionReservations.current.add(session.id);

        if (automation.sessionFolderId && looksLikeProject(automation.cwd)) {
          saveSessionFolders(
            automation.cwd,
            placeSessionInFolder(
              loadSessionFolders(automation.cwd),
              session.id,
              { kind: "existing", folderId: automation.sessionFolderId },
            ),
          );
        }

        if (reveal) {
          setSearchViewOpen(false);
          setInboxViewOpen(false);
          setNotesViewOpen(false);
          setAutomationsViewOpen(false);
          setMarketsViewOpen(false);
          setSidebarTab("sessions", session.cwd);
        }

        await updateAutomationRun(run.id, "running", {
          sessionId: session.id,
        });
        // From here the settlement callback owns reservation cleanup, including
        // a rejected submission that never starts an agent turn.
        releaseAfterSettle = true;
        await submitWithSettlement({
          submit: (onSettled) =>
            // An automation the owner configured and enabled.
            submitSession(session.id, prompt, [], {
              refreshTitle: eventRun,
              onSettled,
              origin: "desktop",
            }),
          rejectionMessage:
            "The selected agent session could not start this run.",
          onSettled: (outcome) => {
            const status =
              outcome.status === "completed"
                ? "succeeded"
                : outcome.status === "cancelled"
                  ? "cancelled"
                  : "failed";
            void updateAutomationRun(run.id, status, {
              sessionId: session.id,
              ...(outcome.error ? { error: outcome.error } : {}),
            })
              .catch(() => undefined)
              .finally(releaseReservation);
          },
        });
      } catch (reason: unknown) {
        await updateAutomationRun(run.id, "failed", {
          error: reason instanceof Error ? reason.message : String(reason),
        }).catch(() => undefined);
        throw reason;
      } finally {
        if (!releaseAfterSettle) releaseReservation();
      }
    },
    [appendTab, focusOpenSession, submitSession],
  );
  launchAutomationRef.current = launchAutomation;

  const queueAnteSessionCompletion = useCallback(
    async (
      anteId: string,
      message: QueuedMessage,
      current: () => QueuedMessage | undefined = () => message,
    ) => {
      if (!isAnteSession(anteId) || chatHolds.removing.has(anteId))
        return;
      if (!(await ensureOpenSession(anteId))) {
        const latest = current();
        if (latest) await forwardAnteReport(anteId, latest);
        return;
      }
      if (chatHolds.removing.has(anteId)) return;
      setSessions((previous) => {
        const latest = current();
        return latest
          ? previous.map((session) =>
              session.id === anteId
                ? enqueueAnteSessionCompletion(session, latest)
                : session,
            )
          : previous;
      });
    },
    [ensureOpenSession],
  );
  const queueAnteSessionCompletionRef = useRef(queueAnteSessionCompletion);
  queueAnteSessionCompletionRef.current = queueAnteSessionCompletion;
  // A report on work this Ante started, from the window that watched it.
  useEffect(() => {
    const listening = getCurrentWindow().listen<ForwardedAnteReport>(
      ANTE_REPORT_EVENT,
      ({ payload }) => {
        if (sessionsRef.current.some((session) => session.id === payload.anteId))
          void queueAnteSessionCompletionRef.current(payload.anteId, payload.message);
      },
    );
    return () => {
      void listening.then((unlisten) => unlisten());
    };
  }, []);
  const anteCompletionBatches = useRef<AnteSessionCompletionBatches | null>(
    null,
  );
  if (!anteCompletionBatches.current) {
    anteCompletionBatches.current = new AnteSessionCompletionBatches(
      (anteId, message, current) =>
        queueAnteSessionCompletionRef.current(anteId, message, current),
    );
  }
  useEffect(() => {
    anteCompletionBatches.current!.closeInactive(({ anteId, turn }) => {
      const ante = sessionsRef.current.find((session) => session.id === anteId);
      return !!ante?.busy && turnGen.current.get(anteId) === turn;
    });
  }, [sessions]);

  const launchQuickSession = useCallback(
    (
      launch: QuickLaunch,
      deliveryId: string,
      placement?: AppSessionPlacement,
      onSettled?: (outcome: ControlOutcome) => void,
      openTab?: boolean,
      /** Who launched it; none counts as phone. Desktop UI callers say "desktop". */
      origin?: InputOrigin,
      /** The mode the phone showed for the turn that launched it. */
      shownMode?: RuntimeMode,
    ) =>
      acceptQuickLaunch(
        launch,
        deliveryId,
        {
          getSessions: () => sessionsRef.current,
          updateSessions: (update) => {
            sessionsRef.current = update(sessionsRef.current);
            // Compose with submission's queued transcript updates.
            setSessions(update);
          },
          appendTab,
          placeSession: (sessionId, target, cwd) => {
            const anchor = sessionsRef.current.find(
              (session) => session.id === target.besideSessionId,
            );
            const tab = tabsRef.current.find((entry) =>
              leafIds(entry.layout).includes(target.besideSessionId),
            );
            if (!anchor || !sameProjectPath(anchor.cwd, cwd) || !tab)
              throw new Error(
                "The target session must be open in this project",
              );
            const nextTabs = tabsRef.current.map((entry) =>
              entry.id === tab.id
                ? {
                    ...entry,
                    layout: splitPane(
                      entry.layout,
                      target.besideSessionId,
                      target.direction,
                      sessionId,
                    ),
                    focusedId: launch.reveal ? sessionId : entry.focusedId,
                    diffFocused: launch.reveal ? false : entry.diffFocused,
                  }
                : entry,
            );
            tabsRef.current = nextTabs;
            setTabs(nextTabs);
            return tab.id;
          },
          setProjectCwd,
          setRecents,
          revealTab: (id, cwd) => {
            setActiveTabId(id);
            setComposerFocused(false);
            setSearchViewOpen(false);
            setInboxViewOpen(false);
            setNotesViewOpen(false);
            setAutomationsViewOpen(false);
            setMarketsViewOpen(false);
            setSidebarTab("sessions", cwd);
          },
          submit: (id, text, attachments, options) =>
            onSettled
              ? submitWithSettlement({
                  submit: (settle) =>
                    submitSession(id, text, attachments, {
                      ...options,
                      ...(launch.verbatim ? { verbatim: true } : {}),
                      appRequestId: deliveryId,
                      onSettled: settle,
                      ...(origin ? { origin } : {}),
                      shownMode,
                    }),
                  onSettled,
                  rejectionMessage: "The monitored session could not start.",
                })
              : submitSession(id, text, attachments, {
                  ...options,
                  ...(launch.verbatim ? { verbatim: true } : {}),
                  ...(origin ? { origin } : {}),
                  shownMode,
                }),
          saveDraft: (id, prompt, attachments, requestId) =>
            flushSync(() => onSaveDraft(id, prompt, attachments, { intent: launch.intent }, requestId, launch.verbatim)),
        },
        placement,
        openTab,
      ),
    [appendTab, submitSession, onSaveDraft],
  );
  // The owner's own quick composer: a desktop UI action.
  useQuickComposerLaunches((launch, deliveryId) =>
    launchQuickSession(launch, deliveryId, undefined, undefined, undefined, "desktop"),
  );
  // G-6: plugin catalog source + sessions for plugin prompt schedules.
  usePluginRuntime((scheduled) => {
    const cwd = scheduled.cwd ?? projectCwd;
    if (!cwd) return;
    void Promise.resolve(
      launchQuickSession(
        { prompt: scheduled.prompt, cwd, harness: "ante", reveal: false },
        `plugin-${scheduled.pluginId}-${Date.now()}`,
        undefined,
        undefined,
        undefined,
        // A plugin the owner trusted and scheduled (plugin trust is desktop-only).
        "desktop",
      ),
    ).catch(() => undefined);
  }, true, projectCwd);
  const launchQuickSessionRef = useRef(launchQuickSession);
  launchQuickSessionRef.current = launchQuickSession;
  const submitSessionRef = useRef<AwaitedSubmit>(async () => false);
  submitSessionRef.current = async (...args) => submitSession(...args);
  const saveDraftRef = useRef(onSaveDraft);
  saveDraftRef.current = onSaveDraft;
  const ensureOpenSessionRef = useRef(ensureOpenSession);
  ensureOpenSessionRef.current = ensureOpenSession;

  useMobileWorkspace({
    sessions,
    defaultRuntimeMode: sessionDefaults?.runtimeMode,
    turnGrants: turnGrants.current,
    isRemote: isRemoteProjectPath,
    commandEvidence: (target, method, sessionIds) =>
      commandEvidence(target, method, sessionIds, async (id) =>
        sessionsRef.current.find((current) => current.id === id) ?? (await getSession(id).catch(() => null))),
    // A getter: the handler reads App state when a command arrives, as the inline handler did.
    command: createPhoneCommandHandler(() => ({
      continueSessionFromSaved,
      ensureOpenSessionRef,
      mobileUsageActions,
      mobileUsagePending,
      onModelChange,
      onModelSettingsChange,
      onQuestionInteraction,
      onQuestionReply,
      onRemoveHistorySession,
      renameSession,
      onRuntimeModeChange,
      onStop,
      sessionDefaults,
      sessionsRef,
      setSessions,
      submitSessionRef,
      turnGrants,
    })),
  });

  const appReceipts = useRef(createAppReceipts());
  const appReplayRef = useRef<
    | ((
        payload: {
          namespace: string;
          sessionId: string;
          requestId: string;
          action: string;
          input: Record<string, unknown>;
        },
        approved?: ApprovedRun,
      ) => Promise<unknown>)
    | null
  >(null);

  const ensureAutomationRecovery = useCallback(() => {
    if (!automationRecoveryRef.current) {
      const recovery = (async () => {
        const pending = await recoverAutomationRuns(
          automationRecoveryCutoffRef.current,
        );
        for (const item of pending) {
          await launchAutomation(
            item.automation,
            item.run,
            false,
            item.run.prompt ?? item.automation.prompt,
          ).catch(() => undefined);
        }
      })();
      automationRecoveryRef.current = recovery.catch((error: unknown) => {
        automationRecoveryRef.current = null;
        throw error;
      });
    }
    return automationRecoveryRef.current;
  }, [launchAutomation]);

  useEffect(() => {
    let disposed = false;
    let evaluating = false;
    const evaluate = async () => {
      if (disposed || evaluating) return;
      evaluating = true;
      try {
        await ensureAutomationRecovery();
        const due = await claimDueAutomations();
        for (const item of due) {
          if (disposed) break;
          void launchAutomation(item.automation, item.run).catch(
            () => undefined,
          );
        }
      } catch {
        // Scheduling retries on the next tick; individual claimed runs record
        // launch failures in launchAutomation.
      } finally {
        evaluating = false;
      }
    };
    void evaluate();
    const timer = window.setInterval(() => void evaluate(), 30_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void evaluate();
    };
    document.addEventListener("visibilitychange", onVisible);
    // F-8: the Rust scheduler wakes us when an automation is due, even when
    // timers are throttled in a hidden or just-opened window.
    let unlistenWake: (() => void) | undefined;
    void listen("ante-desktop:schedule-wake", () => void evaluate())
      .then((stop) => {
        if (disposed) stop();
        else unlistenWake = stop;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      unlistenWake?.();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ensureAutomationRecovery, launchAutomation]);

  const onInboxAppeared = useCallback(
    (items: Parameters<typeof claimInboxAutomationRuns>[0]) => {
      void ensureAutomationRecovery()
        .then(() => claimInboxAutomationRuns(items))
        .then((due) => {
          for (const item of due) {
            void launchAutomation(
              item.automation,
              item.run,
              false,
              item.prompt,
              item.linkedWorkItem,
            ).catch(() => undefined);
          }
        })
        .catch(() => undefined);
    },
    [ensureAutomationRecovery, launchAutomation],
  );

  const onUpdatePlan = useCallback(
    (sessionId: string, blockId: string, text: string) => {
      setSessions((prev) =>
        prev.map((session) => {
          if (remoteProjectFor(session.cwd)) return session;
          if (session.id !== sessionId || session.busy) return session;
          return {
            ...session,
            blocks: session.blocks.map((block) => {
              if (
                block.id !== blockId ||
                block.role !== "plan" ||
                block.plan?.status === "streaming" ||
                block.plan?.status === "building" ||
                block.plan?.status === "built"
              ) {
                return block;
              }
              const originalText = block.plan?.originalText ?? block.text;
              return {
                ...block,
                text,
                plan: {
                  ...(block.plan ?? { status: "ready" as const }),
                  status: "ready" as const,
                  originalText,
                  edited: text !== originalText,
                },
              };
            }),
          };
        }),
      );
    },
    [],
  );

  const onBuildPlan = useCallback(
    (sessionId: string, blockId: string, target?: PlanBuildTarget) => {
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      if (session && remoteProjectFor(session.cwd)) {
        buildRemotePlan(sessionId, blockId, target);
        return;
      }
      const block = session?.blocks.find((entry) => entry.id === blockId);
      if (
        !session ||
        session.busy ||
        block?.role !== "plan" ||
        !!block.orchestration ||
        !block.text.trim() ||
        block.plan?.status === "streaming" ||
        block.plan?.status === "building" ||
        block.plan?.status === "built"
      ) {
        return;
      }
      if (parallelController.isReadOnlySession(sessionId)) {
        enqueueHarnessEvent(sessionId, { type: "status", text: READ_ONLY_COUNCIL });
        flushHarnessEvents();
        return;
      }
      if (target && session.modelSettings) {
        saveLastModelSettings(session.modelSettings, "fill");
      }
      onSubmit(sessionId, "Build approved plan", [], {
        origin: "desktop",
        intent: "build",
        planBlockId: blockId,
        buildTarget: target,
      });
    },
    [onSubmit],
  );

  useEffect(() => {
    const timers: number[] = [];
    const scheduled = new Set<string>();
    for (const session of sessions) {
      const queued = session.queuedMessages ?? [];
      if (queued.length === 0) continue;
      if (refusedReason(session.id, session.busy)) continue;

      if (!session.busy && session.queueStatus === "resuming") {
        // Its Continue still waits for a look at the project. The queue comes after that turn.
        if (isWaiting(session)) continue;
        setSessions((prev) =>
          prev.map((entry) =>
            entry.id === session.id
              ? { ...entry, queueStatus: "active" }
              : entry,
          ),
        );
        continue;
      }
      if (
        !(
          canDispatchQueuedHead(session) ||
          (anteForSession(session.id) &&
            canSteerQueuedHead(session) &&
            previewSteering(session.harness) &&
            canSteerHarness(session.harness) &&
            !consumeOperatorCommand(queuedHead(session)?.text ?? "").matched)
        ) ||
        queueDispatchingRef.current.has(session.id)
      ) {
        continue;
      }

      const next = queuedHead(session);
      if (!next) continue;
      queueDispatchingRef.current.add(session.id);
      scheduled.add(session.id);
      timers.push(
        window.setTimeout(async () => {
          scheduled.delete(session.id);
          const latest = sessionsRef.current.find(
            (entry) => entry.id === session.id,
          );
          const head = latest && queuedHead(latest);
          if (
            !latest ||
            !head ||
            head.id !== next.id ||
            !(
              canDispatchQueuedHead(latest) ||
              (anteForSession(latest.id) &&
                canSteerQueuedHead(latest) &&
                previewSteering(latest.harness) &&
                canSteerHarness(latest.harness) &&
                !consumeOperatorCommand(head.text).matched)
            )
          ) {
            queueDispatchingRef.current.delete(session.id);
            return;
          }
          const steering = latest.busy;
          if (steering)
            setSessions((prev) =>
              prev.map((entry) =>
                entry.id === session.id
                  ? { ...entry, sendingQueuedMessageId: head.id }
                  : entry,
              ),
            );
          try {
            const accepted = await submitSession(
              session.id,
              head.text,
              head.attachments,
              {
                queuedMessageId: head.id,
                followUpBehavior: steering ? "steer" : undefined,
                noteCard: head.noteCard,
                handoffCard: head.handoffCard,
                intent: head.intent,
                verbatim: head.verbatim,
                ...(head.anteSessionCompletion
                  ? {
                      anteSessionCompletion: head.anteSessionCompletion,
                      appRequestId: head.id,
                    }
                  : {}),
              },
            );
            // A preflight rejection must not repeatedly retry or hide the message.
            if (!accepted && anteForSession(session.id)) {
              const current = sessionsRef.current.find(
                (entry) => entry.id === session.id,
              );
              if (
                current &&
                (steering
                  ? canSteerQueuedHead(current)
                  : canDispatchQueuedHead(current)) &&
                queuedHead(current) === head
              ) {
                setSessions((prev) =>
                  prev.map((entry) =>
                    entry.id === session.id
                      ? {
                          ...entry,
                          queueStatus: "paused",
                          queuedMessages: entry.queuedMessages?.map(
                            (message) =>
                              message.id === head.id
                                ? {
                                    ...message,
                                    error:
                                      "Delivery is unavailable. Retry when the agent is ready.",
                                  }
                                : message,
                          ),
                        }
                      : entry,
                  ),
                );
              }
            }
            // Edited while it was on its way: it waits with its new text, so look again.
            const after = sessionsRef.current.find((entry) => entry.id === session.id);
            const edited = !accepted && (after && queuedHead(after)?.text) !== head.text;
            if (accepted || steering || edited)
              setQueueDispatchVersion((value) => value + 1);
          } catch (error) {
            setSessions((prev) =>
              prev.map((entry) =>
                entry.id === session.id
                  ? {
                      ...entry,
                      queueStatus: "paused",
                      queuedMessages: entry.queuedMessages?.map((message) =>
                        message.id === head.id
                          ? {
                              ...message,
                              error:
                                error instanceof Error
                                  ? error.message
                                  : String(error),
                            }
                          : message,
                      ),
                    }
                  : entry,
              ),
            );
          } finally {
            queueDispatchingRef.current.delete(session.id);
            if (steering)
              setSessions((prev) =>
                prev.map((entry) =>
                  entry.id === session.id
                    ? { ...entry, sendingQueuedMessageId: undefined }
                    : entry,
                ),
              );
          }
        }, 0),
      );
    }
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      for (const id of scheduled) queueDispatchingRef.current.delete(id);
    };
  }, [submitSession, sessions, queueDispatchVersion]);

  const onDeleteQueuedMessage = useCallback(
    (sessionId: string, messageId: string) => {
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? dequeueQueuedMessage(session, messageId)
            : session,
        ),
      );
    },
    [],
  );

  const onQueuedMessageEditingChange = useCallback(
    (sessionId: string, messageId?: string, text?: string) => {
      setSessions((prev) => prev.map((session) => (session.id === sessionId ? withOpenEdit(session, messageId, text) : session)));
    },
    [],
  );

  const onEditQueuedMessage = useCallback(
    (sessionId: string, messageId: string, text: string, unfinished?: true): boolean => {
      if (unfinished) {
        const now = sessionsRef.current.find((session) => session.id === sessionId);
        if (!now) return false;
        if (holdOpenEdit(now, messageId, text) === now) return true;
        setSessions((prev) => prev.map((session) => (session.id === sessionId ? holdOpenEdit(session, messageId, text) : session)));
        // The phone shows it too, where the queue itself is not seen.
        enqueueHarnessEvent(sessionId, {
          type: "status",
          text: "A waiting message was still being edited when its pane was closed, so the waiting messages are paused. Check it in Ante Desktop, then choose Resume.",
        });
        flushHarnessEvents();
        return true;
      }
      const ending = chatHolds.refusal(sessionId);
      if (ending) {
        void message(ending, { title: "Ante Desktop", kind: "info" });
        return false;
      }
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                queuedMessages: session.queuedMessages?.map((message) =>
                  message.id === messageId
                    ? editedQueuedMessage(message, text)
                    : message,
                ),
                editingQueuedMessageId: undefined,
              }
            : session,
        ),
      );
      return true;
    },
    [],
  );

  const onSteerQueuedMessage = useCallback(
    (sessionId: string, messageId: string) => {
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      const message = session
        ? queuedMessageForSubmit(session, messageId, "steer")
        : undefined;
      if (!session || !message) return;
      if (message.intent === "orchestrate" && session.busy) {
        enqueueHarnessEvent(sessionId, {
          type: "status",
          text: "Delegate planning will start after the current turn finishes.",
        });
        flushHarnessEvents();
        return;
      }
      const later =
        !session.busy
          ? undefined
          : message.intent === "plan"
            ? "A plan starts after the current turn finishes."
            : anteForSession(sessionId) && queuedHead(session)?.id !== messageId
              ? "The messages before this one are sent first."
              : undefined;
      if (later) {
        enqueueHarnessEvent(sessionId, { type: "status", text: later });
        flushHarnessEvents();
        return;
      }
      onSubmit(sessionId, message.text, message.attachments, {
        followUpBehavior: "steer",
        queuedMessageId: message.id,
        noteCard: message.noteCard,
        handoffCard: message.handoffCard,
        intent: message.intent,
        verbatim: message.verbatim,
      });
    },
    [onSubmit, enqueueHarnessEvent, flushHarnessEvents],
  );

  /** Whether a message goes out without what nobody can restore. Asked each time; what is whole needs no question. */
  const sendsWithoutMissing = useCallback(
    async (resend: Pick<Resend, "missing"> | undefined) =>
      !resend?.missing ||
      ask(`${missingText(resend.missing)}\n\nSend it without that?`, { title: "Ante Desktop", kind: "warning", okLabel: "Send without it" }).catch(() => false),
    [],
  );

  /** Retry after the harness died mid-turn: re-send the interrupted prompt once. */
  const onRetryInterrupted = useCallback(
    async (sessionId: string) => {
      const offered = sessionsRef.current.find((entry) => entry.id === sessionId);
      if (!offered || offered.busy) return;
      const asked = interruptedRetryPrompt(offered);
      if (!asked || (asked.missing && !(await sendsWithoutMissing(asked)))) return;
      // The question can stay open for long.
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      if (!session || session.busy) return;
      const retry = interruptedRetryPrompt(session);
      if (retry?.noticeId !== asked.noticeId) return;
      appLog("harness.retry", { session: sessionId });
      // Consume the notice only when the retry commits, never on rejection.
      const { noticeId: _, missing: __, text, attachments, ...sent } = retry;
      onSubmit(sessionId, text, attachments, {
        ...sent,
        recovery: "interrupted",
        origin: resumeOrigin(session, false, turnGrants.current),
        onRejected: (reason) => {
          enqueueHarnessEvent(sessionId, { type: "response.failed", message: reason });
          flushHarnessEvents();
        },
      });
    },
    [onSubmit, enqueueHarnessEvent, flushHarnessEvents, sendsWithoutMissing],
  );

  /**
   * "Continue in a new session with the saved conversation": the provider could
   * not resume its old session, so start a new runtime session seeded with the
   * conversation saved here and re-send the last prompt. Never presented as the
   * old session resuming (continueFromSaved.ts).
   */
  const continueSessionFromSaved = useCallback(
    async (
      sessionId: string,
      prompt?: { text: string; attachments: Attachment[]; appRequestId?: string; verbatim?: boolean },
      /** The phone command that asked, so its retry of the last prompt is the phone's. */
      phoneCommandId?: string,
      shownMode?: RuntimeMode,
    ): Promise<boolean> => {
      const session = sessionsRef.current.find((entry) => entry.id === sessionId);
      if (!session || !canContinueFromSaved(session) || refusedReason(sessionId)) return false;
      const missing = prompt ? undefined : continueFromSaved(session)?.retry?.missing;
      if (missing && phoneCommandId) {
        // Nobody at the desktop to ask, and the phone has no such question.
        enqueueHarnessEvent(sessionId, { type: "response.failed", message: `${missingText(missing)} Nothing was sent. Continue on the Mac, or write the message again.` });
        flushHarnessEvents();
        return false;
      }
      if (missing && !(await sendsWithoutMissing({ missing }))) return false;
      appLog("harness.continue_from_saved", { session: sessionId });
      await forgetHarnessSession(session.harness, sessionId).catch(() => undefined);
      // The owner may have queued another message while the provider closed.
      const latest = sessionsRef.current.find((entry) => entry.id === sessionId);
      if (!latest || latest.harness !== session.harness) return false;
      const next = continueFromSaved(latest);
      // Another turn failed while the question was open: that one was not asked about.
      if (missing && next?.retry?.missing?.join() !== missing.join()) return false;
      if (!next) return false;
      updateSessionState(sessionsRef, setSessions, (prev) =>
        prev.map((entry) => (entry.id === sessionId ? next.session : entry)),
      );
      const send = prompt ?? next.retry;
      if (!send) return true;
      const appRequestId = prompt?.appRequestId ?? phoneCommandId;
      const { text: _, attachments: __, missing: ___, ...sent }: Resend = prompt ? { ...prompt, intent: "default", noteCard: undefined, handoffCard: undefined } : (next.retry as Resend);
      return await submitSessionRef.current(sessionId, send.text, send.attachments, {
        ...sent,
        origin: phoneCommandId ? "phone" : resumeOrigin(latest, false, turnGrants.current),
        recovery: "saved",
        shownMode: savedShownMode(latest, shownMode, !!prompt),
        onRejected: (reason) => {
          enqueueHarnessEvent(sessionId, { type: "response.failed", message: reason });
          flushHarnessEvents();
        },
        ...(appRequestId ? { appRequestId } : {}),
        // The project is gone: said in the chat already, and nothing was sent.
      }).catch(() => false);
    },
    [enqueueHarnessEvent, flushHarnessEvents, sendsWithoutMissing],
  );
  const onContinueFromSaved = useCallback(
    (sessionId: string) => void continueSessionFromSaved(sessionId),
    [continueSessionFromSaved],
  );

  const onResumeQueue = useCallback(
    (sessionId: string) => {
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      if (session?.busy && !anteForSession(sessionId) && session.queuedMessages?.some((message) => message.unfinished)) {
        // The turn that runs is not the reason for the pause. They go out after it.
        setSessions((prev) =>
          prev.map((entry) => (entry.id === sessionId ? { ...entry, queueStatus: "active", queuedMessages: resumedQueue(entry) } : entry)),
        );
        return;
      }
      if (
        !session ||
        (session.busy && !anteForSession(sessionId)) ||
        session.queueStatus !== "paused" ||
        !session.queuedMessages?.length
      ) {
        return;
      }
      if (anteForSession(sessionId)) {
        setSessions((prev) =>
          prev.map((entry) =>
            entry.id === sessionId
              ? entry.usageLimit
                ? resumeAnteUsageLimit({ ...entry, queuedMessages: resumedQueue(entry) }, resumeOrigin(entry, false, turnGrants.current) === "phone", undefined, true)
                : {
                    ...entry,
                    queueStatus: "active",
                    queuePauseReason: undefined,
                    queuedMessages: resumedQueue(entry),
                  }
              : entry,
          ),
        );
        return;
      }
      const continues = resumesTurn(session);
      setSessions((prev) =>
        prev.map((entry) =>
          entry.id === sessionId
            ? {
                ...entry,
                // Without a turn that was cut short there is nothing to continue: the first message is sent.
                queueStatus: continues ? "resuming" : "active",
                queuedMessages: resumedQueue(entry),
              }
            : entry,
        ),
      );
      if (!continues) return;
      const sent = onSubmit(sessionId, CONTINUE_PROMPT, [], {
        followUpBehavior: "steer",
        continues: true,
        origin: resumeOrigin(session, false, turnGrants.current),
      });
      if (sent) return;
      // Refused at once. The queue comes after that turn, so it goes on waiting.
      setSessions((prev) =>
        prev.map((entry) =>
          entry.id === sessionId && entry.queueStatus === "resuming"
            ? { ...entry, queueStatus: "paused", queuedMessages: session.queuedMessages }
            : entry,
        ),
      );
    },
    [onSubmit],
  );

  const onUsageLimitDismiss = useCallback((sessionId: string) => {
    updateSessionState(sessionsRef, setSessions, (prev) =>
      prev.map((session) =>
        session.id === sessionId && session.usageLimit
          ? { ...session, usageLimit: undefined }
          : session,
      ),
    );
  }, []);

  const onUsageLimitResumeAtReset = useCallback(
    (sessionId: string, enabled: boolean, phoneTriggered = false, commandId?: string) => {
      updateSessionState(sessionsRef, setSessions, (prev) =>
        prev.map((session) =>
          session.id === sessionId && session.usageLimit
            ? {
                ...session,
                usageLimit: {
                  ...session.usageLimit,
                  resumeAtReset: enabled,
                  // A resume the phone scheduled stays the phone's when it fires.
                  resumeOrigin: enabled && phoneTriggered ? "phone" : undefined,
                  resumeCommandId: enabled && phoneTriggered ? commandId : undefined,
                },
              }
            : session,
        ),
      );
    },
    [],
  );

  const onUsageLimitResume = useCallback(
    async (sessionId: string, phoneTriggered = false, commandId?: string): Promise<boolean> => {
      const session = sessionsRef.current.find((entry) => entry.id === sessionId);
      if (!session?.usageLimit || session.busy) return false;
      // The continue turn is phone-origin when the phone asked, or the stopped turn was (N3).
      const origin = resumeOrigin(session, phoneTriggered, turnGrants.current);
      // A phone may continue its own work, not release another queued turn. One it scheduled is
      // held back by `usageLimitResumeDue`; the owner's own Resume here always goes ahead.
      if (phoneTriggered && session.queuedMessages?.length) return false;
      const appRequestId = commandId ?? session.usageLimit.resumeCommandId;
      if (isAnteSession(sessionId)) {
        updateSessionState(sessionsRef, setSessions, (prev) =>
          prev.map((entry) => entry.id === sessionId ? resumeAnteUsageLimit(entry, origin === "phone", appRequestId, !phoneTriggered) : entry),
        );
        return true;
      }
      onUsageLimitDismiss(sessionId);
      try {
        if (await submitSession(sessionId, CONTINUE_PROMPT, [], { origin: origin, appRequestId, continues: true })) return true;
      } catch { /* The submission path reports its desktop error. */ }
      // A rejected continuation previously cleared the limit entirely. Keep
      // that one-attempt scheduler behavior, but retain a manual retry notice.
      updateSessionState(sessionsRef, setSessions, (prev) => prev.map((entry) =>
        entry.id === sessionId && !entry.busy && !entry.usageLimit
          ? { ...entry, usageLimit: { ...session.usageLimit!, resumeAtReset: false, resumeCommandId: undefined } } : entry));
      return false;
    },
    [submitSession, onUsageLimitDismiss],
  );

  mobileUsageActions.current = { resume: onUsageLimitResume, automatic: onUsageLimitResumeAtReset };

  const usageLimitSwitching = useRef(new Set<string>());
  const onUsageLimitAccountChange = useCallback(
    async (sessionId: string, accountId: string) => {
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      if (
        !session?.usageLimit ||
        session.busy ||
        !supportsProviderAccounts(session.harness) ||
        !providerAccountExists(session.harness, accountId) ||
        sameProviderAccountId(session.providerAccountId, accountId) ||
        usageLimitSwitching.current.has(sessionId)
      )
        return;
      const ante = isAnteSession(sessionId);
      // Copy the native transcript so the other account resumes the very same
      // provider session. Ante Codex threads live in a private store instead.
      let carried = false;
      if (
        session.providerSessionId &&
        (session.harness === "claude" ||
          (session.harness === "codex" && !ante))
      ) {
        usageLimitSwitching.current.add(sessionId);
        try {
          await transferHarnessSessionAccount({
            harness: session.harness,
            threadId: sessionId,
            providerSessionId: session.providerSessionId,
            cwd: sessionWorkCwd(session),
            fromAccountId: session.providerAccountId,
            toAccountId: accountId,
            blocks: session.blocks,
          });
          carried = true;
        } catch (error) {
          console.warn(
            "Could not carry the conversation to the other account; continuing from a handoff",
            error,
          );
        } finally {
          usageLimitSwitching.current.delete(sessionId);
        }
        const latest = sessionsRef.current.find(
          (entry) => entry.id === sessionId,
        );
        // The user moved on while the transcript was copied.
        if (
          !latest?.usageLimit ||
          latest.busy ||
          latest.providerSessionId !== session.providerSessionId ||
          !sameProviderAccountId(
            latest.providerAccountId,
            session.providerAccountId,
          )
        )
          return;
      }
      if (ante) {
        updateSessionState(sessionsRef, setSessions, (sessions) =>
          sessions.map((entry) =>
            entry.id === sessionId
              ? switchAnteUsageLimitAccount(entry, accountId, carried, resumeOrigin(entry, false, turnGrants.current) === "phone", true)
              : entry,
          ),
        );
        return;
      }
      updateSessionState(sessionsRef, setSessions, (sessions) =>
        sessions.map((entry) =>
          entry.id === sessionId
            ? withUsageLimitAccount(entry, accountId, carried)
            : entry,
        ),
      );
      onUsageLimitResume(sessionId);
    },
    [onUsageLimitResume],
  );
  usageLimitAccountChangeRef.current = onUsageLimitAccountChange;

  const [usageLimitTick, setUsageLimitTick] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const timers: number[] = [];
    const scheduled = new Set<string>();
    let nextCheck = Number.POSITIVE_INFINITY;
    for (const session of sessions) {
      const limit = session.usageLimit;
      if (!limit?.resumeAtReset || limit.resetsAt == null) continue;
      if (limit.resumeOrigin === "phone" && session.queuedMessages?.length) continue;
      if (!usageLimitResumeDue(session, now)) {
        nextCheck = Math.min(
          nextCheck,
          limit.resetsAt + USAGE_LIMIT_RESUME_GRACE_MS - now,
        );
        continue;
      }
      if (usageResumingRef.current.has(session.id)) continue;
      usageResumingRef.current.add(session.id);
      scheduled.add(session.id);
      timers.push(
        window.setTimeout(() => {
          usageResumingRef.current.delete(session.id);
          const latest = sessionsRef.current.find(
            (entry) => entry.id === session.id,
          );
          if (latest && usageLimitResumeDue(latest, Date.now())) {
            onUsageLimitResume(session.id);
          }
        }, 0),
      );
    }
    if (Number.isFinite(nextCheck)) {
      // Re-check every minute at most: timers drift while the machine sleeps.
      timers.push(
        window.setTimeout(
          () => setUsageLimitTick((tick) => tick + 1),
          Math.max(1_000, Math.min(nextCheck, 60_000)),
        ),
      );
    }
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      for (const id of scheduled) usageResumingRef.current.delete(id);
    };
  }, [onUsageLimitResume, sessions, usageLimitTick]);

  // The stream does not always say when the limit resets; ask the provider.
  useEffect(() => {
    for (const session of sessions) {
      const limit = session.usageLimit;
      if (!limit || limit.resetsAt != null) continue;
      if (usageResetLookups.current.has(limit)) continue;
      const fetchLimits =
        session.harness === "claude"
          ? fetchClaudeRateLimits
          : session.harness === "codex"
            ? fetchCodexRateLimits
            : undefined;
      if (!fetchLimits) continue;
      usageResetLookups.current.add(limit);
      void fetchLimits(session.providerAccountId).then((limits) => {
        const resetsAt = exhaustedWindowResetAt(limits);
        if (resetsAt == null) return;
        setSessions((prev) =>
          prev.map((entry) =>
            entry.id === session.id && entry.usageLimit === limit
              ? { ...entry, usageLimit: { ...limit, resetsAt } }
              : entry,
          ),
        );
      });
    }
  }, [sessions]);

  const openSessionBeside = useCallback(
    (
      sourceId: string,
      session: Session,
      cwd: string,
      focusComposer = false,
    ) => {
      const nextSessions = [...sessionsRef.current, session];
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);

      const tab = tabsRef.current.find((entry) =>
        leafIds(entry.layout).includes(sourceId),
      );
      if (tab) {
        const nextTabs = tabsRef.current.map((entry) =>
          entry.id === tab.id
            ? {
                ...entry,
                layout: splitPane(entry.layout, sourceId, "right", session.id),
                focusedId: session.id,
                diffFocused: false,
              }
            : entry,
        );
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        if (tab.id !== activeTabIdRef.current) setActiveTabId(tab.id);
      } else {
        const nextTab = newTab(session.id);
        appendTab(nextTab, cwd);
        setActiveTabId(nextTab.id);
      }

      setProjectTerminalFocused(false);
      setComposerFocused(focusComposer);
    },
    [appendTab],
  );

  const onSecondOpinion = useCallback(
    (sourceId: string, target: ModelTarget, turn: Block[]) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sourceId,
      );
      if (!source || source.worktreeRemoved) return;
      const { harness, model, modelSettings } = target;
      const cwd = sessionWorkCwd(source);
      const from = harnessForTurn(source.blocks, turn, source.harness);
      const request = buildSecondOpinionRequest({
        from,
        to: harness,
        turn,
        cwd,
      });
      const session = {
        ...newSession(harness, source.cwd, model, source.runtimeMode),
        worktreeCwd: source.worktreeCwd,
        branch: source.branch,
        modelSettings: mergeModelSettings(
          resolveModel(harness, model),
          modelSettings,
        ),
        title: formatSessionTitle(harness, SECOND_OPINION_TITLE),
      };
      openSessionBeside(sourceId, session, source.cwd);
      onSubmit(session.id, request.prompt, [], { ...request.options, origin: "desktop" });
    },
    [onSubmit, openSessionBeside],
  );
  const updateBtwThread = useCallback(
    (
      sessionId: string,
      userBlockId: string,
      threadId: string,
      update: (thread: BtwThread | undefined) => BtwThread | undefined,
    ): Session | undefined => {
      const previous = sessionsRef.current;
      let updatedSession: Session | undefined;
      const next = previous.map((session) => {
        if (session.id !== sessionId) return session;
        const blockIndex = session.blocks.findIndex(
          (block) => block.id === userBlockId && block.role === "user",
        );
        if (blockIndex < 0) return session;
        const block = session.blocks[blockIndex];
        const current = block.btwThreads?.find(
          (thread) => thread.id === threadId,
        );
        const nextThread = update(current);
        if (!nextThread) return session;
        const nextBlock = current
          ? replaceBtwThread(block, nextThread)
          : {
              ...block,
              btwThreads: [...(block.btwThreads ?? []), nextThread],
            };
        const blocks = session.blocks.slice();
        blocks[blockIndex] = nextBlock;
        updatedSession = { ...session, blocks };
        return updatedSession;
      });
      if (!updatedSession) return undefined;
      sessionsRef.current = next;
      setSessions(next);
      persistSession(updatedSession);
      return updatedSession;
    },
    [persistSession],
  );

  const removeBtwThread = useCallback(
    (
      sessionId: string,
      userBlockId: string,
      threadId: string,
    ): Session | undefined => {
      const previous = sessionsRef.current;
      let updatedSession: Session | undefined;
      const next = previous.map((session) => {
        if (session.id !== sessionId) return session;
        const blockIndex = session.blocks.findIndex(
          (block) => block.id === userBlockId && block.role === "user",
        );
        if (blockIndex < 0) return session;
        const block = session.blocks[blockIndex];
        const threads = block.btwThreads ?? [];
        if (!threads.some((thread) => thread.id === threadId)) return session;
        const nextThreads = threads.filter((thread) => thread.id !== threadId);
        const nextBlock = {
          ...block,
          btwThreads: nextThreads.length > 0 ? nextThreads : undefined,
        };
        const blocks = session.blocks.slice();
        blocks[blockIndex] = nextBlock;
        updatedSession = { ...session, blocks };
        return updatedSession;
      });
      if (!updatedSession) return undefined;
      sessionsRef.current = next;
      setSessions(next);
      persistSession(updatedSession);
      return updatedSession;
    },
    [persistSession],
  );

  const runBtwRequest = useCallback(
    (input: {
      sessionId: string;
      userBlockId: string;
      source: Session;
      thread: BtwThread;
      harness: HarnessId;
    }) => {
      const harness = input.harness;
      if (!supportsBtwHarness(harness)) return;
      const cwd = sessionWorkCwd(input.source);
      const model = nativeModelId(
        input.thread.model ?? input.source.model,
      ).trim();
      if (!cwd || cwd === "~") {
        updateBtwThread(
          input.sessionId,
          input.userBlockId,
          input.thread.id,
          (thread) =>
            thread
              ? {
                  ...thread,
                  status: "error",
                  updatedAt: Date.now(),
                  error:
                    "A project working directory is required for this question.",
                }
              : undefined,
        );
        return;
      }
      if (!model && harness === "codex") {
        updateBtwThread(
          input.sessionId,
          input.userBlockId,
          input.thread.id,
          (thread) =>
            thread
              ? {
                  ...thread,
                  status: "error",
                  updatedAt: Date.now(),
                  error: "The selected Codex model is unavailable.",
                }
              : undefined,
        );
        return;
      }

      let prompt: string;
      try {
        prompt = buildBtwPrompt({
          blocks: input.source.blocks,
          thread: input.thread,
          cwd,
        });
      } catch (error) {
        updateBtwThread(
          input.sessionId,
          input.userBlockId,
          input.thread.id,
          (thread) =>
            thread
              ? {
                  ...thread,
                  status: "error",
                  updatedAt: Date.now(),
                  error:
                    error instanceof Error
                      ? error.message
                      : "The completed turn is no longer available.",
                }
              : undefined,
        );
        return;
      }

      const key = `${input.sessionId}:${input.thread.id}`;
      btwRequestsRef.current.get(key)?.controller.abort();
      const controller = new AbortController();
      btwRequestsRef.current.set(key, {
        sessionId: input.sessionId,
        controller,
      });

      const userMessageId =
        input.thread.messages[input.thread.messages.length - 1]?.id ??
        input.thread.id;
      const responseModel = model || input.source.model;

      void runHarnessTextPrompt({
        harness,
        cwd,
        providerAccountId: input.source.providerAccountId,
        model: model || undefined,
        modelSettings: input.thread.modelSettings ?? input.source.modelSettings,
        ephemeral: false,
        codexStore: isAnteSession(input.source.id) ? "ante" : undefined,
        threadId: input.thread.providerThreadId,
        onThreadId: (providerThreadId) => {
          if (controller.signal.aborted) return;
          updateBtwThread(
            input.sessionId,
            input.userBlockId,
            input.thread.id,
            (thread) =>
              thread && thread.providerThreadId !== providerThreadId
                ? {
                    ...thread,
                    providerThreadId,
                    updatedAt: Date.now(),
                  }
                : thread,
          );
        },
        onEvent: (event) => {
          if (controller.signal.aborted) return;
          updateBtwThread(
            input.sessionId,
            input.userBlockId,
            input.thread.id,
            (thread) =>
              thread?.status === "running"
                ? {
                    ...thread,
                    updatedAt: Date.now(),
                    pendingBlocks: applyBtwHarnessEvent(
                      thread.pendingBlocks ?? [],
                      event,
                      harness,
                      responseModel,
                      userMessageId,
                    ),
                  }
                : undefined,
          );
        },
        intent: "plan",
        prompt,
        chat: {
          id: input.source.id,
          phoneWrote: input.source.blocks.some((block) => block.role === "user" && block.origin === "phone"),
        },
        signal: controller.signal,
      })
        .then((output) => {
          if (controller.signal.aborted) return;
          const text = output.trim();
          if (!text) {
            throw new Error(
              `${HARNESS_TITLE[harness]} returned an empty side answer.`,
            );
          }
          updateBtwThread(
            input.sessionId,
            input.userBlockId,
            input.thread.id,
            (thread) => {
              if (!thread) return undefined;
              const pendingBlocks = thread.pendingBlocks ?? [];
              const blocks =
                pendingBlocks.length > 0
                  ? sealBtwResponseBlocks(
                      pendingBlocks,
                      harness,
                      responseModel,
                      userMessageId,
                    )
                  : undefined;
              return {
                ...thread,
                status: "ready",
                updatedAt: Date.now(),
                pendingBlocks: undefined,
                messages: [
                  ...thread.messages,
                  {
                    id: crypto.randomUUID(),
                    role: "assistant",
                    text,
                    createdAt: Date.now(),
                    ...(blocks?.length ? { blocks } : {}),
                  },
                ],
                error: undefined,
              };
            },
          );
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          const message =
            error instanceof Error
              ? error.message
              : `${HARNESS_TITLE[harness]} could not answer this side question.`;
          updateBtwThread(
            input.sessionId,
            input.userBlockId,
            input.thread.id,
            (thread) =>
              thread
                ? {
                    ...thread,
                    status: "error",
                    updatedAt: Date.now(),
                    pendingBlocks: undefined,
                    error: message,
                  }
                : undefined,
          );
        })
        .finally(() => {
          if (btwRequestsRef.current.get(key)?.controller === controller) {
            btwRequestsRef.current.delete(key);
          }
        });
    },
    [updateBtwThread],
  );

  const onBtwSubmit = useCallback(
    (
      sessionId: string,
      turn: Block[],
      threadId: string,
      messageId: string,
      text: string,
      model?: string,
      modelSettings?: Record<string, string>,
    ) => {
      const ending = chatHolds.refusal(sessionId);
      if (ending) {
        void message(ending, { title: "Ante Desktop", kind: "info" });
        return false;
      }
      const source = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      const sourceUserId = turn.find((block) => block.role === "user")?.id;
      const sourceEndBlockId = turn[turn.length - 1]?.id;
      const turnHarness = source
        ? harnessForTurn(source.blocks, turn, source.harness)
        : undefined;
      const turnModel = turn.find((block) => block.role === "user")?.turnModel
        ?.id;
      const sourceBlockEarly = source?.blocks.find(
        (block) => block.id === sourceUserId && block.role === "user",
      );
      const existingEarly = sourceBlockEarly?.btwThreads?.find(
        (thread) => thread.id === threadId,
      );
      const requestHarness = source
        ? supportsBtwHarness(turnHarness)
          ? turnHarness
          : (existingEarly?.harness ??
            btwTurnHarness(source.blocks, turn, source.harness))
        : undefined;
      if (
        !source ||
        !supportsBtwHarness(requestHarness) ||
        source.worktreeRemoved ||
        !sourceUserId ||
        !sourceEndBlockId
      ) {
        return false;
      }
      const sourceBlock = sourceBlockEarly;
      if (!sourceBlock) return false;
      const existing = existingEarly;
      const selectedModel =
        model?.trim() ||
        existing?.model ||
        turnModel ||
        nativeModelId(source.model).trim();
      const selectedModelSettings =
        modelSettings ??
        existing?.modelSettings ??
        preferredModelSettings(
          resolveModel(requestHarness!, selectedModel || source.model),
          source.modelSettings,
        );
      if (existing?.status === "running") return false;
      if (existing && existing.sourceEndBlockId !== sourceEndBlockId) {
        return false;
      }
      const now = Date.now();
      const thread: BtwThread = existing
        ? {
            ...existing,
            harness: existing.harness ?? turnHarness,
            model: selectedModel || undefined,
            modelSettings: selectedModelSettings,
            status: "running",
            updatedAt: now,
            error: undefined,
            pendingBlocks: [],
            messages: [
              ...existing.messages,
              { id: messageId, role: "user", text, createdAt: now },
            ],
          }
        : {
            id: threadId,
            sourceEndBlockId,
            createdAt: now,
            updatedAt: now,
            status: "running",
            pendingBlocks: [],
            harness: requestHarness,
            ...(selectedModel ? { model: selectedModel } : {}),
            modelSettings: selectedModelSettings,
            messages: [{ id: messageId, role: "user", text, createdAt: now }],
          };
      const updated = updateBtwThread(
        sessionId,
        sourceUserId,
        threadId,
        () => thread,
      );
      if (!updated) return false;
      runBtwRequest({
        sessionId,
        userBlockId: sourceUserId,
        source,
        thread,
        harness: thread.harness ?? requestHarness!,
      });
      return true;
    },
    [runBtwRequest, updateBtwThread],
  );

  const onBtwModelChange = useCallback(
    (
      sessionId: string,
      turn: Block[],
      threadId: string,
      model: string,
      modelSettings: Record<string, string>,
    ) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      const sourceUserId = turn.find((block) => block.role === "user")?.id;
      const turnHarness = source
        ? harnessForTurn(source.blocks, turn, source.harness)
        : undefined;
      const nextModel = model.trim();
      const sourceBlock = source?.blocks.find(
        (block) => block.id === sourceUserId && block.role === "user",
      );
      const threadHarness = source
        ? (sourceBlock?.btwThreads?.find((thread) => thread.id === threadId)
            ?.harness ??
          btwTurnHarness(source.blocks, turn, source.harness) ??
          turnHarness)
        : undefined;
      if (
        !source ||
        !supportsBtwHarness(threadHarness) ||
        source.worktreeRemoved ||
        !sourceUserId ||
        !nextModel
      ) {
        return;
      }
      updateBtwThread(sessionId, sourceUserId, threadId, (thread) =>
        thread
          ? {
              ...thread,
              model: nextModel,
              modelSettings,
              updatedAt: Date.now(),
            }
          : undefined,
      );
    },
    [updateBtwThread],
  );

  const onBtwDelete = useCallback(
    (sessionId: string, turn: Block[], threadId: string) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      const sourceUserId = turn.find((block) => block.role === "user")?.id;
      const turnHarness = source
        ? harnessForTurn(source.blocks, turn, source.harness)
        : undefined;
      const sourceBlock = source?.blocks.find(
        (block) => block.id === sourceUserId && block.role === "user",
      );
      const threadHarness = source
        ? (sourceBlock?.btwThreads?.find((thread) => thread.id === threadId)
            ?.harness ??
          btwTurnHarness(source.blocks, turn, source.harness) ??
          turnHarness)
        : undefined;
      if (
        !source ||
        !supportsBtwHarness(threadHarness) ||
        source.worktreeRemoved ||
        !sourceUserId
      ) {
        return;
      }
      const requestKey = `${sessionId}:${threadId}`;
      btwRequestsRef.current.get(requestKey)?.controller.abort();
      btwRequestsRef.current.delete(requestKey);
      removeBtwThread(sessionId, sourceUserId, threadId);
    },
    [removeBtwThread],
  );

  // Stopping keeps whatever the side answer had streamed, like stopping a
  // main turn, and leaves the thread ready for the next question.
  const onBtwStop = useCallback(
    (sessionId: string, turn: Block[], threadId: string) => {
      const sourceUserId = turn.find((block) => block.role === "user")?.id;
      if (!sourceUserId) return;
      const key = `${sessionId}:${threadId}`;
      btwRequestsRef.current.get(key)?.controller.abort();
      btwRequestsRef.current.delete(key);
      updateBtwThread(sessionId, sourceUserId, threadId, (thread) => {
        if (!thread || thread.status !== "running") return thread;
        const harness = thread.harness;
        const userMessageId =
          thread.messages[thread.messages.length - 1]?.id ?? thread.id;
        const pending = thread.pendingBlocks ?? [];
        const blocks =
          pending.length > 0 && harness
            ? sealBtwResponseBlocks(
                pending,
                harness,
                thread.model ?? "",
                userMessageId,
              )
            : [];
        const text = blocks
          .filter((block) => block.role === "assistant")
          .map((block) => block.text)
          .join("\n\n")
          .trim();
        const now = Date.now();
        return {
          ...thread,
          status: "ready",
          updatedAt: now,
          pendingBlocks: undefined,
          error: undefined,
          messages: blocks.length
            ? [
                ...thread.messages,
                {
                  id: crypto.randomUUID(),
                  role: "assistant",
                  text,
                  createdAt: now,
                  blocks,
                },
              ]
            : thread.messages,
        };
      });
    },
    [updateBtwThread],
  );

  const onBtwRetry = useCallback(
    (sessionId: string, turn: Block[], threadId: string) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      const sourceUserId = turn.find((block) => block.role === "user")?.id;
      const turnHarness = source
        ? harnessForTurn(source.blocks, turn, source.harness)
        : undefined;
      const sourceBlock = source?.blocks.find(
        (block) => block.id === sourceUserId && block.role === "user",
      );
      const existing = sourceBlock?.btwThreads?.find(
        (thread) => thread.id === threadId,
      );
      const threadHarness = source
        ? (existing?.harness ??
          btwTurnHarness(source.blocks, turn, source.harness) ??
          turnHarness)
        : undefined;
      if (
        !source ||
        !supportsBtwHarness(threadHarness) ||
        source.worktreeRemoved ||
        !sourceUserId
      ) {
        return;
      }
      if (!sourceBlock || !existing || existing.status !== "error") return;
      const thread: BtwThread = {
        ...existing,
        status: "running",
        updatedAt: Date.now(),
        error: undefined,
        pendingBlocks: [],
      };
      const updated = updateBtwThread(
        sessionId,
        sourceUserId,
        threadId,
        () => thread,
      );
      if (!updated) return;
      runBtwRequest({
        sessionId,
        userBlockId: sourceUserId,
        source: updated,
        thread,
        harness: thread.harness ?? threadHarness!,
      });
    },
    [runBtwRequest, updateBtwThread],
  );

  const onHandoff = useCallback(
    (sourceId: string, target: ModelTarget, turn: Block[]) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sourceId,
      );
      if (!source || source.worktreeRemoved) return;
      const { harness, model, modelSettings } = target;
      const cwd = sessionWorkCwd(source);
      const from = harnessForTurn(source.blocks, turn, source.harness);
      const sliced = sessionThroughTurn(source, turn);
      const userRequest = turnUserRequest(turn);
      const files = turnEditedFiles(sliced.blocks, cwd);
      const display = sessionDisplayTitle(source.title, source.harness);
      const session = {
        ...newSession(harness, source.cwd, model, source.runtimeMode),
        worktreeCwd: source.worktreeCwd,
        branch: source.branch,
        modelSettings: mergeModelSettings(
          resolveModel(harness, model),
          modelSettings,
        ),
        title: formatSessionTitle(
          harness,
          display === "New session" ? HANDOFF_TITLE : display,
        ),
        handoffCard: buildHandoffComposerCard({
          from,
          to: harness,
          brief: buildDeterministicHandoff(sliced),
          userRequest,
          files,
        }),
      };
      openSessionBeside(sourceId, session, source.cwd, true);
    },
    [openSessionBeside],
  );

  const autoContinueKey = sessions
    .filter(
      (session) => continuing.current.has(session.id) && canAutoContinue(session) && isLiveHarness(session.harness),
    )
    .map((session) => session.id)
    .join("\n");

  useEffect(() => {
    if (!autoContinueKey) return;
    const ids = autoContinueKey.split("\n");
    // Delay past React StrictMode's dev remount so Continue is not claimed
    // against a discarded tree (sessionStorage also survives Vite reloads).
    const timer = window.setTimeout(() => {
      for (const id of ids) {
        const session = sessionsRef.current.find((entry) => entry.id === id);
        if (
          !session ||
          !continuing.current.has(id) ||
          !canAutoContinue(session) ||
          !isLiveHarness(session.harness)
        ) {
          continue;
        }
        // Once: when it fails it waits in the queue, for the person.
        continuing.current.delete(id);
        // An interrupted phone turn continues as a phone turn (N3).
        onSubmit(id, CONTINUE_PROMPT, [], { continues: true, origin: resumeOrigin(session, false, turnGrants.current) });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoContinueKey, onSubmit]);

  const onCompactContext = useCallback(
    (sessionId: string) => {
      const current = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (current && remoteProjectFor(current.cwd))
        return remoteSessionActions(sessionId)?.compact() ?? false;
      if (!current || current.busy || current.worktreeRemoved || refusedReason(sessionId)) return false;
      if (!canCompactHarnessContext(current.harness)) {
        const unsupported = sessionsRef.current.map((session) =>
          session.id === sessionId
            ? applyHarnessEvent(session, {
                type: "status",
                text: `${HARNESS_TITLE[current.harness]} does not support manual context compaction.`,
              })
            : session,
        );
        sessionsRef.current = unsupported;
        syncDockBadge(unsupported);
        setSessions(unsupported);
        return true;
      }

      const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
      turnGen.current.set(sessionId, gen);
      const workCwd = sessionWorkCwd(current);
      const started = sessionsRef.current.map((session) =>
        session.id === sessionId
          ? applyHarnessEvent(
              { ...session, busy: true },
              { type: "status", text: "Compacting context…" },
            )
          : session,
      );
      sessionsRef.current = started;
      syncDockBadge(started);
      setSessions(started);

      void (async () => {
        try {
          await compactHarnessContext({
            harness: current.harness,
            sessionId,
            cwd: workCwd,
            model: current.model,
            modelSettings: current.modelSettings,
            providerAccountId: supportsProviderAccounts(current.harness)
              ? (current.providerAccountId ??
                selectedProviderAccountId(current.harness, current.cwd))
              : undefined,
            runtimeMode: current.runtimeMode,
            ephemeral: current.ephemeral === true,
            codexStore: isAnteSession(sessionId) ? "ante" : undefined,
            controlsAgents: controlsAgentsForTurn(
              loadAppAccessPolicy(),
              isAnteSession(sessionId) ||
                operatorEnabledInThread(current.blocks),
              orchestrator.run(sessionId)?.status === "active",
            ),
            onEvent: (event) => {
              if (turnGen.current.get(sessionId) !== gen) return;
              enqueueHarnessEvent(sessionId, event);
            },
          });
          if (turnGen.current.get(sessionId) !== gen) return;
          enqueueHarnessEvent(sessionId, {
            type: "status",
            text: "Compacted context",
          });
        } catch (error: unknown) {
          if (turnGen.current.get(sessionId) !== gen) return;
          enqueueHarnessEvent(sessionId, {
            type: "session.error",
            message:
              error instanceof Error
                ? error.message
                : `${current.harness} could not compact this context`,
          });
        } finally {
          if (turnGen.current.get(sessionId) !== gen) return;
          flushHarnessEvents();
          const finished = sessionsRef.current.map((session) =>
            session.id === sessionId ? { ...session, busy: false } : session,
          );
          sessionsRef.current = finished;
          syncDockBadge(finished);
          setSessions(finished);
        }
      })();
      return true;
    },
    [enqueueHarnessEvent, flushHarnessEvents],
  );

  // Parallel (C-7) starts through submitSession; the ref avoids a hook cycle.
  const startParallelRef = useRef<
    (
      origin: Session,
      text: string,
      run: NonNullable<ComposerTurnOptions["parallel"]>,
      reject: (reason: string) => false,
    ) => Promise<boolean>
  >(async () => false);
  startParallelRef.current = async (origin, text, run, reject) => {
    // Supervision (observe, watchdogs, synthesis) runs only in the main
    // window; starting here would create sessions nobody supervises.
    const runName =
      run.kind === "council" ? "council" : run.kind === "swarm" ? "swarm" : "parallel run";
    if (!isMainWindow()) {
      return reject(
        `${run.kind === "council" ? "Councils" : run.kind === "swarm" ? "Swarms" : "Parallel runs"} can only be started from the main Ante window, which supervises them. Switch to it and try again.`,
      );
    }
    const gone = [origin, ...(run.members ?? []), run.council?.synthesizer].find((one) => one && isRetiredHarness(one.harness));
    if (gone) {
      return reject(`${retiredNotice(gone.harness)} Choose another agent for this ${runName}.`);
    }
    try {
      // G-10/G-11: per-member roster and Council settings ride along.
      await parallelController.start({
        prompt: text,
        projectCwd: origin.cwd,
        harness: origin.harness,
        model: origin.model,
        modelSettings: origin.modelSettings,
        runtimeMode: origin.runtimeMode,
        count: run.count,
        ...(run.members?.length ? { members: run.members } : {}),
        ...(run.kind === "council"
          ? { kind: "council" as const, council: run.council }
          : {}),
        ...(run.kind === "swarm" && run.swarm
          ? {
              kind: "swarm" as const,
              swarm: run.swarm,
              ...(run.placement ? { placement: run.placement } : {}),
            }
          : {}),
      });
      return true;
    } catch (error) {
      return reject(fleetLaunchFailure(runName, error));
    }
  };

  const onStop = useCallback(
    (sessionId: string, managed = false) => {
      const remote = sessionsRef.current.find((s) => s.id === sessionId);
      if (remote && remoteProjectFor(remote.cwd)) {
        remoteSessionActions(sessionId)?.stop();
        return;
      }
      if (!managed) {
        const stopping = orchestrator.stopForSession(sessionId);
        if (stopping) {
          void stopping.catch(console.error);
          return stopping;
        }
      }
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      turnGen.current.set(sessionId, (turnGen.current.get(sessionId) ?? 0) + 1);
      turnGrants.current.end(sessionId);
      reportTurnBoundary(sessionId, "end");
      flushHarnessEvents();
      const cancelling = Promise.all(
        (session ? sessionChildHarnesses(session) : []).map((id) =>
          stopHarnessTurn(id, sessionId),
        ),
      );
      const checkpointFinished = session
        ? finishSessionTurn(sessionId, sessionWorkCwd(session), {
            after: cancelling.catch(() => undefined),
          })
        : Promise.resolve();
      void cancelling.catch(console.error);
      setSessions((prev) =>
        prev.map((s) => {
          if (s.id !== sessionId) return s;
          const stopped = stopStreaming(s.busy ? cutTurnShort(s) : s);
          const completed = isPreparingHandoff(stopped)
            ? completeHandoff(stopped, buildDeterministicHandoff(stopped))
            : stopped;
          const ready = { ...completed, worktreePreparing: undefined };
          return ready.queuedMessages?.length
            ? {
                ...ready,
                queueStatus: "paused",
                queuePauseReason: "interrupted",
              }
            : ready;
        }),
      );
      if (session) {
        notifyReviewChanged(sessionId);
        nudgeWorkspace(sessionWorkCwd(session));
        notifyGitChanged();
        nudgeWatchedFiles();
        window.setTimeout(() => nudgeWatchedFiles(), 150);
      } else {
        notifyReviewChanged(sessionId);
      }
      return Promise.all([cancelling, checkpointFinished]);
    },
    [flushHarnessEvents],
  );

  useParallelBridge({
    sessions,
    sessionsRef,
    setSessions,
    submit: (id, text, onRejected) =>
      submitSession(id, text, [], { onRejected, origin: "desktop" }),
    respondApproval: (id, requestId, decision) =>
      onApproval(id, requestId, decision),
    stop: (id) => onStop(id),
    archive: (id) => onRemoveHistorySession(id, "archive"),
    removeWorktree: onRemoveWorktree,
    refreshHistory: () => void refreshHistory(sidebarCwd),
  });

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      const focusedBusySessionId = () => {
        const agentId = anteViewIdRef.current;
        if (agentId) {
          return sessionsRef.current.find((session) => session.id === agentId)
            ?.busy
            ? agentId
            : undefined;
        }
        return focusedBusyAgentSessionId(
          activeTabIdRef.current,
          tabsRef.current,
          sessionsRef.current,
          projectTerminalFocusedRef.current,
        );
      };
      const target = event.target instanceof Element ? event.target : null;
      const inTerminal = Boolean(target?.closest(".ante-terminal"));
      const activeTabId = activeTabIdRef.current;
      const sessionId = focusedBusySessionId();
      if (
        !sessionId ||
        !shouldStopFocusedTurnOnEscape(event, {
          inTerminal,
          focusedSessionBusy: true,
        })
      ) {
        return;
      }

      // Other surfaces (drag/reorder included) can claim Escape later in the
      // same keydown dispatch. Defer the destructive stop until every handler
      // has had a chance to preventDefault, then verify focus did not move.
      deferUnhandledEscape(event, () => {
        const stillFocusedSessionId = focusedBusySessionId();
        if (
          activeTabIdRef.current !== activeTabId ||
          stillFocusedSessionId !== sessionId
        ) {
          return;
        }
        onStop(sessionId);
      });
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [onStop]);

  const onApproval = useCallback(
    (sessionId: string, requestId: number, decision: ApprovalDecision) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session || session.worktreeRemoved) return;
      // An approval a habit's hidden run asked for, put to the user in the
      // Ante's chat: answer the run, and settle the question in the chat.
      if (isAnteSession(sessionId)) {
        const asked = session.blocks.find(
          (block) => block.anteHabit && block.approval?.requestId === requestId && !block.approval.decided,
        );
        if (asked) {
          const relay = relayedApproval(sessionId, requestId);
          const run = relay
            ? sessionsRef.current.find((s) => s.id === relay.runId)
            : undefined;
          if (relay && run)
            respondHarnessApproval(
              run.harness,
              run.id,
              relay.requestId,
              decision,
            );
          else decideAnteBlockRef.current(sessionId, asked.id, requestId, "cancelled");
          return;
        }
      }
      if (remoteProjectFor(session.cwd)) {
        remoteSessionActions(sessionId)?.approve(requestId, decision);
        return;
      }
      respondHarnessApproval(session.harness, sessionId, requestId, decision);
    },
    [],
  );

  const onQuestionReply = useCallback(
    (sessionId: string, requestId: number, reply: UserQuestionReply) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session || session.worktreeRemoved) return;
      if (remoteProjectFor(session.cwd)) {
        remoteSessionActions(sessionId)?.answer(requestId, reply);
        return;
      }
      respondHarnessQuestion(session.harness, sessionId, requestId, reply);
    },
    [],
  );

  const onQuestionInteraction = useCallback(
    (sessionId: string, requestId: number) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (session && remoteProjectFor(session.cwd)) return;
      if (session && !session.worktreeRemoved)
        keepHarnessQuestionOpen(session.harness, sessionId, requestId);
    },
    [],
  );

  const onOpenApprovalSession = useCallback(
    (sessionId: string) => {
      const parentId =
        sessionsRef.current.find((session) => session.id === sessionId)
          ?.orchestrationLeadId ?? orchestrator.forSession(sessionId)?.leadId;
      if (parentId && parentId !== sessionId) {
        setInspectedWorkerId(sessionId);
        if (!focusOpenSession(parentId)) void onSelectHistorySession(parentId);
      } else if (!focusOpenSession(sessionId)) {
        void onSelectHistorySession(sessionId);
      }
    },
    [focusOpenSession, onSelectHistorySession],
  );

  useEffect(() => {
    setSessions((prev) => attachOrchestrationWorkers(prev, orchestrationRuns));
  }, [orchestrationRuns]);

  useEffect(() => {
    const next = consolidateOrchestrationTabs(
      tabs,
      activeTabId,
      orchestrationRuns,
    );
    if (next.tabs !== tabs) setTabs(next.tabs);
    if (next.activeTabId !== activeTabId) setActiveTabId(next.activeTabId);
  }, [tabs, activeTabId, orchestrationRuns]);

  useLayoutEffect(() => {
    const managedAuthority = (workerId: string): InputAuthority => {
      const run = orchestrator.forSession(workerId);
      const lead = run?.leadId;
      if (!lead) return { origin: "phone" };
      const leadSession = sessionsRef.current.find((s) => s.id === lead);
      return workerAuthority(
        run.tasks,
        workerId,
        leadSession,
        turnGrants.current.originOf(lead, leadSession?.blocks, isHabitRun(lead), leadSession?.queuedMessages),
      );
    };
    orchestrator.bind({
      session: (id) => sessionsRef.current.find((session) => session.id === id),
      turnOrigin: (id) => {
        const lead = sessionsRef.current.find((session) => session.id === id);
        return turnGrants.current.originOf(id, lead?.blocks, isHabitRun(id), lead?.queuedMessages);
      },
      shownMode: (id) => {
        const lead = sessionsRef.current.find((session) => session.id === id);
        return lead && shownModeOf(lead);
      },
      sessions: () => sessionsRef.current,
      choices: () =>
        HARNESSES.filter(
          (harness) =>
            isHarnessAvailable(harness) && isHarnessSurfaceVisible(harness),
        ).map((harness) => ({
          harness,
          models: modelsFor(harness).map(({ id, name }) => ({ id, name })),
        })),
      createWorker: async (run, task) => {
        // The lead's mode governs its workers, but workers a phone-origin turn
        // delegated never run above the phone's cap (N4).
        const workerMode = (
          leadSession: Session,
          delegated: Parameters<typeof workerAuthority>[0][number] & { harness: Session["harness"] },
          projectCwd: string,
        ) =>
          delegated.phoneOrigin
            ? phoneTurnMode(
                {
                  runtimeMode: leadSession.runtimeMode,
                  cwd: projectCwd,
                  // The folder the worker runs in is judged, as when its turn is submitted.
                  worktreeCwd: sameProjectPath(projectCwd, checkoutCwd) ? undefined : checkoutCwd,
                  harness: delegated.harness,
                },
                {
                  ...phoneBaseContext(),
                  projectPaths: mobileProjectPaths(),
                  shownMode: workerAuthority([delegated], delegated.sessionId, leadSession, "desktop").shownMode,
                },
              )
            : leadSession.runtimeMode;
        // A phone-delegated worker runs only on a harness the phone may use.
        if (task.phoneOrigin && !phoneSafeHarness(task.harness))
          throw new Error(
            `${HARNESS_LABEL[task.harness]} cannot take phone-delegated work; use the desktop.`,
          );
        const projectCwd = orchestrationProjectCwd(run);
        const leadCheckoutCwd = orchestrationCheckoutCwd(run);
        const lead = sessionsRef.current.find(
          (session) => session.id === run.leadId,
        );
        if (!lead) throw new Error("Lead session is unavailable");
        const workspace =
          task.workspacePolicy === "shared"
            ? workspaceIdentity(projectCwd, leadCheckoutCwd)
            : task.workspace
              ? await listWorktrees(leadCheckoutCwd).then((listed) => {
                  const tree = listed.worktrees.find(
                    (entry) =>
                      pathKey(entry.path) ===
                      pathKey(task.workspace!.checkoutCwd),
                  );
                  if (!tree)
                    throw new Error(
                      "This worker's retained worktree is missing. Its saved changes cannot be retried automatically.",
                    );
                  return workspaceIdentity(
                    projectCwd,
                    tree.path,
                    tree.branch ?? task.workspace!.branch,
                  );
                })
              : await createOrchestrationWorktree(
                  leadCheckoutCwd,
                  orchestrationWorktreeBranchName(task.id),
                ).then((tree) =>
                  workspaceIdentity(
                    projectCwd,
                    tree.path,
                    tree.branch ?? undefined,
                  ),
                );
        const checkoutCwd = workspace.checkoutCwd;
        const scratchDir = await invoke<string>("control_attach_worker", {
          leadId: run.leadId,
          sessionId: task.sessionId,
        });
        const existing = sessionsRef.current.find(
          (session) => session.id === task.sessionId,
        );
        if (existing) {
          if (
            existing.harness !== task.harness ||
            existing.model !== task.model ||
            !sameProjectPath(existing.cwd, projectCwd) ||
            (!existing.worktreeRemoved &&
              !sameProjectPath(sessionWorkCwd(existing), checkoutCwd))
          )
            throw new Error(
              "This worker's configuration changed. Restore its approved harness, model and project before retrying.",
            );
          // The lead's runtime mode governs its agents, including across a
          // change mid-run: auto stays auto, supervised asks the lead.
          const assigned = {
            cwd: projectCwd,
            worktreeCwd: sameProjectPath(projectCwd, checkoutCwd)
              ? undefined
              : checkoutCwd,
            branch: workspace.branch,
            worktreeRemoved: false,
            runtimeMode: workerMode(lead, task, projectCwd),
            orchestrationLeadId: run.leadId,
          };
          await upsertSession({ ...existing, ...assigned });
          // Only what the retry decides: the chat may have changed while it was saved.
          const next = sessionsRef.current.map((session) =>
            session.id === existing.id ? { ...session, ...assigned } : session,
          );
          sessionsRef.current = next;
          setSessions(next);
          return { scratchDir, workspace };
        }
        const restored = await getSession(task.sessionId);
        if (
          restored &&
          (restored.harness !== task.harness || restored.model !== task.model)
        )
          throw new Error(
            "The saved worker no longer matches its approved model. Create a new assignment.",
          );
        const fresh = {
          ...newSession(task.harness, projectCwd, task.model, workerMode(lead, task, projectCwd)),
          ...(sameProjectPath(projectCwd, checkoutCwd)
            ? {}
            : { worktreeCwd: checkoutCwd, branch: workspace.branch }),
          ...(task.modelSettings
            ? {
                modelSettings: mergeModelSettings(
                  resolveModel(task.harness, task.model),
                  task.modelSettings,
                ),
              }
            : {}),
        };
        const base = restored
          ? {
              ...restored,
              busy: false,
              cwd: projectCwd,
              worktreeCwd: sameProjectPath(projectCwd, checkoutCwd)
                ? undefined
                : checkoutCwd,
              branch: sameProjectPath(projectCwd, checkoutCwd)
                ? undefined
                : workspace.branch,
              worktreeRemoved: false,
              runtimeMode: workerMode(lead, task, projectCwd),
            }
          : {
              ...fresh,
              id: task.sessionId,
              title: task.title,
            };
        const worker = { ...base, orchestrationLeadId: run.leadId };
        if (worker.providerSessionId)
          bindHarnessSession(
            worker.harness,
            worker.id,
            worker.providerSessionId,
            sessionWorkCwd(worker),
            worker.providerAccountId,
            worker.blocks,
          );
        await upsertSession(worker);
        // Opened by hand while it was being restored: that one stays, with what the retry decides.
        const { cwd, worktreeCwd, branch, worktreeRemoved, runtimeMode, orchestrationLeadId } = worker;
        const next = sessionsRef.current.some((session) => session.id === worker.id)
          ? sessionsRef.current.map((session) =>
              session.id === worker.id
                ? { ...session, cwd, worktreeCwd, branch, worktreeRemoved, runtimeMode, orchestrationLeadId }
                : session,
            )
          : [...sessionsRef.current, worker];
        sessionsRef.current = next;
        setSessions(next);
        // Workers belong to the lead's agent panel; no workspace tab is created.
        return { scratchDir, workspace };
      },
      integrateWorker: async (run, task) => {
        const fromCwd = task.workspace?.checkoutCwd;
        if (!fromCwd)
          throw new Error("This worker's isolated checkout is unavailable");
        const session = sessionsRef.current.find(
          (entry) => entry.id === task.sessionId,
        );
        if (session)
          await Promise.all(
            sessionChildHarnesses(session).map((harness) =>
              stopHarnessSession(harness, task.sessionId),
            ),
          );
        await invoke("harness_kill", { sessionId: task.sessionId });
        await invoke("control_turn_finished", { sessionId: task.sessionId });
        await flushSessionCheckpoint(task.sessionId);
        const listed = await listWorktrees(orchestrationCheckoutCwd(run));
        const workerTree = listed.worktrees.find((tree) =>
          sameProjectPath(tree.path, fromCwd),
        );
        const leadTree = listed.worktrees.find((tree) =>
          sameProjectPath(tree.path, orchestrationCheckoutCwd(run)),
        );
        if (!workerTree || !leadTree)
          throw new Error(notIntegrated(listed.worktrees, orchestrationCheckoutCwd(run), fromCwd));
        if (workerTree.head !== leadTree.head)
          throw new Error(
            "The worker or lead branch moved while this task was running. The worker worktree was kept for manual review.",
          );
        return applySessionCheckpoint(
          task.sessionId,
          fromCwd,
          orchestrationCheckoutCwd(run),
        );
      },
      cleanupWorker: async (run, task, onlyIfUnchanged) => {
        const workspace = task.workspace;
        if (!workspace || workspace.kind !== "worktree") return true;
        const path = workspace.checkoutCwd;
        await flushSessionCheckpoint(task.sessionId);
        const listed = await listWorktrees(orchestrationCheckoutCwd(run));
        const exists = listed.worktrees.some(
          (tree) => pathKey(tree.path) === pathKey(path),
        );
        if (!exists && onlyIfUnchanged) return false;
        const workerTree = listed.worktrees.find(
          (tree) => pathKey(tree.path) === pathKey(path),
        );
        const leadTree = listed.worktrees.find((tree) =>
          sameProjectPath(tree.path, orchestrationCheckoutCwd(run)),
        );
        if (
          exists &&
          (!workerTree || !leadTree || workerTree.head !== leadTree.head)
        ) {
          if (onlyIfUnchanged) return false;
          if (!workerTree || !leadTree)
            throw new Error(notIntegrated(listed.worktrees, orchestrationCheckoutCwd(run), path));
          throw new Error(
            "The worker or lead branch moved before cleanup. The worker worktree was kept for manual review.",
          );
        }
        if (onlyIfUnchanged) {
          const safe = await sessionCheckpointCleanupSafe(task.sessionId, path);
          if (!safe) return false;
        } else if (exists) {
          // Re-verify immediately before destructive cleanup. The operation is
          // idempotent, so this also finishes a partially applied integration.
          await applySessionCheckpoint(
            task.sessionId,
            path,
            orchestrationCheckoutCwd(run),
          );
        }

        if (exists) {
          onStop(task.sessionId, true);
          const session = sessionsRef.current.find(
            (entry) => entry.id === task.sessionId,
          );
          if (session) {
            await Promise.all(
              sessionChildHarnesses(session).map((harness) =>
                stopHarnessSession(harness, task.sessionId),
              ),
            );
          }
          await invoke("harness_kill", { sessionId: task.sessionId });
          await invoke("control_turn_finished", {
            sessionId: task.sessionId,
          });
          await flushSessionWrites();
          checkOpenWorktreeFiles(path);
          // Once more, now that nothing of the worker runs: it may have written since the first look.
          await flushSessionCheckpoint(task.sessionId);
          if (!onlyIfUnchanged)
            await applySessionCheckpoint(task.sessionId, path, orchestrationCheckoutCwd(run));
          else if (!(await sessionCheckpointCleanupSafe(task.sessionId, path))) return false;
          const removed = await removeOrchestrationWorktree(
            orchestrationCheckoutCwd(run),
            path,
          ).catch((error: unknown) => {
            if (onlyIfUnchanged) throw error;
            throw new Error(`The worker's result was brought in. ${error instanceof Error ? error.message : String(error)}`);
          });
          const affected = new Set([task.sessionId, ...removed.sessionIds]);
          sessionsRef.current = sessionsRef.current.map((session) =>
            affected.has(session.id)
              ? detachSessionWorktree(session, removed.projectCwd, path)
              : session,
          );
          setSessions(sessionsRef.current);
          const detachSummary = (entry: SessionSummary) =>
            affected.has(entry.id)
              ? detachSessionWorktree(entry, removed.projectCwd, path)
              : entry;
          setHistory((current) => current.map(detachSummary));
          setStoredLinkedSessions((current) => current.map(detachSummary));
          if (session)
            await Promise.allSettled(
              sessionChildHarnesses(session).map((harness) =>
                forgetHarnessSession(harness, task.sessionId),
              ),
            );
        } else {
          const detached = sessionsRef.current.find(
            (entry) => entry.id === task.sessionId,
          );
          if (detached && !detached.worktreeRemoved) {
            const next = detachSessionWorktree(
              detached,
              orchestrationProjectCwd(run),
              path,
            );
            sessionsRef.current = sessionsRef.current.map((entry) =>
              entry.id === task.sessionId ? next : entry,
            );
            setSessions(sessionsRef.current);
            if (shouldPersistSession(next)) await upsertSession(next);
          }
        }
        if (workspace.branch)
          await removeOrchestrationBranch(
            orchestrationCheckoutCwd(run),
            workspace.branch,
          );
        await forgetSessionCheckpoint(task.sessionId);
        notifyReviewChanged(task.sessionId);
        return true;
      },
      submit: (id, text, done) => {
        // Workers act with the authority of the lead's running turn; fail closed.
        void submitWithSettlement({
          submit: (onSettled) => {
            let acceptance: SubmissionAcceptance = false;
            // Commit an immediate turn before another scheduler update. A
            // deferred submission flushes its own turn after synchronization.
            flushSync(() => {
              acceptance = submitSession(id, text, [], {
                managed: true,
                onSettled,
                // A worker turn carries its lead's authority (N4).
                ...managedAuthority(id),
              });
            });
            return acceptance;
          },
          onSettled: done,
          rejectionMessage:
            "The selected agent session could not accept this turn.",
        }).catch(console.error);
      },
      steer: async (id, text) => {
        flushHarnessEvents();
        const session = sessionsRef.current.find((entry) => entry.id === id);
        if (!session) throw new Error("This agent is no longer available");
        if (!session.busy)
          throw new Error(
            "This agent is not running a turn; send it a fresh one with message.",
          );
        if (session.slotWait)
          throw new Error(
            "This agent is waiting for a free slot and has not started yet. Steer it once it is working, or wait for its result.",
          );
        if (
          !isLiveHarness(session.harness) ||
          !canSteerHarness(session.harness)
        )
          throw new Error(
            `${session.harness} cannot take guidance mid-turn. Wait for the turn to finish, then use message.`,
          );
        // Record it on the worker before dispatch, so its own transcript shows
        // why it changed course.
        let blockId: string | undefined;
        const gen = turnGen.current.get(id);
        const next = sessionsRef.current.map((entry) => {
          if (entry.id !== id) return entry;
          const steered = appendSteerUser(entry, text, undefined, managedAuthority(id));
          blockId = steered.blocks[steered.blocks.length - 1]?.id;
          return steered;
        });
        sessionsRef.current = next;
        setSessions(next);
        try {
          await steerHarnessTurn({
            harness: session.harness,
            sessionId: id,
            cwd: sessionWorkCwd(session),
            model: session.model,
            modelSettings: session.modelSettings,
            text,
            isCurrentTurn: () =>
              turnGen.current.get(id) === gen && !!sessionsRef.current.find((s) => s.id === id)?.busy,
          });
        } catch (error) {
          // The lead is told it failed and may send it again: the worker's
          // transcript must not show guidance it never got.
          const reverted = sessionsRef.current.map((entry) =>
            entry.id === id && blockId ? withoutUndeliveredSteer(entry, blockId) : entry,
          );
          sessionsRef.current = reverted;
          setSessions(reverted);
          throw error;
        }
      },
      respondApproval: (id, requestId, decision) => {
        const session = sessionsRef.current.find((entry) => entry.id === id);
        if (session)
          respondHarnessApproval(session.harness, id, requestId, decision);
      },
      answerQuestion: (id, requestId, reply) => {
        const session = sessionsRef.current.find((entry) => entry.id === id);
        if (session)
          respondHarnessQuestion(session.harness, id, requestId, reply);
      },
      stop: async (id) => {
        const session = sessionsRef.current.find((entry) => entry.id === id);
        onStop(id, true);
        try {
          if (session)
            await Promise.all(
              sessionChildHarnesses(session).map((harness) =>
                stopHarnessSession(harness, id),
              ),
            );
        } finally {
          // Also reap processes left behind by a renderer reload, before the
          // corresponding session has been restored in this window.
          await invoke("harness_kill", { sessionId: id });
          await invoke("control_turn_finished", { sessionId: id });
        }
      },
    });
  }, [checkOpenWorktreeFiles, submitSession, onStop, flushHarnessEvents]);

  useEffect(() => {
    orchestrator.sync();
  }, [sessions]);

  const stopSessionRef = useRef(onStop);
  stopSessionRef.current = onStop;
  const removeSessionRef = useRef(onRemoveHistorySession);
  removeSessionRef.current = onRemoveHistorySession;

  useEffect(() => {
    type AppPayload = {
      id?: string;
      namespace: string;
      sessionId: string;
      requestId: string;
      action: string;
      input: Record<string, unknown>;
    };
    // One app request, from the CLI or, with `approved`, an approved call
    // replayed from the approvals queue (see armApprovalReplay).
    const runApp = async (payload: AppPayload, approved?: ApprovedRun) => {
        const source = sessionsRef.current.find(
          (session) => session.id === payload.sessionId,
        );
        if (
          !source ||
          source.inboxAsk ||
          source.orchestrationLeadId ||
          orchestrator.run(source.id)
        )
          throw new Error("This session cannot use the Ante Desktop app CLI");
        const key = `${source.id}:${payload.requestId}`;
        const signature = JSON.stringify([payload.action, payload.input]);
        const previous = approved
          ? undefined
          : appReceipts.current.lookup(key, signature);
        if (previous) return previous;
        const sourceAnte =
          anteForSession(source.id) ?? findAnte(habitRunAnte(source.id) ?? "");
        const canAccessProject = (cwd: string) =>
          canAccessAgentAppProject(source, cwd, sourceAnte?.projects);
        const sourceTurn = turnGen.current.get(source.id) ?? 0;
        const sourceTurns = isAnteSession(source.id)
          ? groupAnteTurns(source.blocks)
          : [];
        const sourceTurnId = sourceTurns[sourceTurns.length - 1]?.[0]?.id;
        const rememberSession = (entry: AnteSpawnedSession) => {
          // A habit run is thrown away when it ends; its launches go on the
          // report it posts to the Ante's chat instead.
          if (isHabitRun(source.id)) {
            noteHabitRunLaunch(source.id, entry);
            return;
          }
          if (!sourceTurnId) return;
          const next = sessionsRef.current.map((session) =>
            session.id === source.id
              ? recordAnteSpawnedSession(session, sourceTurnId, entry)
              : session,
          );
          if (
            next.every(
              (session, index) => session === sessionsRef.current[index],
            )
          )
            return;
          sessionsRef.current = next;
          setSessions(next);
        };
        // The launching turn's origin rides on the watch and the report, and on
        // the sessions and follow-ups it starts: a phone turn's children stay phone.
        // An approved call replays with the origin stored with the approval, whoever
        // decided it (G3); a live call, with the origin its running turn was granted (G4).
        // A desktop-only start the desktop itself approved (content shown) runs with the
        // owner's authority at the approved mode: it is not clamped back to the phone's.
        // The report keeps the request's origin (R4-F2): only the start itself is lifted.
        const { launch: launchOrigin, report: reportOrigin, shownMode } = launchOrigins({
          action: payload.action,
          approved,
          grantOrigin: turnGrants.current.originOf(source.id, source.blocks, isHabitRun(source.id), source.queuedMessages),
          shownMode: shownModeOf(source),
        });
        const monitorCompletion = (
          anteId: string,
          sessionId: string,
          requestId: string,
          project: string,
          prompt: string,
        ) => {
          const settle = anteCompletionBatches.current!.watch(
            { anteId, turn: sourceTurn, origin: reportOrigin, shownMode },
            requestId,
            sessionId,
            { awaitAcceptance: true },
          );
          return Object.assign(
            (outcome: ControlOutcome) =>
              settle(
                anteSessionCompletionResult({
                  requestId,
                  sessionId,
                  project,
                  prompt,
                  outcome,
                  session: sessionsRef.current.find(
                    (session) => session.id === sessionId,
                  ),
                }),
              ),
            { accept: settle.accept, discard: settle.discard },
          );
        };
        const dismissCompletion = (sessionId: string) => {
          if (!isAnteSession(source.id)) return;
          anteCompletionBatches.current!.dismissSession(source.id, sessionId);
          flushSync(() =>
            setSessions((previous) =>
              previous.map((session) =>
                session.id === source.id
                  ? dismissQueuedAnteSessionCompletion(session, sessionId)
                  : session,
              ),
            ),
          );
        };
        const promise = handleAgentApp(
          source,
          payload.requestId,
          payload.action,
          payload.input,
          {
            start: async (launch, id, placement, notifyAnteId) => {
              const rememberLaunch = () => {
                const created =
                  sessionsRef.current.find((session) => session.id === id) ??
                  existing;
                rememberSession({
                  sessionId: id,
                  cwd: created?.cwd ?? launch.cwd,
                  title: created?.title ?? launch.prompt.trim().slice(0, 300),
                  harness: created?.harness ?? launch.harness,
                  model:
                    created?.model ??
                    resolveModel(launch.harness, launch.model).id,
                });
              };
              const open = sessionsRef.current.find(
                (session) => session.id === id,
              );
              const stored = open ? null : await getSession(id);
              const existing = open ?? stored;
              const previous = existing?.blocks.find(
                (block) => block.appRequestId === id,
              );
              if (previous) {
                if (
                  previous.text !== launch.prompt ||
                  (!launch.draft && !!previous.draft)
                )
                  throw new Error(
                    "Request ID was already used for another session launch",
                  );
                rememberLaunch();
                return;
              }
              if (
                existing?.blocks.some(
                  (block) => block.role === "user" && !block.draft,
                )
              ) {
                rememberLaunch();
                return;
              }
              if (existing && sessionDraftBlock(existing))
                throw new Error("Session ID already has a different draft");
              const onSettled = notifyAnteId
                ? monitorCompletion(
                    notifyAnteId,
                    id,
                    id,
                    launch.cwd,
                    launch.prompt,
                  )
                : undefined;
              try {
                await noteSessionLaunch(id, source.id, sourceAnte?.id ?? habitRunAnte(source.id));
                // Started sessions wait in the sidebar, under the session
                // that started them, until the user opens one. Only an
                // explicit split, or a reveal from a regular session, puts
                // one in the workspace.
                await launchQuickSessionRef.current(
                  launch,
                  id,
                  placement,
                  onSettled,
                  !!placement || (!isAnteSession(source.id) && launch.reveal),
                  launchOrigin,
                  shownMode,
                );
                rememberLaunch();
                onSettled?.accept();
              } catch (error) {
                onSettled?.discard();
                throw error;
              }
            },
            sessions: async (cwd): Promise<AppSessionListing[]> => {
              const stored = await listSessionsByProject(cwd);
              const byId = new Map<string, AppSessionListing>();
              for (const session of stored) {
                if (session.orchestrationLeadId) continue;
                byId.set(session.id, {
                  id: session.id,
                  title: session.title,
                  harness: session.harness,
                  model: session.model,
                  busy: false,
                  hasDraft: !!session.draft,
                  archived: !!session.archived,
                });
              }
              for (const session of sessionsRef.current) {
                if (
                  session.orchestrationLeadId ||
                  isHabitRun(session.id) ||
                  !sameProjectPath(session.cwd, cwd)
                )
                  continue;
                byId.set(session.id, {
                  id: session.id,
                  title: session.title,
                  harness: session.harness,
                  model: session.model,
                  busy: !!session.busy,
                  hasDraft: !!sessionDraftBlock(session),
                  archived: byId.get(session.id)?.archived ?? false,
                });
              }
              return [...byId.values()];
            },
            session: async (id) => {
              const target =
                sessionsRef.current.find((session) => session.id === id) ??
                (await getSession(id));
              return target &&
                !target.orchestrationLeadId &&
                canAccessProject(target.cwd)
                ? target
                : null;
            },
            readConversation: async (target, options) =>
              isAnteSession(target.id)
                ? readAnteConversation(target, options)
                : sessionConversationPage(target, options),
            send: async (id, prompt, requestId, notifyAnteId) => {
              const target = await ensureOpenSessionRef.current(id);
              if (
                !target ||
                target.orchestrationLeadId ||
                !canAccessProject(target.cwd) ||
                orchestrator.run(id)
              )
                throw new Error("Session is unavailable in this project");
              const rememberFollowUp = () => {
                const current =
                  sessionsRef.current.find((session) => session.id === id) ??
                  target;
                rememberSession({
                  sessionId: id,
                  cwd: current.cwd,
                  title: current.title,
                  harness: current.harness,
                  model: current.model,
                });
              };
              const previous = target.blocks.find(
                (block) => block.appRequestId === requestId,
              );
              if (previous) {
                if (previous.text !== prompt)
                  throw new Error(
                    "Request ID was already used with another prompt",
                  );
                if (previous.draft)
                  throw new Error("Request ID belongs to an unsent draft");
                rememberFollowUp();
                return { alreadySubmitted: true };
              }
              if (target.busy)
                throw new Error("Session is busy; try again when it finishes");
              if (sessionDraftBlock(target))
                throw new Error(
                  "Session already has a draft; send or remove it first",
                );
              const onSettled = notifyAnteId
                ? monitorCompletion(
                    notifyAnteId,
                    id,
                    requestId,
                    target.cwd,
                    prompt,
                  )
                : undefined;
              const accepted = onSettled
                ? await submitWithSettlement({
                    submit: (onSettled) =>
                      submitSessionRef.current(id, prompt, [], {
                        appRequestId: requestId,
                        onSettled,
                        verbatim: true,
                        origin: launchOrigin,
                        shownMode,
                      }),
                    onSettled,
                    rejectionMessage:
                      "The monitored follow-up could not start.",
                  })
                : await submitSessionRef.current(id, prompt, [], {
                    appRequestId: requestId,
                    verbatim: true,
                    origin: launchOrigin,
                    shownMode,
                  });
              if (!accepted) {
                onSettled?.discard();
                throw new Error("Session could not accept the follow-up");
              }
              rememberFollowUp();
              onSettled?.accept();
              return { alreadySubmitted: false };
            },
            draft: async (id, prompt, requestId) => {
              const target = await ensureOpenSessionRef.current(id);
              if (
                !target ||
                target.orchestrationLeadId ||
                !canAccessProject(target.cwd) ||
                orchestrator.run(id)
              )
                throw new Error("Session is unavailable in this project");
              const previous = target.blocks.find(
                (block) => block.appRequestId === requestId,
              );
              if (previous) {
                if (previous.text !== prompt)
                  throw new Error(
                    "Request ID was already used with another prompt",
                  );
                return { alreadySaved: true, draft: !!previous.draft };
              }
              if (target.busy)
                throw new Error("Session is busy; try again when it finishes");
              if (sessionDraftBlock(target))
                throw new Error(
                  "Session already has a draft; send or remove it first",
                );
              const saved = flushSync(() =>
                saveDraftRef.current(id, prompt, [], undefined, requestId, true),
              );
              if (!saved) throw new Error("Session could not accept a draft");
              return { alreadySaved: false, draft: true };
            },
            stop: async (id) => {
              if (
                chatHolds.held.has(id)
              )
                throw new Error(
                  "Session is being removed or changing worktrees",
                );
              const target = sessionsRef.current.find(
                (session) => session.id === id,
              );
              if (!target) {
                dismissCompletion(id);
                return;
              }
              if (
                target.orchestrationLeadId ||
                !canAccessProject(target.cwd) ||
                isAnteSession(id) ||
                isHabitRun(id)
              )
                throw new Error("Session is unavailable in this project");
              await flushSync(() => stopSessionRef.current(id));
              flushHarnessEvents();
              dismissCompletion(id);
            },
            remove: async (id, mode) => {
              const target = await ensureOpenSessionRef.current(id);
              if (
                !target ||
                target.orchestrationLeadId ||
                !canAccessProject(target.cwd) ||
                isAnteSession(id) ||
                isHabitRun(id)
              )
                throw new Error("Session is unavailable in this project");
              const removed = await removeSessionRef.current(
                id,
                mode,
                true,
                "cli",
              );
              if (!removed)
                throw new Error(
                  `Session could not be ${mode === "archive" ? "archived" : "deleted"}; another session operation is in progress`,
                );
              dismissCompletion(id);
            },
            worktrees: (cwd) => listWorktrees(cwd),
            createWorktree: (cwd, branch, base, existing) =>
              createWorktree(cwd, branch, base, existing, false),
            notes: () => invoke("notes_list"),
            note: (id) => invoke("notes_get", { id }),
            createNote: async (note) => {
              const saved = await createNoteWithId(note);
              window.dispatchEvent(new Event(NOTES_CHANGED_EVENT));
              return saved;
            },
            changeNote: async (id, change, base) => {
              const saved = await changeNote(id, change, base);
              window.dispatchEvent(new Event(NOTES_CHANGED_EVENT));
              return saved;
            },
            itemTools: appItemTools,
            appTools: {
              openView: (view, options) => openAppViewRef.current(view, options),
              // Agent-started runs never reveal the run or steal focus
              // (same as sessions.start from an agent chat).
              launchAutomation: async (automation, run) => {
                await launchAutomationRef.current(automation, run, false);
              },
            },
            artifacts: () => invoke("artifacts_list"),
            artifact: getArtifact,
            saveArtifact,
            postArtifact: async (sessionId, card) => {
              const latest = sessionsRef.current.find(
                (session) => session.id === sessionId,
              );
              const anchor =
                sourceTurnId ??
                latest?.blocks
                  .slice()
                  .reverse()
                  .find((block) => block.role === "user")?.id;
              if (
                !latest ||
                !anchor ||
                !latest.blocks.some((block) => block.id === anchor)
              )
                throw new Error(
                  "The artifact's conversation turn is no longer available",
                );
              const updated = recordArtifactCard(latest, anchor, card);
              sessionsRef.current = sessionsRef.current.map((session) =>
                session.id === sessionId ? updated : session,
              );
              setSessions(sessionsRef.current);
              if (!isHabitRun(sessionId)) await upsertSession(updated);
            },
            isAnte: (id) => isAnteSession(id),
            projectPaths: () => mobileProjectPaths(),
            primePaths: (extra) => primePhonePaths(mobileProjectPaths(), extra),
            isHabitRun: (id) => isHabitRun(id),
            turnOrigin: (id) => {
              const chat = sessionsRef.current.find((x) => x.id === id);
              return turnGrants.current.originOf(id, chat?.blocks, isHabitRun(id), chat?.queuedMessages);
            },
            chiefAnteId: () => chiefAnteId(),
            antes: createAntesHost({
              session: async (id) =>
                sessionsRef.current.find((x) => x.id === id) ??
                (await getSession(id).catch(() => undefined)),
              writeSoul: async (anteId, text) => {
                const files = await loadAnteFiles(anteId);
                await writeAgentFile(anteId, "SOUL.md", text, files.soulHash);
              },
            }),
            accessScope: (id) => {
              const s = sessionsRef.current.find((x) => x.id === id);
              return decideAccessScope({
                sessionId: id,
                known: !!s,
                isAnte: isAnteSession(id),
                isHabitRun: isHabitRun(id),
                operatorThread: !!s && operatorEnabledInThread(s.blocks),
                alwaysAnte:
                  !!s &&
                  loadAppAccessPolicy() === "always" &&
                  s.harness === "ante",
                turnScope: turnAccessScopeRef.current.get(id),
                launcherHasAccess: () => launchedWithOutputAccess(id),
              });
            },
            isForeground: (id) =>
              isAnteSession(id) || isHabitRun(id) || harnessEvents.isForeground(id),
            anteOf: (id) => {
              const ante =
                anteForSession(id) ?? findAnte(habitRunAnte(id) ?? "");
              return (
                ante && {
                  id: ante.id,
                  projects: isWorkspaceAgent(ante)
                    ? workspaceAgentProjects(
                        loadRecents().map((recent) => recent.path),
                        loadPinnedProjects(),
                        listAntes().flatMap((other) => other.projects),
                      )
                    : ante.projects,
                  showStartedSessionsInSidebar:
                    ante.showStartedSessionsInSidebar,
                  ...(ante.useSidebarFolders
                    ? {
                        folder: {
                          name: anteLook(ante).name,
                          color: ante.color,
                        },
                      }
                    : {}),
                }
              );
            },
            habits: { load: loadHabits, update: updateHabits },
            agentFiles: (anteId) => loadAnteFiles(anteId),
            readAgentFile: (anteId, path) => readAgentFile(anteId, path),
            writeAgentFile: (anteId, path, text, hash) =>
              writeAgentFile(anteId, path, text, hash),
          },
          approved,
        );
        if (!approved) appReceipts.current.remember(key, signature, promise);
        return promise;
      };
    appReplayRef.current = runApp;
    const listening = listen<AppPayload & { id: string }>(
      "ante-control-request",
      ({ payload }) => {
      const handle = async () => {
        if (payload.namespace === "control") {
          return orchestrator.handle(
            payload.sessionId,
            payload.requestId,
            payload.action,
            payload.input,
          );
        }
        if (payload.namespace !== "app")
          throw new Error("Unknown CLI namespace");
        return runApp(payload);
      };
      void handle()
        .then(
          (result) =>
            invoke("control_reply", {
              id: payload.id,
              response: { ok: true, result },
            }),
          (error: unknown) =>
            invoke("control_reply", {
              id: payload.id,
              response: {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              },
            }),
        )
        .catch(console.error);
      },
    );
    return () => {
      void listening.then((unlisten) => unlisten());
    };
  }, []);

  // A visible line in a conversation: what an approval decided on the phone (or the desktop)
  // came to, so the conversation that asked can see it.
  const postSessionNotice = useCallback((sessionId: string, text: string) => {
    const next = sessionsRef.current.map((entry) =>
      entry.id === sessionId
        ? {
            ...entry,
            blocks: [...entry.blocks, { id: crypto.randomUUID(), role: "system", text } as Block],
          }
        : entry,
    );
    sessionsRef.current = next;
    setSessions(next);
  }, []);
  const onApprovalRef = useRef(onApproval);
  onApprovalRef.current = onApproval;

  // Approved phone-origin calls: decided on the phone or the desktop, re-read
  // from Rust, hard-checked again, then run as the app call they queued.
  useEffect(
    () =>
      armApprovalReplay(async (call, approved) => {
        const open =
          sessionsRef.current.find((s) => s.id === call.sourceSessionId) ??
          (await ensureOpenSessionRef.current(call.sourceSessionId));
        if (!open) throw new Error("The session that asked is no longer available");
        return appReplayRef.current?.(
          {
            namespace: "app",
            sessionId: call.sourceSessionId,
            requestId: call.requestId,
            action: call.action,
            input: call.input,
          },
          approved,
        );
      }, (report) => postSessionNotice(report.sessionId, report.text),
      async (id) =>
        sessionsRef.current.some((s) => s.id === id) || !!(await ensureOpenSessionRef.current(id))),
    [postSessionNotice],
  );

  // Tool approvals of phone-started conversations: queued for the phone (and the desktop's
  // Approvals list), decided with their bindings re-checked in Rust, then answered to the harness.
  const phoneToolApprovals = useMemo(
    () =>
      new PhoneToolApprovals({
        sessions: () => sessionsRef.current,
        sessionById: (id) => sessionsRef.current.find((entry) => entry.id === id),
        originOf: (session) =>
          turnGrants.current.originOf(session.id, session.blocks, isHabitRun(session.id), session.queuedMessages),
        capOf: (session) =>
          phoneCap(session, {
            ...phoneBaseContext(),
            projectPaths: mobileProjectPaths(),
            isAnte: isAnteSession(session.id) || isAnteCopy(session.id),
          }),
        isRemote: (session) => isRemoteProjectPath(session.cwd),
        anteIdOf: (session) => anteForSession(session.id)?.id ?? session.id,
        respond: (session, requestId, decision) => onApprovalRef.current(session.id, requestId, decision),
        post: (sessionId, text) => postSessionNotice(sessionId, text),
        api: { requestApproval, getApproval, claimApproval, finishApproval, withdrawApproval },
      }),
    [postSessionNotice],
  );
  useEffect(() => {
    const stop = onApprovalDecided((approval) => {
      if (approval.workflow === "tool") void phoneToolApprovals.decided(approval.id);
    });
    const sweep = window.setInterval(() => void phoneToolApprovals.sweep(), 30_000);
    return () => {
      stop();
      window.clearInterval(sweep);
    };
  }, [phoneToolApprovals]);
  useEffect(() => {
    if (!sessions.some((entry) => entry.busy)) return;
    const timer = window.setTimeout(() => void phoneToolApprovals.sync(), 250);
    return () => window.clearTimeout(timer);
  }, [sessions, phoneToolApprovals]);

  const confirmingOrchestration = useRef(new Set<string>());
  const queueWorkerPanes = useCallback(
    (workers: OrchestrationWorkerDetail[]) => {
      // Finished workers are not open; load stored transcripts before the
      // tabs appear so the pane does not flash the empty state.
      void prepareOrchestrationWorkerDetails(workers, {
        openLead: async (leadId) => {
          if (!focusOpenSession(leadId)) await onSelectHistorySession(leadId);
        },
        openWorker: ensureOpenSession,
        hasSession: (id) =>
          sessionsRef.current.some((session) => session.id === id),
      })
        .then((request) => {
          if (request?.workers.length) setWorkerDetailRequest(request);
        })
        .catch(console.error);
    },
    [ensureOpenSession, focusOpenSession, onSelectHistorySession],
  );
  const onOpenWorkerDetails = useCallback(
    (worker: OrchestrationWorkerDetail) => {
      setInspectedWorkerId(worker.sessionId);
      queueWorkerPanes([worker]);
    },
    [queueWorkerPanes],
  );
  useEffect(() => {
    if (!workerDetailRequest) return;
    const { leadId, workers } = workerDetailRequest;
    const tab = tabs.find((entry) => leafIds(entry.layout).includes(leadId));
    if (!tab) {
      // Still opening: this runs again on the commit that lands the lead. If
      // the lead never arrived at all, drop the request rather than let it
      // fire against some later tab change.
      if (!sessionsRef.current.some((entry) => entry.id === leadId)) {
        setWorkerDetailRequest(null);
      }
      return;
    }
    setWorkerDetailRequest(null);
    // Every agent of a run shares one pane, the way files do: `openEditorTab`
    // focuses an open tab, adds to the pane already beside the lead, or splits
    // one off when there is none.
    const cwd =
      sessionsRef.current.find((entry) => entry.id === leadId)?.cwd ??
      projectCwdRef.current;
    const files = workers.map((worker) =>
      newAgentTab(worker.title, cwd, {
        sessionId: worker.sessionId,
        leadId,
        harness: worker.harness,
      }),
    );
    setTabs((prev) =>
      prev.map((entry) => {
        if (entry.id !== tab.id) return entry;
        const opened = files.reduce(
          (next, file) => openEditorTab(next, file),
          entry,
        );
        // Leave the first worker focused so View agents lands on the start
        // of the run rather than the last tab added.
        return files[0] ? openEditorTab(opened, files[0]) : opened;
      }),
    );
    setActiveTabId(tab.id);
    setComposerFocused(false);
  }, [tabs, workerDetailRequest]);
  const orchestrationWorkers = useMemo(
    () => ({
      selectedId: inspectedWorkerId,
      inspect: setInspectedWorkerId,
      openDetails: onOpenWorkerDetails,
    }),
    [inspectedWorkerId, onOpenWorkerDetails],
  );
  const updateOrchestrationCard = useCallback(
    (leadId: string, blockId: string, proposal: OrchestrationProposal) => {
      const next = sessionsRef.current.map((session) =>
        session.id === leadId
          ? withOrchestrationProposal(session, blockId, proposal)
          : session,
      );
      sessionsRef.current = next;
      setSessions(next);
      return next.find((session) => session.id === leadId);
    },
    [],
  );
  const orchestrationActions = useMemo(
    () => ({
      open: onOpenApprovalSession,
      openAgents: queueWorkerPanes,
      update: (
        leadId: string,
        blockId: string,
        edited: OrchestrationProposal,
      ) => {
        const session = sessionsRef.current.find(
          (entry) => entry.id === leadId,
        );
        const proposal = session?.blocks.find(
          (block) => block.id === blockId,
        )?.orchestration;
        if (
          !session ||
          session.busy ||
          proposal?.status !== "ready" ||
          confirmingOrchestration.current.has(leadId)
        )
          return;
        // Keep the discovered catalog authoritative while allowing task and parallelism edits.
        const settings = validateOrchestrationSettings({
          ...proposal.settings,
          maxWorkers: edited.settings.maxWorkers,
        });
        updateOrchestrationCard(leadId, blockId, {
          ...proposal,
          settings,
          tasks: edited.tasks,
        });
      },
      confirm: async (leadId: string, blockId: string) => {
        if (confirmingOrchestration.current.has(leadId)) return;
        confirmingOrchestration.current.add(leadId);
        let proposal: OrchestrationProposal | undefined;
        try {
          await orchestrator.hydrate(leadId);
          const session = sessionsRef.current.find(
            (entry) => entry.id === leadId,
          );
          proposal = session?.blocks.find(
            (block) => block.id === blockId,
          )?.orchestration;
          if (!session || session.busy || proposal?.status !== "ready")
            throw new Error(
              "Wait for the proposal to finish before confirming.",
            );
          if (
            session.harness !== proposal.author.harness ||
            session.model !== proposal.author.model
          )
            throw new Error(
              "The lead model has changed. Switch back to the model shown on this card, or generate a new proposal.",
            );
          const starting = updateOrchestrationCard(leadId, blockId, {
            ...proposal,
            status: "starting",
          })!;
          // Save the edited card before anything can execute.
          await upsertSession(starting);
          await orchestrator.startApproved(leadId, blockId, proposal);
          updateOrchestrationCard(leadId, blockId, {
            ...proposal,
            status: "approved",
          });
        } catch (error) {
          if (proposal)
            updateOrchestrationCard(leadId, blockId, {
              ...proposal,
              status: "ready",
            });
          throw error;
        } finally {
          confirmingOrchestration.current.delete(leadId);
        }
      },
      retry: (leadId: string, blockId: string) => {
        const session = sessionsRef.current.find(
          (entry) => entry.id === leadId,
        );
        const proposal = session?.blocks.find(
          (block) => block.id === blockId,
        )?.orchestration;
        if (!session || session.busy || !proposal) return;
        const resend = proposalResend(session, blockId, proposal);
        void sendsWithoutMissing(resend).then((sends) => {
          if (!sends) return;
          // The question can stay open for long.
          const now = sessionsRef.current.find((entry) => entry.id === leadId);
          const card = now?.blocks.find((block) => block.id === blockId)?.orchestration;
          if (!now || now.busy || card !== proposal) return;
          const { text, attachments, missing: _missing, ...sent } = resend;
          onSubmit(leadId, text, attachments, { ...sent, origin: "desktop", orchestrationRetry: proposal });
        });
      },
    }),
    [
      onOpenApprovalSession,
      queueWorkerPanes,
      onSubmit,
      sendsWithoutMissing,
      updateOrchestrationCard,
    ],
  );

  const onExportSession = useCallback(
    async (sessionId: string, opts: { toolOutput: boolean }) => {
      try {
        const session =
          sessionsRef.current.find((entry) => entry.id === sessionId) ??
          (await readSession(sessionId));
        if (!session) throw new Error("This conversation is no longer available.");
        await exportChatAsMarkdown(session, opts);
      } catch (error) {
        void message(`Could not export this conversation.\n\n${errorText(error)}`, {
          title: "Ante Desktop",
          kind: "error",
        });
      }
    },
    [],
  );

  const onSelectLiveAgent = useCallback(
    (sessionId: string) => {
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      onOpenApprovalSession(sessionId);
    },
    [onOpenApprovalSession],
  );

  const orderedTitleTabs: TitleTab[] = orderByIds(
    [
      ...deckProjectTabs.map((tab) =>
        toTitleTab(tab, sessions, dirtyFiles, unseenFinishedIds),
      ),
      ...(insetLayout
        ? openAppViews
            .filter((view) => view !== "notes" || notesEnabled)
            .map((view): TitleTab => ({
              id: appViewTabId(view),
              appView: view,
              project: "",
              title: APP_VIEW_LABELS[view],
              more: [],
              sessionCount: 0,
              harnesses: [],
              busyHarnesses: [],
              files: [],
            }))
        : []),
      ...shownAnteTabs.flatMap((anteId): TitleTab[] => {
        const ante = findAnte(anteId);
        // Like the sidebar's Antes, an Ante's tab shows in the projects it
        // works on; it keeps its place for when the project comes back.
        if (!ante || !anteWorksOn(ante, sidebarCwd)) return [];
        const look = anteLook(ante);
        const session = ante.sessionId
          ? sessions.find((entry) => entry.id === ante.sessionId)
          : undefined;
        return [
          {
            id: anteTabId(anteId),
            ante: {
              id: anteId,
              mascot: look.mascot,
              color: look.color,
              status: session ? anteState(session).status : "idle",
            },
            project: "",
            title: look.name,
            more: [],
            sessionCount: 0,
            harnesses: [],
            busyHarnesses: [],
            files: [],
          },
        ];
      }),
    ],
    insetLayout ? titleTabOrder : [],
  );
  // Like a browser, an Ante or app tab can be the only tab. The project's lone
  // blank session tab stays underneath, out of the strip, until closing the
  // last of them shows it again.
  const shownViewTabId = settingsOpen
    ? undefined
    : anteCovers
      ? anteViewTabId
      : activeAppView
        ? appViewTabId(activeAppView)
        : undefined;
  const placeholderTab =
    insetLayout &&
    shownViewTabId &&
    orderedTitleTabs.some((tab) => tab.id === shownViewTabId) &&
    deckProjectTabs.length === 1 &&
    isBlankWorkspaceTab(deckProjectTabs[0], sessions)
      ? deckProjectTabs[0].id
      : undefined;
  const nextTitleTabs = placeholderTab
    ? orderedTitleTabs.filter((tab) => tab.id !== placeholderTab)
    : orderedTitleTabs;
  tabProjectsRef.current = new Map(
    nextTitleTabs.map((tab) => [tab.id, tab.project]),
  );
  const titleTabsRef = useRef(nextTitleTabs);
  if (!titleTabsEqual(titleTabsRef.current, nextTitleTabs)) {
    titleTabsRef.current = nextTitleTabs;
  }
  const titleTabs = titleTabsRef.current;

  // `history` now spans every visited project; consumers that expect the
  // current project only get this slice.
  const projectHistory = useMemo(
    () => history.filter((entry) => sameProjectPath(entry.cwd, sidebarCwd)),
    [history, sidebarCwd],
  );

  const sidebarHistoryRows = useMemo(
    () =>
      historyWithLiveSessions(
        history,
        // A habit's hidden run is never one of the project's chats.
        promptableSessions,
        sidebarCwd,
        {
          ...(projectBranches?.current
            ? { branch: projectBranches.current }
            : {}),
          ...(sidebarCwd && sidebarCwd !== "~"
            ? { repo: projectName(sidebarCwd) }
            : {}),
        },
        orchestrationRuns,
      ),
    [
      history,
      projectBranches,
      promptableSessions,
      sidebarCwd,
      orchestrationRuns,
    ],
  );
  const sidebarHistory = useStableValue(
    sidebarHistoryRows,
    sameSessionSummaries,
  );
  const {
    unseen: inboxUnseen,
    linkedSessionUpdateIds,
    linkedSessionUpdates,
  } = useInboxActivity(recents, sidebarCwd, sidebarHistory, {
    onAppeared: onInboxAppeared,
    scopeProject: appViewScope,
  });
  linkedSessionUpdatesRef.current = linkedSessionUpdates;
  const inboxRelatedSessions = useMemo(() => {
    const byId = new Map<string, SessionSummary>();
    for (const session of storedLinkedSessions) byId.set(session.id, session);
    for (const session of history) {
      if (session.linkedWorkItem) byId.set(session.id, session);
    }
    for (const session of sessions) {
      if (session.inboxAsk || !session.linkedWorkItem) continue;
      const current = byId.get(session.id);
      const summary = summaryFromSession(session);
      byId.set(
        session.id,
        current
          ? {
              ...current,
              harness: summary.harness,
              model: summary.model,
              runtimeMode: summary.runtimeMode,
              title: summary.title,
              cwd: summary.cwd,
              linkedWorkItem: summary.linkedWorkItem,
            }
          : summary,
      );
    }
    return [...byId.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
  }, [history, sessions, storedLinkedSessions]);
  const repairSessions = useMemo(
    () => ciRepairSessions(history, sessions),
    [history, sessions],
  );
  const openProjectSessionRows = useMemo(
    () =>
      sessions
        .filter(
          (session) =>
            !session.inboxAsk &&
            !session.ephemeral &&
            !session.orchestrationLeadId &&
            sameProjectPath(session.cwd, sidebarCwd),
        )
        .map((session) =>
          summaryFromSession(session, {
            ...(projectBranches?.current
              ? { branch: projectBranches.current }
              : {}),
            ...(sidebarCwd && sidebarCwd !== "~"
              ? { repo: projectName(sidebarCwd) }
              : {}),
          }),
        ),
    [projectBranches, sessions, sidebarCwd],
  );
  const openProjectSessions = useStableValue(
    openProjectSessionRows,
    sameSessionSummaries,
  );

  const onToggleSessionSidebar = useCallback(() => {
    if (settingsOpenRef.current) {
      setSettingsRailOpen((open) => !open);
      return;
    }
    setSessionSidebarOpen((open) => {
      const next = !open;
      saveSessionSidebarOpen(next);
      return next;
    });
  }, []);

  // The inset layout has no project rail, so its sidebar takes the primary
  // toggle.
  const onToggleSidebar = useCallback(() => {
    if (settingsOpenRef.current) {
      setSettingsRailOpen((open) => !open);
      return;
    }
    if (insetLayout) {
      onToggleSessionSidebar();
      return;
    }
    setProjectRailOpen((open) => {
      const next = !open;
      saveProjectRailOpen(next);
      return next;
    });
  }, [insetLayout, onToggleSessionSidebar]);

  // The inset layout's sidebar already answers the primary toggle, so the
  // session sidebar's shortcut takes the right panel instead.
  const rightPanelToggleRef = useRef<(() => void) | null>(null);
  const onToggleSessionSidebarShortcut = useCallback(() => {
    if (insetLayout) {
      rightPanelToggleRef.current?.();
      return;
    }
    onToggleSessionSidebar();
  }, [insetLayout, onToggleSessionSidebar]);

  const onToggleProjectRail = useCallback(() => {
    if (settingsOpenRef.current) {
      setSettingsRailOpen((open) => !open);
      return;
    }
    setProjectRailOpen((open) => {
      const next = !open;
      saveProjectRailOpen(next);
      return next;
    });
  }, []);

  const onGoToFile = useCallback(() => {
    setSearchViewOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setMarketsViewOpen(false);
    setFilePickerInitialQuery("");
    setFilePickerResetToken((token) => token + 1);
    setFilePickerOpen(true);
  }, []);
  const onOpenCommandPalette = useCallback(() => {
    setSearchViewOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setMarketsViewOpen(false);
    setFilePickerInitialQuery(">");
    setFilePickerResetToken((token) => token + 1);
    setFilePickerOpen(true);
  }, []);
  const onReload = useCallback(() => void reloadWorkspaceWindow(), []);

  const onFindInProject = useCallback(() => {
    setSearchViewOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setMarketsViewOpen(false);
    setSidebarTab("files");
    setFilesSearchOpen(true);
    setSearchFocusToken((token) => token + 1);
  }, []);

  const onOpenSearch = useCallback(() => {
    workspaceNavigation.cancel();
    startTransition(() => {
      // With the Ante closed in the same commit, no frame shows the
      // workspace tab between the two views.
      closeAnteView();
      rememberAppView("search");
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      setSearchViewOpen(true);
      setSearchViewFocusToken((token) => token + 1);
    });
  }, []);

  const onLeaveSearch = useCallback(() => {
    setSearchViewOpen(false);
  }, []);

  const onOpenInbox = useCallback(() => {
    workspaceNavigation.cancel();
    startTransition(() => {
      closeAnteView();
      rememberAppView("inbox");
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      setInboxViewOpen(true);
    });
  }, []);

  const onOpenLinkedWorkItem = useCallback(
    (item: LinkedWorkItem, sessionId: string) => {
      const request = linkedWorkItemPanelRequest.current + 1;
      linkedWorkItemPanelRequest.current = request;
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      setInboxViewOpen(false);
      const cwd =
        sessionsRef.current.find((session) => session.id === sessionId)?.cwd ??
        history.find((session) => session.id === sessionId)?.cwd ??
        sidebarCwd;
      void onSelectHistorySession(sessionId).then(() => {
        if (linkedWorkItemPanelRequest.current !== request) return;
        if (!sessionsRef.current.some((session) => session.id === sessionId)) {
          return;
        }
        setLinkedWorkItemPanels((current) => {
          const next = new Map(current);
          // Reinsert the panel so it wins if this workspace tab contains
          // multiple sessions with remembered panels.
          next.delete(sessionId);
          next.set(sessionId, { item, sessionId, cwd });
          return next;
        });
      });
    },
    [history, onSelectHistorySession, sidebarCwd],
  );

  const onLeaveInbox = useCallback(() => {
    setInboxViewOpen(false);
  }, []);

  const onOpenInboxSession = useCallback(
    (sessionId: string) => {
      setInboxViewOpen(false);
      const cwd =
        sessionsRef.current.find((session) => session.id === sessionId)?.cwd ??
        history.find((session) => session.id === sessionId)?.cwd;
      setSidebarTab("sessions", cwd);
      void onSelectHistorySession(sessionId);
    },
    [history, onSelectHistorySession],
  );

  const onRepairChecks = useCallback(
    async (item: InboxItem, request: CiRepairRequest, sessionId?: string) => {
      const cwd = item.projectPath;
      if (!cwd) throw new Error("Choose a local project for this PR first.");
      let session = sessionId ? await ensureOpenSession(sessionId) : undefined;
      if (
        sessionId &&
        (!session ||
          session.inboxAsk ||
          session.orchestrationLeadId ||
          !sameProjectPath(session.cwd, cwd))
      ) {
        throw new Error("Choose a chat from this project.");
      }
      if (
        session &&
        (session.busy || session.pendingSwitch || isPreparingHandoff(session))
      ) {
        throw new Error(
          "This chat is busy. Choose another chat or start a new one.",
        );
      }
      if (!session) {
        session = {
          ...newDefaultSession(cwd, sessionDefaults?.runtimeMode),
          title: `Fix CI #${item.number}: ${item.title}`,
          linkedWorkItem: linkedWorkItemFromInboxItem(item) ?? undefined,
        };
        const next = [...sessionsRef.current, session];
        sessionsRef.current = next;
        setSessions(next);
      }
      const repairSessionId = session.id;
      trackCiRepair(cwd, request, repairSessionId, (settle) =>
        onSubmit(repairSessionId, request.text, [], {
          origin: "desktop",
          ciRepair: request,
          noteCard: undefined,
          handoffCard: undefined,
          onSettled: (outcome) => settle(outcome.status),
        }),
      );
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setSearchViewOpen(false);
      setSidebarTab("sessions", cwd);
      await onSelectHistorySession(session.id);
    },
    [
      ensureOpenSession,
      onSubmit,
      onSelectHistorySession,
      sessionDefaults?.runtimeMode,
    ],
  );

  const onStartCleanupFix = useCallback(
    async (request: CleanupFixRequest) => {
      const session = {
        ...newDefaultSession(request.cwd, sessionDefaults?.runtimeMode),
        title: request.title,
        worktreeCwd: request.worktreePath,
      };
      const next = [...sessionsRef.current, session];
      sessionsRef.current = next;
      setSessions(next);
      onSubmit(session.id, request.prompt, [], { origin: "desktop" });
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setSearchViewOpen(false);
      setSidebarTab("sessions", request.cwd);
      await onSelectHistorySession(session.id);
    },
    [onSubmit, onSelectHistorySession, sessionDefaults?.runtimeMode],
  );

  const onOpenNotes = useCallback(() => {
    workspaceNavigation.cancel();
    if (!loadNotesEnabled()) return;
    startTransition(() => {
      closeAnteView();
      rememberAppView("notes");
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      setNotesViewOpen(true);
    });
  }, []);

  const onLeaveNotes = useCallback(() => {
    setNotesViewOpen(false);
  }, []);

  const onOpenAutomations = useCallback(() => {
    workspaceNavigation.cancel();
    startTransition(() => {
      closeAnteView();
      rememberAppView("automations");
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setMarketsViewOpen(false);
      setAutomationsViewOpen(true);
    });
  }, []);

  const onOpenMarkets = useCallback(() => {
    workspaceNavigation.cancel();
    startTransition(() => {
      closeAnteView();
      rememberAppView("markets");
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(true);
    });
  }, []);

  // I-3: agent `views.open` / `markets.open` (and menu quick actions).
  openAppViewRef.current = (view, options) => {
    if (view === "markets" && options?.coin) {
      const coin = options.coin;
      setMarketsFocus((current) => ({ coin, address: null, token: (current?.token ?? 0) + 1 }));
    }
    const open = {
      search: onOpenSearch,
      inbox: onOpenInbox,
      notes: onOpenNotes,
      automations: onOpenAutomations,
      markets: onOpenMarkets,
    };
    open[view]();
  };

  useEffect(() => {
    const onLink = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (typeof id === "string") void selectHistorySessionRef.current(id);
    };
    window.addEventListener(OPEN_SESSION_LINK_EVENT, onLink);
    return () => window.removeEventListener(OPEN_SESSION_LINK_EVENT, onLink);
  }, []);

  useMarketsAlertOpen((target) => {
    setMarketsFocus((current) => ({ ...target, token: (current?.token ?? 0) + 1 }));
    onOpenMarkets();
  });

  const onLeaveMarkets = useCallback(() => {
    setMarketsViewOpen(false);
  }, []);

  // Open an editable draft in a fresh chat. Leave existing drafts alone
  // and let the user decide whether to send it.
  const onDraftNewChat = useCallback(
    (prompt: string) => {
      if (anteViewIdRef.current) closeAnteView();
      const sessionId = onNew();
      setComposerDraft(sessionId, prompt);
      setComposerFocusToken((token) => token + 1);
    },
    [closeAnteView, onNew],
  );

  const onLeaveAutomations = useCallback(() => {
    setAutomationsViewOpen(false);
    setMarketsViewOpen(false);
  }, []);

  const onOpenAutomationSession = useCallback(
    async (sessionId: string) => {
      const session = await ensureOpenSession(sessionId);
      if (!session) {
        if (await revealInOtherWindow(sessionId)) return;
        throw new Error("This conversation is no longer available.");
      }
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setSettingsOpen(false);
      setFilePickerOpen(false);
      setSidebarTab("sessions", session.cwd);
      setProjectCwd(session.cwd);
      setRecents(rememberProject(session.cwd));
      await onSelectHistorySession(sessionId);
    },
    [ensureOpenSession, onSelectHistorySession],
  );

  const openSettings = useCallback(
    (section?: SettingsSectionId, anchor?: SettingsAnchor) => {
      workspaceNavigation.cancel();
      if (!settingsOpenRef.current) {
        settingsReturnViewRef.current = {
          search: searchViewOpenRef.current,
          inbox: inboxViewOpenRef.current,
          notes: notesViewOpenRef.current,
          automations: automationsViewOpenRef.current,
          markets: marketsViewOpenRef.current,
        };
      }
      startTransition(() => {
        setFilePickerOpen(false);
        setSearchViewOpen(false);
        setInboxViewOpen(false);
        setNotesViewOpen(false);
        setAutomationsViewOpen(false);
        setMarketsViewOpen(false);
        if (section) {
          setSettingsSection(section);
          saveSettingsSection(section);
        }
        setSettingsAnchor(anchor ?? null);
        setNotificationProjectPath(null);
        setSettingsOpen(true);
      });
    },
    [],
  );

  const onOpenSettings = useCallback(() => openSettings(), [openSettings]);
  useEffect(() => {
    const openConnections = () => openSettings("connections");
    window.addEventListener(OPEN_CONNECTIONS_EVENT, openConnections);
    return () =>
      window.removeEventListener(OPEN_CONNECTIONS_EVENT, openConnections);
  }, [openSettings]);
  const [remoteProjectDialogOpen, setRemoteProjectDialogOpen] = useState(false);
  const remoteMachinesOn = useRemoteMachinesEnabled();
  useEffect(() => {
    const open = () => setRemoteProjectDialogOpen(true);
    window.addEventListener(OPEN_REMOTE_PROJECT_EVENT, open);
    return () => window.removeEventListener(OPEN_REMOTE_PROJECT_EVENT, open);
  }, []);

  useEffect(() => {
    const onOpenAnteAccounts = () => openSettings("ante");
    window.addEventListener(OPEN_ANTE_ACCOUNTS_EVENT, onOpenAnteAccounts);
    return () =>
      window.removeEventListener(OPEN_ANTE_ACCOUNTS_EVENT, onOpenAnteAccounts);
  }, [openSettings]);

  useEffect(() => {
    const onOpenMcp = () => openSettings("mcp");
    window.addEventListener("ante-desktop:open-mcp-settings", onOpenMcp);
    return () =>
      window.removeEventListener("ante-desktop:open-mcp-settings", onOpenMcp);
  }, [openSettings]);

  const onOpenNotificationSettings = useCallback(
    (path?: string) => {
      openSettings("inbox", "project-notifications");
      setNotificationProjectPath(path ?? null);
      setNotificationSettingsRequest((request) => request + 1);
    },
    [openSettings],
  );

  // I-4: right-click quick actions (rail, sidebar, title tabs) and menu bar.
  // Every intent field has an effect (`applyAppViewIntent`).
  const onAppViewIntent = useCallback(
    (intent: AppViewIntent) => {
      applyAppViewIntent(intent, {
        launchAutomation: (automation, run) =>
          void launchAutomation(automation, run, true).catch(() => undefined),
        openSettings: (section) => openSettings(section),
        focusNotes: ({ board, itemId }) =>
          setNotesFocus((current) => ({
            token: (current?.token ?? 0) + 1,
            board,
            ...(itemId ? { itemId } : {}),
          })),
        focusMarkets: (coin) =>
          setMarketsFocus((current) => ({ coin, address: null, token: (current?.token ?? 0) + 1 })),
        newAutomation: () =>
          setAutomationsFocus((current) => ({
            token: (current?.token ?? 0) + 1,
            newAutomation: true,
          })),
        // `newTab`: app views are single instances, and opening one always
        // opens (or selects) its own title tab in the tabbed layout, so it
        // needs nothing extra; without title tabs the view simply opens.
        openView: (view) => {
          if (view === "inbox") onOpenInbox();
          else if (view === "notes") onOpenNotes();
          else if (view === "automations") onOpenAutomations();
          else onOpenMarkets();
        },
      });
    },
    [launchAutomation, onOpenAutomations, onOpenInbox, onOpenMarkets, onOpenNotes, openSettings],
  );

  useMenuBarActions({
    onNewSession: () => actions.current.onNewFocused(),
    onPanel: (a) =>
      void openPluginPanel(a.cwd, a.pluginId, a.panelId).catch((e) =>
        setMenuBarError(String(e)),
      ),
    onIntent: onAppViewIntent,
    onError: (error) => {
      console.warn("menu bar:", error);
      setMenuBarError(error);
    },
  });

  const onOpenInboxIntegrations = useCallback(
    (source: ConnectableInboxSource) => openSettings("inbox", source),
    [openSettings],
  );

  const onCloseSettings = useCallback(() => {
    const returnView = settingsReturnViewRef.current;
    setSearchViewOpen(returnView.search);
    setInboxViewOpen(returnView.inbox);
    setNotesViewOpen(returnView.notes && loadNotesEnabled());
    setAutomationsViewOpen(returnView.automations);
    setMarketsViewOpen(returnView.markets);
    setSettingsOpen(false);
  }, []);

  const onSelectSettingsSection = useCallback((section: SettingsSectionId) => {
    setSettingsSection(section);
    saveSettingsSection(section);
  }, []);

  const onOpenArchivedSession = useCallback(
    (sessionId: string) => {
      setSettingsOpen(false);
      void onSelectHistorySession(sessionId);
    },
    [onSelectHistorySession],
  );

  const onRailBack = useCallback(() => {
    if (settingsOpen) {
      onCloseSettings();
      return;
    }
    if (searchViewOpen) {
      setSearchViewOpen(false);
      return;
    }
    if (inboxViewOpen) {
      setInboxViewOpen(false);
      return;
    }
    if (notesViewOpen) {
      setNotesViewOpen(false);
      return;
    }
    if (automationsViewOpen) {
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      return;
    }
    if (marketsViewOpen) {
      setMarketsViewOpen(false);
      return;
    }
    if (anteViewIdRef.current) {
      closeAnteView();
      setComposerFocused(true);
      return;
    }
    onVisitBack();
  }, [
    onCloseSettings,
    onVisitBack,
    closeAnteView,
    searchViewOpen,
    settingsOpen,
    inboxViewOpen,
    notesViewOpen,
    automationsViewOpen,
    marketsViewOpen,
  ]);

  const onRailForward = useCallback(() => {
    setSearchViewOpen(false);
    setSettingsOpen(false);
    setInboxViewOpen(false);
    setNotesViewOpen(false);
    setAutomationsViewOpen(false);
    setMarketsViewOpen(false);
    onVisitForward();
  }, [onVisitForward]);

  useEffect(() => {
    if (sidebarTab === "inbox") setSidebarTab("sessions");
  }, [sidebarTab]);

  useEffect(() => {
    if (!dockVisible) setProjectTerminalFocused(false);
  }, [dockVisible]);

  const openFilePaths = useMemo(() => {
    const paths: string[] = [];
    const seen = new Set<string>();
    for (const tab of tabs) {
      for (const pane of tab.editorPanes) {
        for (const file of pane.files) {
          if (!isFilesystemTab(file) || seen.has(file.path)) continue;
          seen.add(file.path);
          paths.push(file.path);
        }
      }
    }
    return paths;
  }, [tabs]);

  useEffect(() => {
    void invoke("set_traffic_lights_visible", { visible: true }).catch(
      () => {},
    );
  }, []);

  const onSessionNavigationOrder = useCallback((ids: readonly string[]) => {
    sessionNavigationIdsRef.current = ids;
  }, []);

  const onNavigateSessionList = useCallback(
    (delta: number, inCurrentTab = false) => {
      const activeWorkspace = tabsRef.current.find(
        (entry) => entry.id === activeTabIdRef.current,
      );
      if (!activeWorkspace || activeWorkspace.diffFocused) return;
      const current = sessionsRef.current.find(
        (session) => session.id === activeWorkspace.focusedId,
      );
      if (!current) return;
      const remoteProject = isRemoteProjectPath(current.cwd);
      const navigationId = remoteProject
        ? remoteSessionFor(current.id)
        : current.id;
      if (!navigationId) return;

      const next = adjacentItemId(
        sessionNavigationIdsRef.current,
        navigationId,
        delta,
      );
      if (!next || next === navigationId) return;
      if (remoteProject) {
        if (inCurrentTab) {
          rememberRemoteSession(current.id, next);
          setComposerFocused(true);
        } else {
          onSelectRemoteSession(current.cwd, next);
        }
        return;
      }
      // Stepping gives no hover to warm the transcript, so load the one a
      // further step away once this switch has its own session.
      const prefetchAhead = () => {
        const ahead = adjacentItemId(
          sessionNavigationIdsRef.current,
          next,
          delta,
        );
        if (ahead && ahead !== current.id) onPrefetchHistorySession(ahead);
      };
      if (!inCurrentTab) {
        void onSelectHistorySession(next).then(prefetchAhead);
        return;
      }
      const activeTabId = activeWorkspace.id;
      const focusedId = current.id;
      void ensureOpenSession(next).then((session) => {
        prefetchAhead();
        if (!session) {
          void revealInOtherWindow(next);
          return;
        }
        if (session.inboxAsk) return;
        if (activeTabIdRef.current !== activeTabId) return;
        const currentTab = tabsRef.current.find(
          (tab) => tab.id === activeTabId,
        );
        if (currentTab?.focusedId !== focusedId) return;
        // The groups on top of the list have other projects' chats too. Such a
        // chat opens in its own project, not in this one's tab.
        if (!sameProjectPath(session.cwd, current.cwd)) {
          void onSelectHistorySession(next);
          return;
        }
        setTabs(
          (prev) =>
            switchSessionInTab(prev, activeTabId, focusedId, next) ?? prev,
        );
        setComposerFocused(true);
        const linkedUpdate = linkedSessionUpdatesRef.current.get(next);
        if (linkedUpdate) revealLinkedSessionUpdate(next, linkedUpdate);
      });
    },
    [
      ensureOpenSession,
      onPrefetchHistorySession,
      onSelectHistorySession,
      onSelectRemoteSession,
      revealLinkedSessionUpdate,
    ],
  );

  const onNavigateProjectList = useCallback(
    (delta: number) => {
      const current = normalizeProjectPath(projectCwdRef.current);
      const ids = projectRailItems(loadRecents(), current).map(
        (project) => project.path,
      );
      const next = adjacentItemId(ids, current, delta);
      if (!next || sameProjectPath(next, current)) return;
      noteProjectStep(next, delta);
      onSelectProject(next);
    },
    [onSelectProject],
  );

  const onSelectTitleTab = useCallback(
    (id: string) => {
      const anteId = anteForTab(id);
      if (anteId) {
        void onOpenAnte(anteId);
        return;
      }
      const view = appViewForTab(id);
      if (view) {
        const open = {
          search: onOpenSearch,
          inbox: onOpenInbox,
          notes: onOpenNotes,
          automations: onOpenAutomations,
          markets: onOpenMarkets,
        };
        open[view]();
        return;
      }
      setSearchViewOpen(false);
      setSettingsOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setMarketsViewOpen(false);
      activateTab(id);
    },
    [
      activateTab,
      onOpenAnte,
      onOpenSearch,
      onOpenInbox,
      onOpenNotes,
      onOpenAutomations,
      onOpenMarkets,
    ],
  );

  displayedTabNavigation.current = {
    tabs: insetLayout ? titleTabs : [],
    activeId: settingsOpen
      ? ""
      : anteCovers
        ? (anteViewTabId ?? "")
        : activeAppView
          ? appViewTabId(activeAppView)
          : activeTabId,
    select: onSelectTitleTab,
  };

  const onCloseAppView = useCallback((view: AppView, selectNeighbor = true) => {
    const navigation = displayedTabNavigation.current;
    const nextId = selectNeighbor
      ? nextDisplayedTabAfterClose(
          navigation.tabs,
          navigation.activeId,
          appViewTabId(view),
        )
      : undefined;
    startTransition(() => {
      setOpenAppViews((current) => current.filter((entry) => entry !== view));
      setTitleTabOrder((current) =>
        current.filter((id) => id !== appViewTabId(view)),
      );
      if (view === "search") setSearchViewOpen(false);
      if (view === "inbox") setInboxViewOpen(false);
      if (view === "notes") setNotesViewOpen(false);
      if (view === "automations") setAutomationsViewOpen(false);
      if (view === "markets") setMarketsViewOpen(false);
      if (nextId) navigation.select?.(nextId);
    });
  }, []);
  /** Closing an Ante's tab puts its view away when it is the one shown. */
  const onCloseAnteTab = useCallback(
    (anteId: string, selectNeighbor = true) => {
      const navigation = displayedTabNavigation.current;
      const id = anteTabId(anteId);
      const showing = navigation.activeId === id;
      const nextId =
        selectNeighbor && showing
          ? nextDisplayedTabAfterClose(navigation.tabs, navigation.activeId, id)
          : undefined;
      startTransition(() => {
        setOpenAnteTabs((current) =>
          current.filter((entry) => entry !== anteId),
        );
        setTitleTabOrder((current) => current.filter((entry) => entry !== id));
        if (nextId) navigation.select?.(nextId);
        else if (showing) closeAnteView();
      });
    },
    [closeAnteView],
  );
  const closeViewTab = useCallback(
    (id: string, selectNeighbor?: boolean) => {
      const view = appViewForTab(id);
      if (view) onCloseAppView(view, selectNeighbor);
      const anteId = anteForTab(id);
      if (anteId) onCloseAnteTab(anteId, selectNeighbor);
    },
    [onCloseAppView, onCloseAnteTab],
  );
  const onCloseDisplayedTab = useCallback(
    (id: string) => {
      if (isViewTab(id)) closeViewTab(id);
      else onCloseTitleTab(id);
    },
    [closeViewTab, onCloseTitleTab],
  );
  const onCloseDisplayedTabs = useCallback(
    (ids: string[], fallbackId: string) => {
      const navigation = displayedTabNavigation.current;
      const closing = new Set(ids);
      const workspaceIds = ids.filter((id) => !isViewTab(id));
      startTransition(() => {
        for (const id of ids) {
          if (isViewTab(id)) closeViewTab(id, false);
        }
        if (workspaceIds.length > 0) {
          // Kept from a view tab, the workspace beneath falls back to one of
          // this project's shown tabs that stays open; with none left, Close
          // All keeps a blank one rather than reaching into another project.
          const workspaceFallback = isViewTab(fallbackId)
            ? [
                activeTabIdRef.current,
                ...navigation.tabs.map((tab) => tab.id),
              ].find(
                (id) =>
                  !closing.has(id) &&
                  !isViewTab(id) &&
                  navigation.tabs.some((tab) => tab.id === id),
              )
            : fallbackId;
          if (workspaceFallback) onCloseTabs(workspaceIds, workspaceFallback);
          else onCloseEveryTab(workspaceIds);
        }
        if (closing.has(navigation.activeId)) navigation.select?.(fallbackId);
      });
    },
    [closeViewTab, onCloseTabs, onCloseEveryTab],
  );
  const onCloseAllDisplayedTabs = useCallback(
    (ids: readonly string[]) => {
      startTransition(() => {
        for (const id of ids) {
          if (isViewTab(id)) closeViewTab(id, false);
        }
        onCloseEveryTab(ids.filter((id) => !isViewTab(id)));
      });
    },
    [closeViewTab, onCloseEveryTab],
  );
  const onReorderDisplayedTabs = useCallback(
    (ids: string[], movedId?: string) => {
      setTitleTabOrder((current) =>
        mergeOrderedSubset(
          current.map((id) => ({ id })),
          ids.map((id) => ({ id })),
        ).map((tab) => tab.id),
      );
      onReorderTabs(
        ids.filter((id) => !isViewTab(id)),
        isViewTab(movedId ?? "") ? undefined : movedId,
      );
    },
    [onReorderTabs],
  );
  const onCloseVisibleTab = useCallback(() => {
    if (insetLayout && anteCovers && anteViewTabId) closeViewTab(anteViewTabId);
    else if (insetLayout && activeAppView) onCloseAppView(activeAppView);
    else onCloseFocused();
  }, [
    insetLayout,
    anteCovers,
    anteViewTabId,
    activeAppView,
    closeViewTab,
    onCloseAppView,
    onCloseFocused,
  ]);
  const onCycleVisibleTab = useCallback(
    (delta: number) => {
      if (!insetLayout) {
        (delta > 0 ? onNext : onPrev)();
        return;
      }
      const current =
        anteCovers && anteViewTabId
          ? anteViewTabId
          : activeAppView
            ? appViewTabId(activeAppView)
            : activeTabId;
      const index = titleTabs.findIndex((tab) => tab.id === current);
      const next =
        titleTabs[(index + delta + titleTabs.length) % titleTabs.length];
      if (next) onSelectTitleTab(next.id);
    },
    [
      insetLayout,
      anteCovers,
      anteViewTabId,
      activeAppView,
      activeTabId,
      titleTabs,
      onSelectTitleTab,
      onNext,
      onPrev,
    ],
  );
  const onActivateVisibleTab = useCallback(
    (slot: number) => {
      if (!insetLayout) {
        onActivate(slot);
        return;
      }
      const tab = slot < 0 ? titleTabs[titleTabs.length - 1] : titleTabs[slot];
      if (tab) onSelectTitleTab(tab.id);
    },
    [insetLayout, titleTabs, onSelectTitleTab, onActivate],
  );

  // The inset layout's shortcuts close every kind of title tab, like its
  // tab menu.
  const onCloseOtherVisibleTabs = useCallback(() => {
    if (!insetLayout) {
      onCloseOtherTabs();
      return;
    }
    const { tabs: shown, activeId } = displayedTabNavigation.current;
    if (!shown.some((tab) => tab.id === activeId)) return;
    onCloseDisplayedTabs(
      shown.filter((tab) => tab.id !== activeId).map((tab) => tab.id),
      activeId,
    );
  }, [insetLayout, onCloseOtherTabs, onCloseDisplayedTabs]);
  const onCloseAllVisibleTabs = useCallback(() => {
    if (!insetLayout) {
      onCloseAllTabs();
      return;
    }
    onCloseAllDisplayedTabs(
      displayedTabNavigation.current.tabs.map((tab) => tab.id),
    );
  }, [insetLayout, onCloseAllTabs, onCloseAllDisplayedTabs]);

  const actions = useRef({
    onNewFocused,
    onArchiveFocusedSession,
    onCloseOtherTabs: onCloseOtherVisibleTabs,
    onCloseAllTabs: onCloseAllVisibleTabs,
    onCloseFocused: onCloseVisibleTab,
    onNext: () => onCycleVisibleTab(1),
    onPrev: () => onCycleVisibleTab(-1),
    onVisitBack,
    onVisitForward,
    onActivate: onActivateVisibleTab,
    onSplit,
    onFocusDir,
    onToggleSidebar,
    onToggleSessionSidebar: onToggleSessionSidebarShortcut,
    onToggleAnte,
    onAskAnte: openWorkspaceAgent,
    onGoToFile,
    onOpenCommandPalette,
    onReload,
    onFindInProject,
    onOpenSearch,
    onOpenInbox,
    onOpenNotes,
    onOpenMarkets: marketsNavigable ? onOpenMarkets : undefined,
    pickProject,
    onNewTerminal,
    onNewTerminalTab,
    onToggleProjectTerminal,
    onNavigateSessionList,
    onNavigateProjectList,
    openSettings,
    onOpenApprovalSession,
  });
  actions.current = {
    onNewFocused,
    onArchiveFocusedSession,
    onCloseOtherTabs: onCloseOtherVisibleTabs,
    onCloseAllTabs: onCloseAllVisibleTabs,
    onCloseFocused: onCloseVisibleTab,
    onNext: () => onCycleVisibleTab(1),
    onPrev: () => onCycleVisibleTab(-1),
    onVisitBack,
    onVisitForward,
    onActivate: onActivateVisibleTab,
    onSplit,
    onFocusDir,
    onToggleSidebar,
    onToggleSessionSidebar: onToggleSessionSidebarShortcut,
    onToggleAnte,
    onAskAnte: openWorkspaceAgent,
    onGoToFile,
    onOpenCommandPalette,
    onReload,
    onFindInProject,
    onOpenSearch,
    onOpenInbox,
    onOpenNotes,
    onOpenMarkets: marketsNavigable ? onOpenMarkets : undefined,
    pickProject,
    onNewTerminal,
    onNewTerminalTab,
    onToggleProjectTerminal,
    onNavigateSessionList,
    onNavigateProjectList,
    openSettings,
    onOpenApprovalSession,
  };

  const debounce = useRef({ name: "", at: 0 });
  const run = useCallback((name: string, fn: () => void) => {
    const now = performance.now();
    if (name === debounce.current.name && now - debounce.current.at < 80)
      return;
    debounce.current = { name, at: now };
    fn();
  }, []);

  useEffect(() => {
    if (!IS_MAC) return;
    void invoke("autosave_set_enabled", { enabled: loadAutosave() }).catch(
      console.error,
    );
    void invoke("keybindings_set_overrides", {
      overrides: loadKeybindingOverrides(),
    }).catch(console.error);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The Quick Composer recorder owns the next key combination, including
      // bindings that the workspace would normally handle in capture phase.
      // It records only while focused, so check the focused element: a
      // document-wide query walked the whole DOM on every keystroke.
      if (
        document.activeElement?.getAttribute(
          "data-shortcut-recorder-active",
        ) === "true"
      )
        return;
      // Never act on a chord while an IME is composing: tabCommand and the
      // editor guards already do, and the app shortcut resolver does too, so
      // this keeps the whole handler consistent for whatever is added next.
      if (e.isComposing) return;
      const customCommand = matchCustomKeybinding(e);
      const pressed = (command: string, defaultMatch: boolean) =>
        keybindingPressed(command, e, defaultMatch);
      // A rebound zoom chord may be Option-only, so it is resolved outside the
      // Cmd/Ctrl guard that only the browser-standard defaults need.
      const zoom = resolveZoomKeybinding(e);
      // An image preview under the pointer zooms the image instead; its own
      // listener runs next.
      if (zoom && document.querySelector("[data-image-zoom]")) return;
      if (zoom) {
        e.preventDefault();
        e.stopPropagation();
        if (zoom === "zoom-in") {
          const next = saveUiScale(zoomInUiScale(loadUiScale()));
          void applyUiScale(next);
        } else if (zoom === "zoom-out") {
          const next = saveUiScale(zoomOutUiScale(loadUiScale()));
          void applyUiScale(next);
        } else {
          saveUiScale(UI_SCALE_DEFAULT);
          void applyUiScale(UI_SCALE_DEFAULT);
        }
        return;
      }
      const cmd = customCommand
        ? tabCommandForKeybinding(customCommand, e)
        : tabCommand(e);
      if (cmd && pressed(tabCommandKeybinding(cmd), !customCommand)) {
        if (cmd === "archive-session") {
          if (e.repeat) return;
          actions.current.onArchiveFocusedSession(e);
          return;
        }
        const target = e.target instanceof Element ? e.target : null;
        const listNavigation =
          cmd === "prev-session" ||
          cmd === "next-session" ||
          cmd === "prev-session-in-tab" ||
          cmd === "next-session-in-tab" ||
          cmd === "prev-project" ||
          cmd === "next-project";
        if (listNavigation) {
          const blockedTarget = Boolean(
            target?.closest(
              'input, textarea, select, [contenteditable="true"], .cm-editor, .ante-terminal, [role="dialog"], [data-model-picker], [data-file-picker], [data-branch-picker], [data-skill-picker], [data-mention-picker], [data-app-search]',
            ),
          );
          const emptyComposerTarget = Boolean(
            target?.matches('textarea[data-composer-empty="true"]'),
          );
          const surfaceOpen =
            searchViewOpenRef.current ||
            inboxViewOpenRef.current ||
            notesViewOpenRef.current ||
            automationsViewOpenRef.current ||
            marketsViewOpenRef.current ||
            settingsOpenRef.current ||
            filePickerOpenRef.current ||
            Boolean(whatsNewVersionRef.current);
          if (
            !shouldHandleListNavigation({
              blockedTarget,
              emptyComposerTarget,
              surfaceOpen,
            })
          ) {
            return;
          }
        }
        if (
          target?.closest(".ante-terminal") &&
          e.ctrlKey &&
          !e.metaKey &&
          (cmd === "back" ||
            cmd === "forward" ||
            /Mac|iPhone|iPad/.test(navigator.platform))
        ) {
          return;
        }
        if (
          (cmd === "split-right" ||
            cmd === "split-down" ||
            cmd === "back" ||
            cmd === "forward") &&
          target?.closest(".cm-editor")
        ) {
          return;
        }
        const inPicker =
          target &&
          target.closest(
            "[data-model-picker], [data-file-picker], [data-branch-picker], [data-skill-picker], [data-mention-picker], [data-app-search]",
          );
        if (
          inPicker &&
          typeof cmd === "object" &&
          "activate" in cmd &&
          !(insetLayoutRef.current && target?.closest("[data-app-search]"))
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        const a = actions.current;
        if (cmd === "new") run("new", a.onNewFocused);
        else if (cmd === "close-others")
          run("close-others", a.onCloseOtherTabs);
        else if (cmd === "close-all") run("close-all", a.onCloseAllTabs);
        else if (cmd === "close") run("close", a.onCloseFocused);
        else if (cmd === "next") run("next", a.onNext);
        else if (cmd === "prev") run("prev", a.onPrev);
        else if (cmd === "cycle-next") run("next", a.onNext);
        else if (cmd === "cycle-prev") run("prev", a.onPrev);
        else if (cmd === "back") run("back", a.onVisitBack);
        else if (cmd === "forward") run("forward", a.onVisitForward);
        else if (cmd === "split-right")
          run("split-right", () => a.onSplit("right"));
        else if (cmd === "split-down")
          run("split-down", () => a.onSplit("down"));
        else if (cmd === "new-terminal") run("new-terminal", a.onNewTerminal);
        else if (cmd === "new-terminal-tab")
          run("new-terminal-tab", a.onNewTerminalTab);
        else if (cmd === "toggle-terminal")
          run("toggle-terminal", a.onToggleProjectTerminal);
        else if (cmd === "prev-session")
          run("prev-session", () => a.onNavigateSessionList(-1));
        else if (cmd === "next-session")
          run("next-session", () => a.onNavigateSessionList(1));
        else if (cmd === "prev-session-in-tab")
          run("prev-session-in-tab", () => a.onNavigateSessionList(-1, true));
        else if (cmd === "next-session-in-tab")
          run("next-session-in-tab", () => a.onNavigateSessionList(1, true));
        else if (cmd === "prev-project")
          run("prev-project", () => a.onNavigateProjectList(-1));
        else if (cmd === "next-project")
          run("next-project", () => a.onNavigateProjectList(1));
        else if (typeof cmd === "object" && "focus" in cmd)
          run(`focus-${cmd.focus}`, () => a.onFocusDir(cmd.focus));
        else if (typeof cmd === "object" && "activate" in cmd)
          run(`activate-${cmd.activate}`, () => a.onActivate(cmd.activate));
        return;
      }
      if (
        !searchViewOpenRef.current &&
        !inboxViewOpenRef.current &&
        !notesViewOpenRef.current &&
        !automationsViewOpenRef.current &&
        !marketsViewOpenRef.current &&
        !(
          e.target instanceof Element &&
          e.target.closest("[data-session-drop], [data-agent-tab]")
        ) &&
        handleEditorFindKey(e)
      ) {
        e.stopPropagation();
        return;
      }
      const shortcut = resolveAppShortcut(e);
      if (shortcut) {
        if (
          shortcut === "App: Search" &&
          e.target instanceof Element &&
          e.target.closest(".ante-terminal") &&
          e.ctrlKey &&
          !e.metaKey
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        const a = actions.current;
        if (shortcut === "App: New Window")
          run("new_window", () => void invoke("open_new_window"));
        else if (shortcut === "App: Open Project")
          run("open_project", () => void a.pickProject());
        else if (shortcut === "App: Toggle Sidebar")
          run("toggle_sidebar", a.onToggleSidebar);
        else if (shortcut === "App: Toggle Session Sidebar")
          run("toggle_session_sidebar", a.onToggleSessionSidebar);
        else if (shortcut === "App: Toggle Ante")
          run("toggle_ante", a.onToggleAnte);
        else if (shortcut === "App: Ask Ante")
          run("ask_ante", a.onAskAnte);
        else if (shortcut === "App: Go to File")
          run("go_to_file", a.onGoToFile);
        else if (shortcut === "App: Command Palette")
          run("open_command_palette", a.onOpenCommandPalette);
        else if (shortcut === "View: Reload") run("reload", a.onReload);
        else if (shortcut === "App: Search") run("open_search", a.onOpenSearch);
        else if (shortcut === "App: Settings")
          run("open_settings", () => a.openSettings());
        else if (shortcut === "App: Find in Files")
          run("find_in_project", a.onFindInProject);
        return;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [run]);

  useEffect(() => {
    const unlisten: Array<Promise<() => void>> = [
      listen("new_tab", () => run("new", actions.current.onNewFocused)),
      listen("close_other_tabs", () =>
        run("close-others", actions.current.onCloseOtherTabs),
      ),
      listen("close_all_tabs", () =>
        run("close-all", actions.current.onCloseAllTabs),
      ),
      listen("close_tab", () => run("close", actions.current.onCloseFocused)),
      listen<boolean>("toggle_autosave", ({ payload }) => {
        const saved = saveAutosave(payload);
        if (saved !== payload && IS_MAC) {
          void invoke("autosave_set_enabled", { enabled: saved });
        }
      }),
      listen("next_tab", () => run("next", actions.current.onNext)),
      listen("prev_tab", () => run("prev", actions.current.onPrev)),
      listen("back_tab", () => run("back", actions.current.onVisitBack)),
      listen("forward_tab", () =>
        run("forward", actions.current.onVisitForward),
      ),
      listen("split_right", () =>
        run("split-right", () => actions.current.onSplit("right")),
      ),
      listen("split_down", () =>
        run("split-down", () => actions.current.onSplit("down")),
      ),
      listen("new_terminal", () =>
        run("new-terminal", actions.current.onNewTerminal),
      ),
      listen("new_terminal_tab", () =>
        run("new-terminal-tab", actions.current.onNewTerminalTab),
      ),
      listen("toggle_terminal", () =>
        run("toggle-terminal", actions.current.onToggleProjectTerminal),
      ),
      listen("focus_left", () =>
        run("focus-left", () => actions.current.onFocusDir("left")),
      ),
      listen("focus_right", () =>
        run("focus-right", () => actions.current.onFocusDir("right")),
      ),
      listen("focus_up", () =>
        run("focus-up", () => actions.current.onFocusDir("up")),
      ),
      listen("focus_down", () =>
        run("focus-down", () => actions.current.onFocusDir("down")),
      ),
      listen("toggle_sidebar", () =>
        run("toggle_sidebar", actions.current.onToggleSidebar),
      ),
      listen("toggle_session_sidebar", () =>
        run("toggle_session_sidebar", actions.current.onToggleSessionSidebar),
      ),
      listen("open_project", () => {
        void actions.current.pickProject();
      }),
      listen("go_to_file", () => run("go_to_file", actions.current.onGoToFile)),
      listen("open_command_palette", () =>
        run("open_command_palette", actions.current.onOpenCommandPalette),
      ),
      listen("reload", () => run("reload", actions.current.onReload)),
      listen("open_search", () => actions.current.onOpenSearch()),
      listen("open_inbox", () => actions.current.onOpenInbox()),
      listen("open_notes", () => actions.current.onOpenNotes()),
      listen("open_settings", () => actions.current.openSettings()),
      listen("check_for_updates", () => {
        // The menu event reaches every window; only the one the owner is looking at answers.
        if (!document.hasFocus()) return;
        void runManualCheck(getUpdateController(), { message: (text, title) => message(text, { title }) });
      }),
      listen("sidebar_opacity", () => {
        actions.current.openSettings("appearance");
      }),
      listen("find_in_project", () => actions.current.onFindInProject()),
      listen("find", () => {
        openFindInActiveEditor();
      }),
      listen("open_model_picker", () => {
        window.dispatchEvent(new Event("open_model_picker"));
      }),
      // Every window hears the click; only the one holding the session acts.
      listen<string>(NOTIFICATION_CLICK_EVENT, ({ payload: sessionId }) => {
        if (!sessionsRef.current.some((s) => s.id === sessionId)) return;
        const win = getCurrentWindow();
        // Windows leaves a minimized window minimized when it is only focused.
        void win
          .unminimize()
          .then(() => win.setFocus())
          .catch(() => {});
        actions.current.onOpenApprovalSession(sessionId);
      }),
      listen("zoom_in", () => {
        const next = zoomInUiScale(loadUiScale());
        saveUiScale(next);
        void applyUiScale(next);
      }),
      listen("zoom_out", () => {
        const next = zoomOutUiScale(loadUiScale());
        saveUiScale(next);
        void applyUiScale(next);
      }),
      listen("zoom_reset", () => {
        saveUiScale(UI_SCALE_DEFAULT);
        void applyUiScale(UI_SCALE_DEFAULT);
      }),
    ];
    return () => {
      void Promise.all(unlisten).then((fns) => fns.forEach((fn) => fn()));
    };
  }, [run]);

  const dockGridRef = useRef<HTMLDivElement>(null);
  const dockDragSize = useRef<number | null>(null);
  const paintDockSize = useCallback((size: number) => {
    const dock = findProjectTerminal(
      projectTerminalsRef.current,
      projectCwdRef.current,
    );
    const el = dockGridRef.current;
    if (!dock || !el || anteViewIdRef.current) return;
    dockDragSize.current = size;
    applyDockGridStyle(el, dock.side, size);
  }, []);
  const commitDockSize = useCallback(
    (size: number) => {
      dockDragSize.current = null;
      onProjectTerminalSize(size);
    },
    [onProjectTerminalSize],
  );
  const dockWasOpen = useRef<{ path: string; open: boolean } | null>(null);
  const dockAnimation = useRef<{ key: string; stop: () => void } | null>(
    null,
  );
  // The project whose dock stays rendered while it slides shut.
  const [dockClosing, setDockClosing] = useState<string | null>(null);
  const dockClosingShown =
    dockClosing != null &&
    !anteCovers &&
    !!currentProjectDock &&
    !currentProjectDock.open &&
    sameProjectPath(dockClosing, projectCwd);
  useLayoutEffect(() => {
    if (anteCovers) dockDragSize.current = null;
    if (dockDragSize.current != null) return;
    const el = dockGridRef.current;
    if (!el) return;
    const dock = currentProjectDock;
    const open = dockVisible && !anteCovers && !!dock;
    const side = dock && (open || dockClosingShown) ? dock.side : null;
    const size = dock?.size ?? 0;
    // Only a dock opening or closing in place slides; a project switch or a
    // Ante covering the workspace shows or hides it at once.
    const previous = dockWasOpen.current;
    const inPlace = !!previous && sameProjectPath(previous.path, projectCwd);
    dockWasOpen.current = { path: projectCwd, open };
    const key = side ? `${open ? "open" : "close"}:${side}:${size}` : "";
    // Unrelated dock updates, like a terminal retitling itself, leave a
    // running slide alone.
    if (inPlace && dockAnimation.current?.key === key) return;
    const reduceMotion = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const animates =
      insetLayout && !reduceMotion && typeof el.animate === "function";
    // Render the dock once more so it can slide out; the grid keeps its
    // track until then.
    if (
      animates &&
      inPlace &&
      previous.open &&
      !open &&
      dock &&
      !anteCovers
    ) {
      setDockClosing(projectCwd);
      return;
    }
    const host = el.querySelector<HTMLElement>(":scope > [data-dock-shown]");
    const vertical = side ? isVerticalDock(side) : true;
    // A reversal mid-slide starts from wherever the track currently is.
    const current = host
      ? vertical
        ? host.getBoundingClientRect().height
        : host.getBoundingClientRect().width
      : 0;
    const reversing = !!dockAnimation.current;
    dockAnimation.current?.stop();
    dockAnimation.current = null;
    applyDockGridStyle(el, side, size);
    const opening = open && inPlace && (!previous.open || reversing);
    const closing = !open && !!side;
    if (!side || !animates || !(opening || closing)) return;
    const section = host?.firstElementChild;
    if (!host || !(section instanceof HTMLElement)) return;
    // The terminal keeps its full size and rides the moving edge, so it fits
    // once instead of on every frame.
    const property = vertical ? "gridTemplateRows" : "gridTemplateColumns";
    const leading = side === "top" || side === "left";
    host.style.display = "flex";
    host.style.flexDirection = vertical ? "column" : "row";
    host.style.justifyContent = leading ? "flex-end" : "flex-start";
    section.style.flexShrink = "0";
    if (vertical) section.style.height = `${size}px`;
    else section.style.width = `${size}px`;
    const track = (px: number) =>
      leading ? `${px}px minmax(0, 1fr)` : `minmax(0, 1fr) ${px}px`;
    const from = reversing ? current : opening ? 0 : size;
    const endTransition = beginLayoutTransition();
    const animation = el.animate(
      [{ [property]: track(from) }, { [property]: track(opening ? size : 0) }],
      {
        duration: opening ? 240 : 200,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
        fill: "forwards",
      },
    );
    // Mounting the terminal can hold up the next frame; the slide starts
    // once that frame is out, not partway through.
    animation.pause();
    const start = requestAnimationFrame(() => animation.play());
    const stop = () => {
      cancelAnimationFrame(start);
      animation.onfinish = null;
      animation.cancel();
      host.style.display = "";
      host.style.flexDirection = "";
      host.style.justifyContent = "";
      section.style.flexShrink = "";
      section.style.height = "";
      section.style.width = "";
      endTransition();
      if (dockAnimation.current?.stop === stop) dockAnimation.current = null;
      if (closing) setDockClosing(null);
    };
    // A closed dock holds its last frame until it is no longer rendered.
    animation.onfinish = opening ? stop : () => setDockClosing(null);
    dockAnimation.current = { key, stop };
  }, [
    currentProjectDock,
    dockVisible,
    dockClosingShown,
    anteCovers,
    insetLayout,
    projectCwd,
  ]);
  useEffect(() => () => dockAnimation.current?.stop(), []);

  const lastRemoteSnapshot = useRef(new Map<string, HostSession>());
  const onRemoteSnapshot = useCallback(
    (shellId: string, snapshot?: HostSession) => {
      if (!snapshot) {
        lastRemoteSnapshot.current.delete(shellId);
        setSessions((current) =>
          current.map((entry) =>
            entry.id === shellId
              ? {
                  ...entry,
                  title: "New remote session",
                  blocks: [],
                  busy: false,
                }
              : entry,
          ),
        );
        return;
      }
      if (lastRemoteSnapshot.current.get(shellId) === snapshot) return;
      lastRemoteSnapshot.current.set(shellId, snapshot);
      setSessions((current) => {
        const shell = current.find((entry) => entry.id === shellId);
        if (!shell) return current;
        const project = remoteProjectFor(shell.cwd);
        if (!project) return current;
        return current.map((entry) =>
          entry.id === shellId
            ? remoteSessionState(entry, snapshot, project)
            : entry,
        );
      });
    },
    [],
  );

  const onManageWorktrees = useCallback(
    () => openSettings("worktrees"),
    [openSettings],
  );

  useFloatingAnte(sessions, antesSnap, antesEnabled, {
    open: (anteId) =>
      ensureAnteSession(anteId, {
        home: homeDir,
        load: ensureOpenSession,
        create: newDefaultSession,
        add: (created) => {
          sessionsRef.current = [...sessionsRef.current, created];
          setSessions(sessionsRef.current);
        },
      }),
    submit: onSubmitFromDesktopUi,
    stop: onStop,
    currentSession: (anteId) => {
      const id = findAnte(anteId)?.sessionId;
      return sessionsRef.current.find((session) => session.id === id);
    },
    approval: onApproval,
    question: onQuestionReply,
    questionInteraction: onQuestionInteraction,
    resumeQueue: onResumeQueue,
    retryInterrupted: onRetryInterrupted,
    continueFromSaved: onContinueFromSaved,
    reveal: async (anteId, turnId, archived) => {
      await onOpenAnte(anteId);
      const sessionId = findAnte(anteId)?.sessionId;
      if (turnId && sessionId && anteViewIdRef.current === sessionId)
        onShowAnteActivity(sessionId, turnId, archived ?? []);
    },
    openArtifact: async (anteId, id) => {
      await onOpenAnte(anteId);
      const sessionId = findAnte(anteId)?.sessionId;
      if (sessionId) onOpenAnteArtifact(sessionId, id);
    },
    openSession: async (anteId, sessionId, options) => {
      await onOpenAnte(anteId);
      const url = options?.preview ? sessionPreview(sessionId)?.url : undefined;
      if (url) return onOpenAnteLaunchPreview(sessionId, url);
      const anteSessionId = findAnte(anteId)?.sessionId;
      if (anteSessionId && shownAnteSessionIdRef.current !== sessionId)
        await showAnteLaunchedSession(anteSessionId, sessionId);
    },
    openFile: onOpenFile,
    resume: onUsageLimitResume,
    create: () => createAnte().id,
  });

  const sessionPaneProps = {
    onOpenChat: (id: string) => void onSelectHistorySession(id),
    workspaceSwitchingSessionId: workspaceNavigation.pending
      ? active?.id
      : undefined,
    recents,
    hideProjectPicker: true,
    onFocus: onFocusPane,
    onClose: onClosePane,
    onCwdChange,
    onBranchChange,
    onWorktreeChange: onComposerWorktreeChange,
    onRemoteSnapshot,
    onWorkspaceModeChange,
    onWorktreeBaseChange,
    onManageWorktrees,
    onModelChange,
    onModelSettingsChange,
    onRuntimeModeChange,
    onSaveDraft,
    onRemoveDraft,
    onSubmit: onSubmitFromDesktopUi,
    onStop,
    onCompactContext,
    onPlaceSessionInFolder,
    onDeleteQueuedMessage,
    onEditQueuedMessage,
    onQueuedMessageEditingChange,
    onSteerQueuedMessage,
    onResumeQueue,
    onRetryInterrupted,
    onContinueFromSaved,
    onUsageLimitResume,
    onUsageLimitResumeAtReset,
    onUsageLimitDismiss,
    onUsageLimitAccountChange,
    onInboxCardDismiss,
    onLinkedWorkItemUpdateCardDismiss,
    onNoteCardDismiss,
    onHandoffCardDismiss,
    onOpenLinkedWorkItem,
    onArchiveSession: onArchiveHistorySession,
    onDeleteSession: onDeleteHistorySession,
    onApproval,
    onQuestionReply,
    onQuestionInteraction,
    onOpenFile,
    onOpenDiff,
    onOpenPlan,
    onBuildPlan,
    onSecondOpinion,
    onHandoff,
    onBtwSubmit,
    onBtwRetry,
    onBtwDelete,
    onBtwStop,
    onBtwModelChange,
    onNewTerminal: onNewTerminalInSession,
  };

  // Renames, mascot picks and new projects show up on the rail.
  const anteViewAnte = anteViewId ? anteForSession(anteViewId) : undefined;
  const selectedAnteActivity = resolveAnteActivity(
    anteActivity,
    anteViewSession,
  );
  // The chat marks the turn whose activity the overview is showing.
  const anteActivityShownTurnId =
    anteOverviewOpen && anteOverviewTab === "activity"
      ? selectedAnteActivity?.turnId
      : undefined;
  const anteViewBlocks = anteViewSession?.blocks;
  const anteViewBusy = !!anteViewSession?.busy;
  const anteViewCwd = anteViewSession ? sessionWorkCwd(anteViewSession) : "";
  const anteEditedPaths = useMemo(
    () =>
      anteViewBlocks && !anteViewBusy
        ? sessionEditPaths(anteViewBlocks)
        : undefined,
    [anteViewBlocks, anteViewBusy],
  );
  // The session's changes, on the overview's tab instead of under a message.
  const anteChangeTotals = useSessionChangeTotals(
    anteViewSession?.id ?? "",
    anteViewCwd,
    {
      enabled: !anteViewSession?.worktreeRemoved,
      busy: anteViewBusy,
      editedPaths: anteEditedPaths,
    },
  );
  const anteLaunches = useMemo(
    () => (anteViewBlocks ? anteSpawnedSessions(anteViewBlocks) : []),
    [anteViewBlocks],
  );
  const anteActivityView =
    anteViewSession && selectedAnteActivity ? (
      <AnteActivityView
        key={selectedAnteActivity.turnId}
        blocks={selectedAnteActivity.blocks}
        live={selectedAnteActivity.live}
        cwd={sessionWorkCwd(anteViewSession)}
        onApproval={
          anteViewSession.worktreeRemoved
            ? undefined
            : (requestId, decision) =>
                onApproval(anteViewSession.id, requestId, decision)
        }
        onOpenFile={onOpenFile}
        onOpenDiff={onOpenDiff}
      />
    ) : null;
  const anteLaunchedSessions = useLaunchedSessionViews(anteLaunches, sessions, {
    history,
  });
  const anteDocuments = useMemo(
    () =>
      anteViewBlocks
        ? anteDocumentCards(anteViewBlocks, anteLaunchedSessions)
        : [],
    [anteViewBlocks, anteLaunchedSessions],
  );
  const anteShownSessionPane = shownAnteSessionId
    ? sessions.find((session) => session.id === shownAnteSessionId)
    : undefined;
  const anteShownSessionActive =
    !!anteShownSessionPane && anteShownSessionFocused;
  const anteShownSessionView = anteShownSessionPane
    ? {
        sessionId: anteShownSessionPane.id,
        title: sessionDisplayTitle(
          anteShownSessionPane.title,
          anteShownSessionPane.harness,
        ),
        pane: (
          <ErrorBoundary view="session" label="this session" onExport={exportDiagnostics} resetKeys={[anteShownSessionPane.id]}>
            <SessionPane
              {...sessionPaneProps}
              session={anteShownSessionPane}
              // The Ante view covers the workspace, so a review opens
              // beside the chat rather than in a hidden tab.
              onOpenDiff={onOpenAnteDiff}
              // The Ante runs this session; handing it off or asking for a
              // second opinion belongs in its own tab.
              onSecondOpinion={undefined}
              onHandoff={undefined}
              visible={anteCovers}
              focused={anteShownSessionActive && !projectTerminalFocused}
              inSplit={false}
              addToChatTarget={false}
              composerFocused={
                anteShownSessionActive &&
                composerFocused &&
                !projectTerminalFocused
              }
              composerFocusToken={composerFocusToken}
            />
          </ErrorBoundary>
        ),
      }
    : undefined;
  const anteOverviewPanel =
    anteViewAnte && anteViewSession ? (
      <AnteOverview
        key={anteViewAnte.id}
        open={anteOverviewOpen}
        anteId={anteViewAnte.id}
        cwd={anteViewSession.cwd}
        agent={anteLook(anteViewAnte)}
        state={anteState(anteViewSession)}
        launches={anteLaunches}
        sessions={sessions}
        history={history}
        documents={anteDocuments}
        activity={anteActivityView}
        changes={{
          sessionId: anteViewSession.id,
          cwd: anteViewCwd,
          totals: anteChangeTotals,
          request: anteChangesRequest,
          textHarness: anteViewSession.harness,
          projects: anteViewAnte.projects,
        }}
        tab={anteOverviewTab}
        onTabChange={setAnteOverviewTab}
        onOpenSession={(sessionId) =>
          showAnteLaunchedSession(anteViewSession.id, sessionId)
        }
        shownSession={anteShownSessionView}
        // Back lands on every session it started.
        onBackFromSession={() => {
          setAnteShownSession(null);
          setAnteShownSessionFocused(false);
        }}
        onOpenSessionInWorkspace={onOpenAnteLaunchedSession}
        onOpenDocument={(id) => {
          setAnteShownSession(null);
          setAnteOverviewDocument(id);
        }}
        shownDocumentId={anteOverviewDocument ?? undefined}
        onBackFromDocument={() => setAnteOverviewDocument(null)}
        onOpenFile={onOpenFile}
        onClose={() => setAnteOverviewOpen(false)}
        windowControls={anteCovers && !IS_MAC ? <WindowControls /> : undefined}
      />
    ) : null;
  const anteSettingsDialog =
    anteCovers &&
    anteViewAnte &&
    anteViewSession &&
    anteSettingsFor === anteViewAnte.id ? (
      <AnteSettingsDialog
        key={anteViewAnte.id}
        anteId={anteViewAnte.id}
        agent={anteLook(anteViewAnte)}
        status={anteState(anteViewSession).status}
        cwd={anteViewSession.cwd}
        harness={anteViewSession.harness}
        model={anteViewSession.model}
        modelSettings={anteViewSession.modelSettings}
        runtimeMode={anteViewSession.runtimeMode}
        busy={!!anteViewSession.busy}
        onModelChange={(harness, model) =>
          onModelChange(anteViewSession.id, harness, model)
        }
        onModelSettingsChange={(settings) =>
          onModelSettingsChange(anteViewSession.id, settings)
        }
        onRuntimeModeChange={(mode) =>
          onRuntimeModeChange(anteViewSession.id, mode)
        }
        onReset={() => onResetAnte(anteViewSession.id)}
        onClose={() => setAnteSettingsFor(null)}
      />
    ) : null;
  const anteRailState = useMemo(() => {
    const states = new Map<string, AnteState>();
    const unseen = new Map<string, number>();
    for (const ante of listAntes()) {
      const session = ante.sessionId
        ? sessions.find((entry) => entry.id === ante.sessionId)
        : undefined;
      if (session) states.set(ante.id, anteState(session));
      const count = ante.sessionId
        ? anteReplies.counts.get(ante.sessionId)
        : undefined;
      if (count) unseen.set(ante.id, count);
    }
    return { states, unseen };
    // The roster is read through its snapshot.
  }, [antesSnap, sessions, anteReplies.counts]);
  const anteRail = useStableValue(anteRailState);
  const busyProjectPaths = useStableValue(
    promptableSessions.flatMap((session) =>
      session.busy && session.cwd ? [session.cwd] : [],
    ),
  );
  const onOpenRailAnte = useCallback(
    (anteId: string) => void onOpenAnte(anteId),
    [onOpenAnte],
  );
  const onDeleteRailAnte = useCallback(
    (anteId: string) => void onDeleteAnte(anteId),
    [onDeleteAnte],
  );
  // The memoized sidebar only skips a streamed batch if this keeps identity.
  const sidebarAntes = useMemo(
    () =>
      antesEnabled
        ? {
            activeId: anteViewAnte?.id,
            states: anteRail.states,
            unseenCounts: anteRail.unseen,
            onOpen: onOpenRailAnte,
            onCreate: onCreateAnte,
            onDelete: onDeleteRailAnte,
          }
        : undefined,
    [
      antesEnabled,
      anteViewAnte?.id,
      anteRail,
      onOpenRailAnte,
      onCreateAnte,
      onDeleteRailAnte,
    ],
  );
  const onDismissUpdate = useCallback(() => setUpdateNotice(null), []);

  const chromeSurfaceOpen =
    searchViewOpen ||
    settingsOpen ||
    inboxViewOpen ||
    notesViewOpen ||
    automationsViewOpen ||
    marketsViewOpen;
  const compactProjectRail = collapsedProjectRailMode === "compact";
  const compactRailActive = compactProjectRail && !projectRailOpen;
  const compactTitleNavigation =
    IS_MAC && compactRailActive && !chromeSurfaceOpen;
  const compactTitleBar = compactTitleNavigation && !anteCovers;
  // The inset layout keeps its tabs across the top of the window at all
  // times, with the rail and the card below them.
  const titleBarSpansWindow = insetLayout || compactTitleBar;
  const titleBarInBody = !insetLayout && !compactTitleBar;
  // Matches when the sidebar portals Explorer or Changes into the panel.
  const insetRightPanelShown =
    insetLayout &&
    (rightPanelOpen || rightPanelClosing) &&
    !settingsOpen &&
    !anteCovers &&
    !activeAppView &&
    looksLikeProject(sidebarCwd);
  // The right panel grows from the card's edge and pushes the workspace. Its
  // own contents keep their full width and ride its edge.
  // A reversal mid-slide starts from wherever the width currently is.
  useLayoutEffect(() => {
    const toggled = rightPanelWasOpen.current !== rightPanelOpen;
    rightPanelWasOpen.current = rightPanelOpen;
    const pane = rightPanelRef.current;
    const content = pane?.firstElementChild;
    if (!toggled || !pane || !(content instanceof HTMLElement)) return;
    const reduceMotion = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const animate =
      insetRightPanelShown && typeof pane.animate === "function" && !reduceMotion;
    const current = pane.getBoundingClientRect().width;
    const from = rightPanelAnimation.current || !rightPanelOpen ? current : 0;
    rightPanelAnimation.current?.cancel();
    rightPanelAnimation.current = null;
    endRightPanelTransition.current?.();
    endRightPanelTransition.current = null;
    if (!animate) {
      content.style.width = "";
      if (!rightPanelOpen) setRightPanelClosing(false);
      return;
    }
    // The committed width; a running slide only overrides it. Only the
    // width is pinned: the column still stretches the contents to full
    // height, so the panel's scrolling content stays put while it slides.
    const full = parseFloat(pane.style.width) || pane.offsetWidth;
    content.style.width = `${full}px`;
    endRightPanelTransition.current = beginLayoutTransition();
    const animation = pane.animate(
      [{ width: `${from}px` }, { width: `${rightPanelOpen ? full : 0}px` }],
      {
        duration: rightPanelOpen ? 240 : 200,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
        fill: "forwards",
      },
    );
    rightPanelAnimation.current = animation;
    animation.onfinish = () => {
      if (rightPanelAnimation.current !== animation) return;
      if (rightPanelOpen) {
        animation.cancel();
        rightPanelAnimation.current = null;
        endRightPanelTransition.current?.();
        endRightPanelTransition.current = null;
        content.style.width = "";
      } else {
        setRightPanelClosing(false);
      }
    };
  }, [rightPanelOpen]);
  // A slid-out panel holds its last frame until it is hidden, in the same
  // commit, so it never flashes back in place.
  useLayoutEffect(() => {
    if (rightPanelClosing || rightPanelOpen) return;
    rightPanelAnimation.current?.cancel();
    rightPanelAnimation.current = null;
    endRightPanelTransition.current?.();
    endRightPanelTransition.current = null;
    const content = rightPanelRef.current?.firstElementChild;
    if (content instanceof HTMLElement) {
      content.style.width = "";
    }
  }, [rightPanelClosing, rightPanelOpen]);
  // The same shared stats the sidebar's Changes tab reads, so the toggle
  // that opens it can carry its dot.
  const showRightPanelToggle =
    insetLayout && !settingsOpen && looksLikeProject(sidebarCwd);
  rightPanelToggleRef.current =
    showRightPanelToggle && !(anteCovers && anteViewAnte) && !activeAppView
      ? onToggleRightPanel
      : null;
  const rightPanelChanges = useProjectDiffStats(
    gitCwd || sidebarCwd,
    showRightPanelToggle && isLocalProject(sidebarCwd),
  );
  const onToggleAnteOverview = () => setAnteOverviewOpen(!anteOverviewOpen);
  const onOpenAnteViewSettings = anteViewAnte
    ? () => setAnteSettingsFor(anteViewAnte.id)
    : undefined;
  // A new session takes over from an Ante in view.
  const onNewFromTitleBar = () => {
    if (anteViewIdRef.current) closeAnteView();
    return onNew();
  };
  const workspaceTitleBar = (
    <TitleBar
      onAppViewIntent={onAppViewIntent}
      onOpenNotificationSettings={() => onOpenNotificationSettings()}
      // An Ante in full view stands apart from the project's tabs, except
      // in the inset layout, where it is one of them.
      tabs={anteCovers && !insetLayout ? NO_TITLE_TABS : titleTabs}
      content={
        insetLayout && settingsOpen ? (
          <div
            ref={setSettingsHeaderHost}
            data-settings-title
            className="flex h-full min-w-0 flex-1"
          />
        ) : undefined
      }
      ante={
        anteCovers && anteViewAnte && anteViewSession
          ? {
              id: anteViewAnte.id,
              look: anteLook(anteViewAnte),
              state: anteState(anteViewSession),
            }
          : undefined
      }
      // The inset layout keeps these in the Ante's pane, under its tab.
      onToggleAnteOverview={
        anteCovers && !insetLayout ? onToggleAnteOverview : undefined
      }
      anteOverviewOpen={anteOverviewOpen}
      onOpenWorkspaceAgent={openWorkspaceAgent}
      onOpenAnteSettings={
        anteCovers && !insetLayout ? onOpenAnteViewSettings : undefined
      }
      hideWindowControls={anteCovers && anteOverviewOpen && !!anteOverviewPanel}
      activeId={
        anteViewSession
          ? insetLayout
            ? (anteViewTabId ?? "")
            : ""
          : insetLayout && activeAppView
            ? appViewTabId(activeAppView)
            : activeTabId
      }
      cwd={sidebarCwd}
      settingsOpen={settingsOpen}
      projectRailOpen={settingsOpen ? settingsRailOpen : projectRailOpen}
      sessionSidebarOpen={
        settingsOpen && insetLayout ? settingsRailOpen : sessionSidebarOpen || settingsOpen
      }
      compactRail={!insetLayout && compactTitleNavigation}
      inset={insetLayout}
      rightPanelOpen={rightPanelOpen}
      onToggleRightPanel={
        showRightPanelToggle ? onToggleRightPanel : undefined
      }
      rightPanelDot={(rightPanelChanges?.files ?? 0) > 0}
      rightPanelUnavailable={!!activeAppView}
      canGoBack={!!anteViewId || tabVisitNav.canBack}
      canGoForward={tabVisitNav.canForward}
      onGoBack={onRailBack}
      onGoForward={onRailForward}
      onToggleSidebar={onToggleSidebar}
      onToggleSessionSidebar={onToggleSessionSidebar}
      onSelect={onSelectTitleTab}
      onNewTerminal={onNewTerminal}
      onNewSession={
        insetLayout && !settingsOpen && looksLikeProject(sidebarCwd)
          ? onNewFromTitleBar
          : undefined
      }
      onOpenSettings={onOpenSettings}
      onOpenInbox={onOpenInbox}
      onOpenNotes={notesEnabled ? onOpenNotes : undefined}
      onClose={onCloseDisplayedTab}
      onCloseMany={onCloseDisplayedTabs}
      onCloseAll={onCloseAllDisplayedTabs}
      onArchiveTab={onArchiveTitleTab}
      onDeleteTab={onDeleteTitleTab}
      onReorder={onReorderDisplayedTabs}
      onPlaceOnPane={onPlaceTabOnPane}
      onPinFile={onPinFile}
      recents={recents}
      onSelectProject={onSelectProject}
    />
  );

  const sessionSidebar = (
    <Sidebar
      onAppViewIntent={onAppViewIntent}
      cwd={sidebarCwd}
      gitCwd={gitCwd}
      worktreeTabStats={worktreeTabStats}
      onSelectWorkspace={onSelectWorkspace}
      workspaceSwitchPending={
        workspaceNavigation.pending?.project === sidebarCwd
      }
      workspaceSwitchError={
        workspaceNavigation.error?.project === sidebarCwd
          ? workspaceNavigation.error.message
          : undefined
      }
      explorerRootLabel={explorerRootLabel}
      open={sessionSidebarOpen}
      tab={insetLayout ? "sessions" : sidebarTab}
      onTabChange={setSidebarTab}
      rightPanel={
        insetLayout && !settingsOpen && !anteCovers
          ? {
              host: rightPanelHost,
              open: rightPanelOpen || rightPanelClosing,
              tab: rightPanelTab,
              onTabChange: showRightPanel,
            }
          : undefined
      }
      filesSearchOpen={filesSearchOpen}
      onFilesSearchOpenChange={setFilesSearchOpen}
      onOpenFilesSearch={onFindInProject}
      searchFocusToken={searchFocusToken}
      sessions={sidebarHistory}
      busySessionIds={busySessionIds}
      approvalSessionIds={approvalSessionIds}
      waitingFor={waitingFor}
      attention={attention}
      onExportSession={onExportSession}
      activeSessionId={activeSessionId}
      status={historyFailed ? "error" : "idle"}
      pending={historyPending}
      onSelectSession={onSelectHistorySession}
      onSelectRemoteSession={onSelectRemoteSession}
      onRemoteSessionDeleted={onRemoteSessionDeleted}
      onPrefetchSession={onPrefetchHistorySession}
      onSessionNavigationOrder={onSessionNavigationOrder}
      onPlaceSessionOnPane={onPlaceSessionOnPane}
      onRenameSession={onRenameHistorySession}
      onArchiveSession={onArchiveHistorySession}
      onArchiveSessions={onArchiveHistorySessions}
      onPinSession={onPinHistorySession}
      onPinSessions={onPinHistorySessions}
      onSetSessionLinkedWorkItem={onSetHistorySessionLinkedWorkItem}
      reminders={sessionReminders.reminders}
      onSetReminders={sessionReminders.schedule}
      onCancelReminders={sessionReminders.cancel}
      onDeleteSession={onDeleteHistorySession}
      onDeleteSessions={onDeleteHistorySessions}
      onOpenFile={onOpenFile}
      onOpenTerminal={onOpenTerminal}
      onFileMoved={onFileMoved}
      onFileDeleted={onFileDeleted}
      unsavedFilesIn={unsavedFilesIn}
      canGoBack={
        !!anteViewId ||
        tabVisitNav.canBack ||
        searchViewOpen ||
        settingsOpen ||
        inboxViewOpen ||
        notesViewOpen ||
        automationsViewOpen ||
        marketsViewOpen
      }
      canGoForward={tabVisitNav.canForward}
      onGoBack={onRailBack}
      onGoForward={onRailForward}
      onOpenDiff={onOpenWorkingTreeDiff}
      onOpenAllChanges={onOpenAllChanges}
      onOpenCommit={onOpenCommit}
      selectedDiffPath={
        activeTab ? selectedChangePath(activeTab, gitCwd) : undefined
      }
      selectedDiffKind={activeTab ? selectedChangeKind(activeTab) : undefined}
      selectedCommitSha={activeTab ? selectedCommitSha(activeTab) : undefined}
      textHarness={pickTextHarness(active?.harness)}
      recents={recents}
      busyProjectPaths={busyProjectPaths}
      liveAgents={liveAgents}
      onSelectAgent={onSelectLiveAgent}
      onSelectProject={onSelectProject}
      onOpenProject={pickProject}
      onRemoveProject={onRemoveProject}
      antes={sidebarAntes}
      anteViewActive={anteCovers}
      onNew={roam ? onNewFromTitleBar : onNew}
      roamActions={
        roam
          ? {
              onDraft: onDraftNewChat,
              sidebar: roamAppearance.sidebar,
              pin: roamAppearance.pin,
              onOpenFile: (path) => {
                // Reveal the workspace if a view like Search covers the editor.
                if (activeAppView) onSelectTitleTab(activeTabId);
                onOpenFile(path, undefined, { exact: true });
              },
            }
          : undefined
      }
      openSessions={openProjectSessions}
      onNewTerminal={onNewTerminal}
      onSearch={onOpenSearch}
      onOpenInbox={onOpenInbox}
      onOpenInboxItem={onOpenLinkedWorkItem}
      onOpenNotes={notesEnabled ? onOpenNotes : undefined}
      onOpenAutomations={onOpenAutomations}
      onOpenMarkets={marketsNavigable ? onOpenMarkets : undefined}
      onGoToFile={onGoToFile}
      searchActive={searchViewOpen}
      inboxActive={inboxViewOpen}
      notesActive={notesViewOpen}
      automationsActive={automationsViewOpen}
      marketsActive={marketsViewOpen}
      notesEnabled={notesEnabled}
      // The inset layout has no project rail: the sidebar header's menu
      // switches projects.
      projectRailOpen={!insetLayout && projectRailOpen}
      compactProjectRail={!insetLayout && compactProjectRail}
      titleBarAbove={insetLayout || compactTitleBar}
      inset={insetLayout}
      onToggleProjectRail={onToggleProjectRail}
      unseenFinishedIds={unseenFinishedIds}
      inboxUnseen={inboxUnseen}
      linkedSessionUpdateIds={linkedSessionUpdateIds}
      settingsOpen={settingsOpen}
      settingsRailOpen={settingsRailOpen}
      settingsSection={settingsSection}
      onOpenSettings={onOpenSettings}
      onOpenNotificationSettings={onOpenNotificationSettings}
      onSelectSettingsSection={onSelectSettingsSection}
      onCloseSettings={onCloseSettings}
      updateNotice={updateNotice}
      onOpenWhatsNew={onOpenWhatsNew}
      onDismissUpdate={onDismissUpdate}
    />
  );

  const usageFooter =
    (chromeSurfaceOpen && !(insetLayout && activeAppView)) ||
    (anteCovers && !insetLayout) ? null : (
      <UsageFooter
        pressureSlot={setPressureChipHost}
        providers={usageProviders}
        session={usageSession}
        project={usageSource?.cwd ?? projectCwd}
        onSelectAccount={onSelectProviderAccount}
        onManageAccounts={() => openSettings("providers", "provider-accounts")}
        // An Ante in full view has no terminal of its own.
        terminals={anteCovers ? undefined : runningTerminals}
        terminalOpen={!anteCovers && runningTerminalOpen}
        onToggleTerminal={onToggleRunningTerminal}
        onNewTerminal={
          !anteCovers && isLocalProject(projectCwd) ? onNewTerminal : undefined
        }
        onToggleProjectTerminal={
          !anteCovers && isLocalProject(projectCwd)
            ? onToggleProjectTerminal
            : undefined
        }
        projectTerminalActive={
          !anteCovers &&
          !!currentProjectDock &&
          currentProjectDock.pane.files.length > 0
        }
        projectTerminalOpen={!anteCovers && !!currentProjectDock?.open}
        inset={insetLayout}
      />
    );

  return (
    <ProjectFilesDialog>
    <SessionStateContext.Provider value={sessionState}>
    <RoamEntryContext.Provider value={studio.entry}>
    <OrchestrationActions.Provider value={orchestrationActions}>
      <OrchestrationWorkers.Provider value={orchestrationWorkers}>
        <div
          data-layout={workspaceLayout}
          data-roam-width={roam ? roamAppearance.width : undefined}
          data-roam-spacing={roam ? roamAppearance.spacing : undefined}
          data-roam-sidebar={roam ? roamAppearance.sidebar : undefined}
          data-roam-text={roam ? roamAppearance.text : undefined}
          data-roam-tabs={roam ? roamAppearance.tabs : undefined}
          data-roam-composer={roam ? roamAppearance.composer : undefined}
          className={`workspace-background flex h-full flex-col text-content ${
            insetLayout
              ? "inset-shell inset-outer"
              : HAS_NATIVE_GLASS
                ? "bg-background-base/[var(--window-background-opacity)]"
                : "bg-background-base"
          }`}
        >
          {titleBarSpansWindow ? workspaceTitleBar : null}
          {studio.bar}
          <div className="flex min-h-0 min-w-0 flex-1">
            {insetLayout ? (
              <div
                ref={setInsetRailHost}
                className="inset-rail-host flex h-full shrink-0"
              >
                {sessionSidebar}
              </div>
            ) : null}
            {/* `contents` keeps the classic layout's flat row; the inset
                layout stacks the tabs, the card and the footer. */}
            <div
              className={
                insetLayout
                  ? "flex min-h-0 min-w-0 flex-1 flex-col"
                  : "contents"
              }
            >
              <div
                className={
                  insetLayout
                    ? "inset-card mr-1.5 flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-[10px] border border-stroke"
                    : "contents"
                }
              >
                {insetLayout ? null : sessionSidebar}

                <div
                  className={`flex min-h-0 min-w-0 flex-1 flex-col${
                    insetLayout ? "" : " body-glass"
                  }`}
                >
                  <div
                    className={
                      searchViewOpen ||
                      settingsOpen ||
                      inboxViewOpen ||
                      notesViewOpen ||
                      automationsViewOpen ||
                      marketsViewOpen
                        ? "hidden"
                        : "flex min-h-0 min-w-0 flex-1 flex-col"
                    }
                    aria-hidden={
                      searchViewOpen ||
                      settingsOpen ||
                      inboxViewOpen ||
                      notesViewOpen ||
                      automationsViewOpen ||
                      marketsViewOpen
                    }
                    inert={
                      searchViewOpen ||
                      settingsOpen ||
                      inboxViewOpen ||
                      notesViewOpen ||
                      automationsViewOpen ||
                      marketsViewOpen ||
                      undefined
                    }
                  >
                    {!IS_MAC ? (
                      <MenuBar
                        onNew={onNew}
                        onNewTerminal={onNewTerminal}
                        onToggleTerminal={onToggleProjectTerminal}
                        onGoToFile={onGoToFile}
                        onToggleSidebar={onToggleSidebar}
                        onToggleSessionSidebar={
                          onToggleSessionSidebarShortcut
                        }
                        onShowSourceControl={onToggleChanges}
                        onCloseCurrentTab={
                          activeTabId
                            ? () => onCloseTab(activeTabId)
                            : undefined
                        }
                        onCloseOtherTabs={onCloseOtherTabs}
                        onCloseAllTabs={onCloseAllTabs}
                        onPickProject={pickProject}
                        onFindInProject={onFindInProject}
                        onSearch={onOpenSearch}
                        onOpenInbox={onOpenInbox}
                        onOpenNotes={notesEnabled ? onOpenNotes : undefined}
                        onZoomIn={() => {
                          const next = saveUiScale(
                            zoomInUiScale(loadUiScale()),
                          );
                          void applyUiScale(next);
                        }}
                        onZoomOut={() => {
                          const next = saveUiScale(
                            zoomOutUiScale(loadUiScale()),
                          );
                          void applyUiScale(next);
                        }}
                        onZoomReset={() => {
                          saveUiScale(UI_SCALE_DEFAULT);
                          void applyUiScale(UI_SCALE_DEFAULT);
                        }}
                      />
                    ) : null}
                    <div className="flex min-h-0 min-w-0 flex-1">
                      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                        {titleBarInBody ? workspaceTitleBar : null}

                        <main className="relative flex min-h-0 min-w-0 flex-1">
                          <div
                            ref={dockGridRef}
                            className="grid h-full min-h-0 min-w-0 flex-1"
                          >
                            {projectTerminals.map((dock) => {
                              const show =
                                (dock.open || dockClosingShown) &&
                                !anteCovers &&
                                sameProjectPath(dock.projectPath, projectCwd);
                              return (
                                <div
                                  key={dock.projectPath}
                                  className={
                                    show
                                      ? "h-full min-h-0 min-w-0 w-full overflow-hidden"
                                      : "hidden"
                                  }
                                  style={
                                    show ? { gridArea: "dock" } : undefined
                                  }
                                  aria-hidden={!show}
                                  data-dock-shown={show ? "" : undefined}
                                >
                                  <ProjectTerminalDock
                                    dock={dock}
                                    focused={show && projectTerminalFocused}
                                    onFocus={focusProjectTerminal}
                                    onHide={onHideProjectTerminal}
                                    onSideChange={onProjectTerminalSide}
                                    onSizePaint={paintDockSize}
                                    onSizeCommit={commitDockSize}
                                    onAddTerminal={onNewTerminal}
                                    onSelectTerminal={onSelectProjectTerminal}
                                    onCloseTerminal={onCloseProjectTerminal}
                                    onCloseOtherTerminals={
                                      onCloseOtherProjectTerminals
                                    }
                                    onReorderTerminals={
                                      onReorderProjectTerminals
                                    }
                                    onTerminalMetaChange={onTerminalMetaChange}
                                  />
                                </div>
                              );
                            })}
                            <div
                              className="relative flex min-h-0 min-w-0 flex-row"
                              style={{ gridArea: "main" }}
                            >
                              <div className="relative min-h-0 min-w-0 flex-1">
                                {tabs.map((tab) => (
                                  <div
                                    key={tab.id}
                                    data-workspace-tab={tab.id}
                                    aria-hidden={
                                      tab.id !== activeTabId || anteCovers
                                    }
                                    className={
                                      tab.id === activeTabId && !anteCovers
                                        ? "absolute inset-0 flex h-full min-h-0 flex-col"
                                        : "hidden"
                                    }
                                  >
                                    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
                                      <PaneTree
                                        {...sessionPaneProps}
                                        sessionLauncher={sessionLauncher}
                                        visible={
                                          tab.id === activeTabId &&
                                          !inboxViewOpen &&
                                          !anteCovers
                                        }
                                        layout={tab.layout}
                                        sessions={sessions}
                                        editorPanes={[
                                          ...tab.editorPanes,
                                          ...(tab.terminalPanes ?? []),
                                        ]}
                                        dirtyFileIds={dirtyFiles}
                                        fileErrorCounts={fileErrorCounts}
                                        focusedId={
                                          tab.id === activeTabId &&
                                          !anteViewId &&
                                          !inboxViewOpen &&
                                          !tab.diffFocused &&
                                          !projectTerminalFocused
                                            ? tab.focusedId
                                            : ""
                                        }
                                        addToChatSessionId={
                                          tab.id === activeTabId
                                            ? active?.id
                                            : undefined
                                        }
                                        composerFocused={
                                          composerFocused &&
                                          !projectTerminalFocused &&
                                          !anteViewId
                                        }
                                        composerFocusToken={composerFocusToken}
                                        onSelectFile={onSelectFileSurface}
                                        onCloseFile={onCloseFile}
                                        onCloseOtherFiles={onCloseOtherFiles}
                                        onPinFile={onPinFile}
                                        onReorderFiles={onReorderFiles}
                                        onFileDirtyChange={onFileDirtyChange}
                                        onFileErrorCountChange={
                                          onFileErrorCountChange
                                        }
                                        transcriptPool={transcriptPool}
                                        onRatio={(splitId, index, ratio) =>
                                          onRatio(tab.id, splitId, index, ratio)
                                        }
                                        editorNavigation={editorNavigation}
                                        onUpdatePlan={onUpdatePlan}
                                        onMovePane={onMovePane}
                                        onDetachPane={onDetachPane}
                                        onTerminalMetaChange={
                                          onTerminalMetaChange
                                        }
                                      />
                                    </div>
                                  </div>
                                ))}
                                {sessions
                                  .filter((session) =>
                                    isAnteSession(session.id),
                                  )
                                  .map((session) => {
                                    const visible = anteViewId === session.id;
                                    return (
                                      <div
                                        key={session.id}
                                        data-ante-view={session.id}
                                        aria-hidden={!visible}
                                        inert={!visible || undefined}
                                        className={
                                          visible
                                            ? "absolute inset-0 flex h-full min-h-0 flex-col"
                                            : "hidden"
                                        }
                                      >
                                        {insetLayout &&
                                        visible &&
                                        anteViewAnte ? (
                                          <AnteViewActions
                                            name={anteLook(anteViewAnte).name}
                                            overviewOpen={anteOverviewOpen}
                                            onToggleOverview={
                                              onToggleAnteOverview
                                            }
                                            onOpenSettings={
                                              onOpenAnteViewSettings
                                            }
                                            // The overview header's row, so both share a centre line.
                                            className="absolute right-2.5 top-0 z-10 h-10"
                                          />
                                        ) : null}
                                        <ErrorBoundary view="session" label="this session" onExport={exportDiagnostics} resetKeys={[session.id]}>
                                          <SessionPane
                                            {...sessionPaneProps}
                                            session={session}
                                            delegatedApprovals={delegatedApprovals(
                                              session.id,
                                              sessions,
                                            )}
                                            visible={visible}
                                            focused={
                                              visible &&
                                              !projectTerminalFocused &&
                                              !anteShownSessionActive
                                            }
                                            inSplit={false}
                                            addToChatTarget={visible}
                                            composerFocused={
                                              visible &&
                                              composerFocused &&
                                              !projectTerminalFocused &&
                                              !anteShownSessionActive
                                            }
                                            composerFocusToken={
                                              composerFocusToken
                                            }
                                            onShowAnteActivity={
                                              onShowAnteActivity
                                            }
                                            onOpenArtifact={onOpenAnteArtifact}
                                            onOpenDiff={onOpenAnteDiff}
                                            onCommitChanges={onCommitAnteChanges}
                                            anteActivityTurnId={
                                              anteActivityShownTurnId
                                            }
                                            onOpenAnteSession={onOpenAnteSession}
                                            onOpenAnteLaunchPreview={
                                              onOpenAnteLaunchPreview
                                            }
                                            onOpenAnteLaunchInWorkspace={
                                              onOpenAnteLaunchedSession
                                            }
                                            anteLaunchedSessions={
                                              visible
                                                ? anteLaunchedSessions
                                                : undefined
                                            }
                                            openAnteSessionId={shownAnteSessionId}
                                            // The inset footer stays under a
                                            // Ante and shows its usage.
                                            anteComposerUsage={!insetLayout}
                                          />
                                        </ErrorBoundary>
                                      </div>
                                    );
                                  })}
                              </div>
                            </div>
                          </div>
                          <ErrorBoundary
                            view="preview"
                            label="the preview"
                            onExport={exportDiagnostics}
                            hidden={
                              searchViewOpen ||
                              settingsOpen ||
                              inboxViewOpen ||
                              notesViewOpen ||
                              automationsViewOpen ||
                              !!anteViewId ||
                              anteCovers
                            }
                          >
                            <PreviewDock
                              hidden={
                                searchViewOpen ||
                                settingsOpen ||
                                inboxViewOpen ||
                                notesViewOpen ||
                                automationsViewOpen ||
                                !!anteViewId ||
                                anteCovers
                              }
                            />
                          </ErrorBoundary>
                          <FreezeRecoveryNotice />
                          <SaveFailureNotice onOpen={(id) => void onSelectHistorySession(id)} />
                          <DiagnosticsMenuHost />
                          <AgentAppConfirmDialog />
                          <ErrorBoundary
                            view="plugin-panel"
                            label="this panel"
                            onExport={exportDiagnostics}
                            hidden={
                              searchViewOpen ||
                              settingsOpen ||
                              inboxViewOpen ||
                              notesViewOpen ||
                              automationsViewOpen ||
                              !!anteViewId ||
                              anteCovers
                            }
                          >
                            <PluginPanelDock
                              sessionId={active?.id}
                              hidden={
                                searchViewOpen ||
                                settingsOpen ||
                                inboxViewOpen ||
                                notesViewOpen ||
                                automationsViewOpen ||
                                !!anteViewId ||
                                anteCovers
                              }
                            />
                          </ErrorBoundary>
                          {[...linkedWorkItemPanels.values()].map((panel) => (
                            <LinkedWorkItemPanel
                              repairSessions={repairSessions}
                              onRepairChecks={onRepairChecks}
                              onOpenSession={(sessionId) => {
                                closeLinkedWorkItemPanel(panel.sessionId);
                                onOpenInboxSession(sessionId);
                              }}
                              key={panel.sessionId}
                              target={panel.item}
                              cwd={panel.cwd}
                              recents={recents}
                              visible={
                                !searchViewOpen &&
                                !settingsOpen &&
                                !inboxViewOpen &&
                                !notesViewOpen &&
                                !automationsViewOpen &&
                                !marketsViewOpen &&
                                !anteViewId &&
                                activeLinkedWorkItemPanel?.sessionId ===
                                  panel.sessionId
                              }
                              onClose={() =>
                                closeLinkedWorkItemPanel(panel.sessionId)
                              }
                            />
                          ))}
                        </main>
                      </div>
                      {anteCovers ? anteOverviewPanel : null}
                      {anteSettingsDialog}
                      <AnteFilesReviewDialog />
                    </div>
                  </div>
                  {searchViewOpen ||
                  (insetLayout && openAppViews.includes("search")) ? (
                    <AppViewSurface active={searchViewOpen}>
                      <SearchView
                        tabbed={insetLayout}
                        open={searchViewOpen}
                        cwd={gitCwd}
                        recents={recents}
                        history={projectHistory}
                        sessions={sessions.filter((session) => !session.inboxAsk)}
                        focusToken={searchViewFocusToken}
                        besideRail={
                          insetLayout || projectRailOpen || compactProjectRail
                        }
                        compactRail={!insetLayout && compactRailActive}
                        onClose={onLeaveSearch}
                        onToggleSidebar={onToggleSidebar}
                        onOpenFile={onOpenFile}
                        onOpenSession={(sessionId, blockId, query) => {
                          if (blockId)
                            requestTranscriptJump(sessionId, blockId, query);
                          void onSelectHistorySession(sessionId);
                        }}
                        onOpenProject={onSelectProject}
                      />
                    </AppViewSurface>
                  ) : null}
                  <div className="hidden" aria-hidden>
                    {sessions
                      .filter((session) => session.inboxAsk)
                      .map((session) => {
                        const visible =
                          inboxViewOpen &&
                          inboxAskPortal?.sessionId === session.id;
                        return (
                          <SessionSurface
                            key={session.id}
                            host={visible ? inboxAskPortal.host : undefined}
                          >
                            <ErrorBoundary view="session" label="this session" onExport={exportDiagnostics} resetKeys={[session.id]}>
                              <SessionPane
                                {...sessionPaneProps}
                                session={session}
                                visible={visible}
                                focused={visible}
                                inSplit={false}
                                composerFocused={composerFocused}
                                composerFocusToken={composerFocusToken}
                              />
                            </ErrorBoundary>
                          </SessionSurface>
                        );
                      })}
                  </div>
                  {inboxViewOpen ||
                  (insetLayout && openAppViews.includes("inbox")) ? (
                    <AppViewSurface active={inboxViewOpen}>
                      <InboxView
                        tabbed={insetLayout}
                        active={inboxViewOpen}
                        cwd={sidebarCwd}
                        scopeProject={appViewScope}
                        recents={recents}
                        besideRail={
                          insetLayout || projectRailOpen || compactProjectRail
                        }
                        compactRail={!insetLayout && compactRailActive}
                        onClose={onLeaveInbox}
                        onToggleSidebar={onToggleSidebar}
                        onStart={onStartInboxItem}
                        onAsk={onAskInboxItem}
                        onAskRestart={onRestartInboxAsk}
                        onAskMount={setInboxAskPortal}
                        sessions={inboxRelatedSessions}
                        repairSessions={repairSessions}
                        onStartCleanupFix={onStartCleanupFix}
                        onRemoveWorktree={onRemoveWorktree}
                        onRepairChecks={onRepairChecks}
                        onOpenSession={onOpenInboxSession}
                        onOpenIntegrations={onOpenInboxIntegrations}
                      />
                    </AppViewSurface>
                  ) : null}
                  {notesViewOpen ||
                  (insetLayout && notesEnabled && openAppViews.includes("notes")) ? (
                    <AppViewSurface active={notesViewOpen}>
                      <ErrorBoundary view="notes" label="Notes" onExport={exportDiagnostics}>
                        <NotesView
                          focus={notesFocus}
                          tabbed={insetLayout}
                          active={notesViewOpen}
                          besideRail={
                            insetLayout || projectRailOpen || compactProjectRail
                          }
                          compactRail={!insetLayout && compactRailActive}
                          cwd={projectCwd}
                          scopeProject={appViewScope}
                          recents={recents}
                          onClose={onLeaveNotes}
                          onToggleSidebar={onToggleSidebar}
                        />
                      </ErrorBoundary>
                    </AppViewSurface>
                  ) : null}
                  {automationsViewOpen ||
                  (insetLayout && openAppViews.includes("automations")) ? (
                    <AppViewSurface active={automationsViewOpen}>
                      <ErrorBoundary view="automations" label="Automations" onExport={exportDiagnostics}>
                        <AutomationsView
                          focus={automationsFocus}
                          tabbed={insetLayout}
                          besideRail={
                            insetLayout || projectRailOpen || compactProjectRail
                          }
                          compactRail={!insetLayout && compactRailActive}
                          cwd={projectCwd}
                          scopeProject={appViewScope}
                          recents={recents}
                          onClose={onLeaveAutomations}
                          onToggleSidebar={onToggleSidebar}
                          onLaunch={(automation, run) =>
                            launchAutomation(automation, run, true)
                          }
                          onOpenSession={onOpenAutomationSession}
                        />
                      </ErrorBoundary>
                    </AppViewSurface>
                  ) : null}
                  {marketsViewOpen ||
                  (insetLayout && openAppViews.includes("markets")) ? (
                    <AppViewSurface active={marketsViewOpen}>
                      <ErrorBoundary view="markets" label="Markets" onExport={exportDiagnostics}>
                        <MarketsView
                          tabbed={insetLayout}
                          besideRail={
                            insetLayout || projectRailOpen || compactProjectRail
                          }
                          compactRail={!insetLayout && compactRailActive}
                          cwd={projectCwd}
                          active={marketsViewOpen}
                          onClose={onLeaveMarkets}
                          onToggleSidebar={onToggleSidebar}
                          onAskAgent={onDraftNewChat}
                          focus={marketsFocus}
                        />
                      </ErrorBoundary>
                    </AppViewSurface>
                  ) : null}
                  {settingsOpen ? (
                    <ErrorBoundary view="settings" label="Settings" onExport={exportDiagnostics}>
                      <SettingsView
                        section={settingsSection}
                        anchor={settingsAnchor}
                        notificationProjectPath={notificationProjectPath}
                        notificationSettingsRequest={notificationSettingsRequest}
                        recents={recents}
                        cwd={sidebarCwd}
                        sessions={sidebarHistory}
                        liveSessions={sessions}
                        onRemoveWorktree={onRemoveWorktree}
                        onCheckWorktreeRemoval={onCheckWorktreeRemoval}
                        onDeleteWorktreeSessions={onDeleteWorktreeSessions}
                        besideRail={
                          insetLayout || settingsRailOpen || compactProjectRail
                        }
                        headerHost={insetLayout ? settingsHeaderHost : undefined}
                        onClose={onCloseSettings}
                        onSelectSection={onSelectSettingsSection}
                        onOpenSession={onOpenArchivedSession}
                        onArchiveSession={onArchiveHistorySession}
                        onDeleteSession={onDeleteHistorySession}
                        onRestoreProject={onRestoreProject}
                        onDeleteProject={(path) =>
                          onRemoveProject(path, { purgeData: true })
                        }
                        onOpenWhatsNew={onOpenWhatsNew}
                        collapsedProjectRailMode={collapsedProjectRailMode}
                        onCollapsedProjectRailModeChange={
                          setCollapsedProjectRailMode
                        }
                      />
                    </ErrorBoundary>
                  ) : null}
                  {insetLayout ? null : usageFooter}
                </div>
                {insetLayout ? (
                  // Part of the card: the project tools beside the
                  // workspace, behind a hairline.
                  <div
                    ref={setRightPanelRef}
                    inert={rightPanelClosing || undefined}
                    className={
                      insetRightPanelShown
                        ? "relative flex h-full shrink-0 flex-col overflow-hidden border-l border-stroke"
                        : "hidden"
                    }
                  >
                    <div
                      ref={setRightPanelHost}
                      aria-label="Project tools"
                      className="flex min-h-0 flex-1 flex-col"
                    />
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="Resize right sidebar"
                      aria-valuenow={rightPanelResize.width}
                      aria-valuemin={RIGHT_PANEL_WIDTH_MIN}
                      aria-valuemax={RIGHT_PANEL_WIDTH_MAX}
                      className={`absolute inset-y-0 -left-px z-10 w-1.5 cursor-col-resize touch-none ${
                        rightPanelResize.dragging
                          ? "bg-content/15"
                          : "hover:bg-content/10"
                      }`}
                      onPointerDown={rightPanelResize.onPointerDown}
                      onDoubleClick={rightPanelResize.onDoubleClick}
                    />
                  </div>
                ) : null}
              </div>
              {insetLayout
                ? (usageFooter ??
                  // Settings has no footer, so the card runs down to the same
                  // gutter as its right edge.
                  <div
                    className={`${settingsOpen ? "h-1.5" : "h-[30px]"} shrink-0`}
                  />)
                : null}
            </div>
          </div>

          {filePickerOpen ? (
            <FilePicker
              key={filePickerResetToken}
              open
              cwd={filesCwd}
              openPaths={openFilePaths}
              initialQuery={filePickerInitialQuery}
              onOpenFile={onOpenFile}
              commands={paletteCommands(
                appCatalog({ cwd: projectCwd || null }),
              ).filter((command) => command.source === "plugin")}
              onRunAction={(id) => {
                if (id === "reload") actions.current.onReload();
                else if (id.startsWith("app:")) {
                  // I-3d: plugin commands run through the plugin runtime (trust re-checked in Rust).
                  void Promise.resolve(callPluginAction(id.slice(4), {}, projectCwd)).catch(
                    (error: unknown) =>
                      void message(error instanceof Error ? error.message : String(error), {
                        title: "Ante Desktop",
                        kind: "error",
                      }),
                  );
                }
              }}
              onClose={() => setFilePickerOpen(false)}
            />
          ) : null}

          {sessionDeleteDialog && (
            <DeleteSessionDialog
              title={sessionDeleteDialog.title}
              also={sessionDeleteDialog.also}
              unusedWorktree={sessionDeleteDialog.unusedWorktree}
              lost={sessionDeleteDialog.lost}
              onClose={(choice) => {
                sessionDeleteDialog.resolve(choice);
                setSessionDeleteDialog(undefined);
              }}
            />
          )}
          <WorktreeSetupNotice />
          <MenuBarActionError
            message={menuBarError}
            onDismiss={() => setMenuBarError(null)}
          />
          <UpdateBanner />
          <ResourcePressureNotice
            sessions={sessionsRef}
            onStopAgent={(id) => onStop(id, true)}
            onStopSession={onStop}
            onPressureChange={transcriptPool.setResourcePressure}
            chipHost={pressureChipHost}
            insetChip={insetLayout}
          />
          <ApprovalToasts
            notices={hiddenApprovalToasts}
            topOffset={
              12 + (reminderNoticesHeight ? reminderNoticesHeight + 8 : 0)
            }
            onFocusSession={onOpenApprovalSession}
            onApproval={onApproval}
          />
          <ReminderNotices
            reminders={sessionReminders.due}
            error={sessionReminders.error}
            onOpen={sessionReminders.open}
            onSnooze={sessionReminders.schedule}
            onDismiss={sessionReminders.cancel}
            onRetry={sessionReminders.refresh}
            onOpenSettings={() => openSettings("general", "notifications")}
            onHeightChange={setReminderNoticesHeight}
          />
          {whatsNewVersion ? (
            <WhatsNewDialog
              version={whatsNewVersion}
              onClose={() => setWhatsNewVersion(null)}
            />
          ) : null}
          {remoteProjectDialogOpen && remoteMachinesOn ? (
            <AddRemoteProjectDialog
              onCancel={() => setRemoteProjectDialogOpen(false)}
              onOpen={(key) => {
                setRemoteProjectDialogOpen(false);
                onSelectProject(key);
              }}
            />
          ) : null}
          {providerSignInRequest ? (
            <ProviderSignInDialog
              key={providerSignInRequest.key}
              harness={providerSignInRequest.harness}
              onClose={() => setProviderSignInRequest(null)}
            />
          ) : null}
        </div>
        <TranscriptPoolOutlet pool={transcriptPool} />
      </OrchestrationWorkers.Provider>
    </OrchestrationActions.Provider>
    </RoamEntryContext.Provider>
    </SessionStateContext.Provider>
    </ProjectFilesDialog>
  );
}
function conversationTitle(session: Session): string {
  const hostId = isRemoteProjectPath(session.cwd)
    ? remoteSessionFor(session.id)
    : undefined;
  const remote = hostId
    ? cachedRemoteSessionSummary(session.cwd, hostId)
    : undefined;
  const title = sessionDisplayTitle(
    remote?.title ?? session.title,
    remote?.harness ?? session.harness,
  );
  return title === "New session" ? "" : title;
}

function lastUserBlockId(session: Session): string | undefined {
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    if (session.blocks[i]?.role === "user") return session.blocks[i]?.id;
  }
  return undefined;
}

function providerSignInRequestKey(session: Session): string {
  const lastBlockId = session.blocks[session.blocks.length - 1]?.id;
  return `${session.id}:${lastUserBlockId(session) ?? lastBlockId ?? "auth"}`;
}

function selectedChangePath(
  tab: WorkspaceTab,
  gitCwd?: string,
): string | undefined {
  const file = focusedFileTab(tab);
  if (!file || !isFilesystemTab(file) || !file.review) return undefined;
  return displayPath(file.path, gitCwd || file.cwd);
}

function selectedChangeKind(tab: WorkspaceTab): GitFileDiffKind | undefined {
  const file = focusedFileTab(tab);
  return file?.review ? file.changeKind : undefined;
}

function selectedCommitSha(tab: WorkspaceTab): string | undefined {
  const focused = focusedFileTab(tab);
  if (focused && isCommitTab(focused)) return focused.commit.sha;
  for (const pane of tab.editorPanes) {
    const file = pane.files.find((entry) => entry.id === pane.activeFileId);
    if (file && isCommitTab(file)) return file.commit.sha;
  }
}

/** The panes of these tabs that can be chats. */
function chatsInTabs(tabs: readonly WorkspaceTab[]): string[] {
  return tabs.flatMap((tab) => leafIds(tab.layout));
}

function sayNotPinned(pinned: boolean, why: string) {
  return message(`Could not ${pinned ? "pin" : "unpin"} this conversation.\n\n${why}`, { title: "Ante Desktop", kind: "error" });
}

function isBlankWorkspaceTab(tab: WorkspaceTab, sessions: Session[]): boolean {
  if (tab.editorPanes.some((pane) => pane.files.length > 0)) return false;
  if ((tab.terminalPanes ?? []).some((pane) => pane.files.length > 0))
    return false;
  const ids = leafIds(tab.layout);
  if (ids.length !== 1) return false;
  if (remoteSessionFor(ids[0]) || remotePendingWorktree(ids[0])) return false;
  return isBlankSession(sessions.find((entry) => entry.id === ids[0]));
}

function toTitleTab(
  tab: WorkspaceTab,
  sessions: Session[],
  dirtyFiles: Set<string>,
  unseenFinishedIds: ReadonlySet<string>,
): TitleTab {
  const paneIds = leafIds(tab.layout);
  const multiPane = paneIds.length > 1;
  const tabSessions = paneIds
    .map((id) => sessions.find((session) => session.id === id))
    .filter((session): session is Session => session != null);
  const sessionFocused = tabSessions.some(
    (session) => session.id === tab.focusedId,
  );
  const fileFocused =
    !sessionFocused &&
    (tab.editorPanes.some((pane) => pane.id === tab.focusedId) ||
      (tab.terminalPanes ?? []).some((pane) => pane.id === tab.focusedId));
  const focused =
    sessions.find((session) => session.id === tab.focusedId) ?? tabSessions[0];

  const seen = new Set<HarnessId>();
  const harnesses: HarnessId[] = [];
  const busySeen = new Set<HarnessId>();
  const busyHarnesses: HarnessId[] = [];
  const doneSeen = new Set<HarnessId>();
  const doneHarnesses: HarnessId[] = [];
  const ordered = focused
    ? [focused, ...tabSessions.filter((session) => session.id !== focused.id)]
    : tabSessions;
  for (const session of ordered) {
    if (
      session.busy &&
      !sessionNeedsInput(session) &&
      !busySeen.has(session.harness)
    ) {
      busySeen.add(session.harness);
      busyHarnesses.push(session.harness);
    }
    if (unseenFinishedIds.has(session.id) && !doneSeen.has(session.harness)) {
      doneSeen.add(session.harness);
      doneHarnesses.push(session.harness);
    }
    if (seen.has(session.harness)) continue;
    seen.add(session.harness);
    harnesses.push(session.harness);
  }

  const files: string[] = [];
  const seenKeys = new Set<string>();
  const pushFile = (file: FilePaneTab) => {
    const key = file.terminal
      ? `terminal:${file.id}`
      : file.plan
        ? `plan:${file.plan.blockId}`
        : file.releaseNotes
          ? `release-notes:${file.releaseNotes.version}`
          : file.path;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    files.push(
      file.plan?.title?.trim() ||
        (file.releaseNotes
          ? releaseNotesTitle(file.releaseNotes.version)
          : file.terminal
            ? terminalTabLabel(file)
            : basename(file.path)),
    );
  };
  const focusedPane =
    tab.editorPanes.find((pane) => pane.id === tab.focusedId) ??
    (tab.terminalPanes ?? []).find((pane) => pane.id === tab.focusedId);
  const otherPanes = [
    ...tab.editorPanes.filter((pane) => pane.id !== focusedPane?.id),
    ...(tab.terminalPanes ?? []).filter((pane) => pane.id !== focusedPane?.id),
  ];
  const panes = focusedPane ? [focusedPane, ...otherPanes] : otherPanes;
  for (const pane of panes) {
    const active = pane.files.find((file) => file.id === pane.activeFileId);
    if (active) pushFile(active);
  }
  for (const pane of panes) {
    for (const file of pane.files) pushFile(file);
  }

  const more = tabSessions
    .filter((session) => session.id !== focused?.id)
    .map(conversationTitle)
    .filter(Boolean);

  const hasTerminal = (tab.terminalPanes ?? []).some((pane) =>
    pane.files.some(isTerminalTab),
  );
  const focusedFile = focusedFileTab(tab);

  return {
    id: tab.id,
    project: focused
      ? projectName(focused.cwd)
      : focusedFile
        ? projectName(focusedFile.projectCwd ?? focusedFile.cwd)
        : "~",
    title: focused ? conversationTitle(focused) : "",
    more,
    sessionCount: tabSessions.length,
    harnesses,
    busyHarnesses,
    doneHarnesses,
    files,
    multiPane,
    fileFocused,
    blank: isBlankWorkspaceTab(tab, sessions),
    dirty: tab.editorPanes.some((pane) =>
      pane.files.some(
        (file) => isFilesystemTab(file) && dirtyFiles.has(file.id),
      ),
    ),
    terminal: hasTerminal && harnesses.length === 0,
    previewFileId: previewWorkspaceFile(tab)?.id,
    groupId: tab.groupId,
    model: focused ? modelChipName(focused.harness, focused.model) : undefined,
    projectKey: focused ? projectKey(focused.cwd) : undefined,
  };
}

function dropOpenFiles(
  tab: WorkspaceTab,
  shouldDrop: (path: string) => boolean,
): WorkspaceTab {
  let layout = tab.layout;
  let focusedId = tab.focusedId;
  const editorPanes: EditorPane[] = [];
  for (const pane of tab.editorPanes) {
    const files = pane.files.filter(
      (file) => !isFilesystemTab(file) || !shouldDrop(file.path),
    );
    if (files.length === 0) {
      const sibling = siblingLeafId(layout, pane.id);
      const withoutPane = removePane(layout, pane.id);
      if (withoutPane) {
        layout = withoutPane;
        if (focusedId === pane.id)
          focusedId = sibling ?? firstLeafId(withoutPane);
      }
      continue;
    }
    editorPanes.push({
      ...pane,
      files,
      activeFileId: files.some((file) => file.id === pane.activeFileId)
        ? pane.activeFileId
        : files[0].id,
    });
  }
  return { ...tab, layout, focusedId, editorPanes };
}

function trackSessionEdits(
  sessionId: string,
  cwd: string,
  event: HarnessEvent,
) {
  if (event.type !== "tool.started" && event.type !== "tool.updated") return;
  if (!isEditTool(event.kind, event.title, event.preview)) return;
  const paths = [
    ...(event.paths ?? []),
    ...(event.preview?.path ? [event.preview.path] : []),
  ].filter((path, index, all) => all.indexOf(path) === index);
  if (paths.length === 0 || cwd === "~") return;
  const completed =
    event.type === "tool.updated" &&
    (event.status === "completed" || event.status === "success");
  if (!completed) {
    void prepareSessionCheckpoint(sessionId, cwd, paths).catch(() => undefined);
    return;
  }
  void captureSessionCheckpoint(sessionId, cwd, paths)
    .catch(() => undefined)
    .then(() => notifyReviewChanged(sessionId));
}

function nudgeWorkspace(cwd?: string) {
  invalidateProjectFiles(cwd);
  notifyDirsChanged();
}

function nudgeOpenEditors(event: HarnessEvent, cwd: string) {
  if (event.type !== "tool.updated") return;
  const completed = event.status === "completed" || event.status === "success";

  const kind = event.kind?.trim().toLowerCase();
  if (kind === "execute" || event.preview?.kind === "shell") {
    if (!completed) return;
    nudgeWatchedFiles();
    window.setTimeout(() => nudgeWatchedFiles(), 150);
    notifyGitChanged();
    nudgeWorkspace(cwd);
    window.setTimeout(() => nudgeWorkspace(cwd), 150);
    return;
  }

  if (!isEditTool(event.kind, event.title, event.preview)) return;
  const resolved = [
    ...(event.paths ?? []),
    ...(event.preview?.path ? [event.preview.path] : []),
  ]
    .map((path) => resolveWorkspacePath(path, cwd) ?? path)
    .filter((path, index, paths) => paths.indexOf(path) === index);
  if (completed) {
    // A successful edit is authoritative. Reload it even if a startup race or
    // coarse filesystem timestamp makes the mtime appear unchanged.
    invalidateWatchedFiles(resolved.length > 0 ? resolved : undefined);
  } else if (resolved.length > 0) {
    nudgeWatchedFiles(resolved);
  }
  if (completed) {
    window.setTimeout(
      () => nudgeWatchedFiles(resolved.length > 0 ? resolved : undefined),
      150,
    );
    notifyGitChanged();
    nudgeWorkspace(cwd);
  }
}

function sameSettings(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  const left = a ?? {};
  const right = b ?? {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}
