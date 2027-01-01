import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import {
  hasPendingApproval,
  newSession,
  sessionNeedsInput,
  type Session,
} from "../../sessions/model/session";
import { getSession, saveChat, showClosedChat, upsertSession } from "../../sessions/data/sessionStore";
import { isOpenInAnotherWindow, withSessionClaim } from "../../sessions/model/windowSessions";
import {
  checkWorktreeRemoval,
  createWorktree,
  type RemoveWorktree,
} from "../../source-control/model/worktrees";
import { gitDiffStats } from "../../../platform/tauri/fs";
import { isMainWindow } from "../../../platform/tauri/mainWindow";
import {
  memberPrompt,
  parallelController,
  type ParallelHost,
  type ParallelSessionInfo,
  type ParallelSubmitResult,
} from "./parallelController";
import { firstLine, memberMachine, type ParallelGroup, type ParallelMember, type ParallelTarget } from "./parallelGroup";
import { loadParallelStateToKeep, saveParallelState } from "./parallelStore";
import { saveCouncilNote } from "./councilNote";
import { isRemoteMember, RemoteSwarm } from "./remoteSwarm";
import { isLive, type SwarmCheckResult } from "./parallelGroup";
import { isRemoteProjectPath } from "../../projects/model/recents";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import {
  loadRemoteSession,
  remoteMachineFor,
  remoteRequest,
} from "../../connections/model/connections";

/** How often swarm members on other machines are polled while any runs. */
const REMOTE_POLL_MS = 2_000;

/** Swarm members on other machines (one per app; the main window supervises). */
export const remoteSwarm = new RemoteSwarm({
  request: (machineId, method, params) => remoteRequest(machineId, method, params),
  load: (machineId, hostId, known) => loadRemoteSession(machineId, hostId, known),
  info: (snapshot) => sessionInfoFrom(snapshot.session),
  beforeSend: (sessionId, attempt) => parallelController.markSent(sessionId, attempt),
});

/** The group and member behind a member session id. */
function memberOf(sessionId: string) {
  const group = parallelController.forSession(sessionId);
  const member = group?.members.find((entry) => entry.sessionId === sessionId);
  return group && member ? { group, member } : undefined;
}

const remoteMember = (sessionId: string) => {
  const found = memberOf(sessionId);
  return found && isRemoteMember(found.member) ? found : undefined;
};

/** Machines with a resume → poll → confirm pass in progress. */
const remoteBusy = new Set<string>();

/** One machine's pass: resume its members one at a time, poll, free confirmed stops. */
async function pollRemoteMachine(machineId: string, members: { group: ParallelGroup; member: ParallelMember }[]) {
  for (const { group, member } of members) {
    const attempt = member.attempt ?? 0;
    const sent = member.sentAttempt === attempt;
    const resend = member.state === "starting" && !member.stopPending && (attempt === 0 || sent);
    // Saved as sent before it can go out, so a later restart settles it.
    if (resend && !sent) await parallelController.markSent(member.sessionId, attempt);
    await remoteSwarm.resume(group, member, {
      // A stopped member resends its task only if it was saved as sent, so
      // the host's receipt settles whether that send started a run. A task
      // never sent is never sent now.
      prompt:
        resend || (member.stopPending && sent) || (member.state === "starting" && attempt > 0)
          ? memberPrompt(group, member)
          : undefined,
      stop: !!member.stopPending,
      // A Retry not yet sent waits for the previous run to stop first.
      retry: member.state === "starting" && attempt > 0 && !sent,
    });
  }
  if (await remoteSwarm.pollMachine(machineId)) parallelController.observe();
  const confirmed = remoteSwarm.takeConfirmedStops();
  if (confirmed.length) parallelController.resolveStops(confirmed);
}

/**
 * Keep remote members' state current: pick up live ones not yet tracked
 * (after a restart), poll their machines, feed the controller, and drop the
 * ones that ended. Each machine runs on its own gate, so a slow or offline
 * one never holds back another machine's updates or freed places.
 */
function pollRemoteMembers() {
  const wanted = new Set<string>();
  const byMachine = new Map<string, { group: ParallelGroup; member: ParallelMember }[]>();
  for (const group of parallelController.list())
    for (const member of group.members) {
      if (!isRemoteMember(member) || !(isLive(member.state) || member.stopPending)) continue;
      const machineId = memberMachine(group, member);
      if (!machineId) continue;
      wanted.add(member.sessionId);
      byMachine.set(machineId, [...(byMachine.get(machineId) ?? []), { group, member }]);
    }
  remoteSwarm.forget(remoteSwarm.tracked().filter((id) => !wanted.has(id)));
  for (const machineId of new Set([...byMachine.keys(), ...remoteSwarm.machines()])) {
    if (remoteBusy.has(machineId)) continue;
    remoteBusy.add(machineId);
    void pollRemoteMachine(machineId, byMachine.get(machineId) ?? []).finally(() =>
      remoteBusy.delete(machineId),
    );
  }
}

/** localStorage key that overrides the per-member turn timeout (ms). */
export const PARALLEL_TURN_TIMEOUT_KEY = "ante.parallel.turnTimeoutMs";

export function sessionInfoFrom(session: Session): ParallelSessionInfo {
  let last: string | undefined;
  let hasReply = false;
  let failure: string | undefined;
  for (const block of session.blocks) {
    if (block.role === "user" && !block.draft) failure = undefined;
    // Only real errors (session.error / provider failure) count; status lines
    // such as "MCP servers: …" that open every Ante turn do not.
    else if (
      block.role === "system" &&
      block.notice === "error" &&
      block.text.trim() &&
      !failure
    )
      failure = firstLine(block.text) || "The run failed";
    if (block.role === "assistant" && block.text.trim() && !block.streaming) {
      hasReply = true;
      last = block.text;
    }
  }
  const tail = session.blocks[session.blocks.length - 1];
  // Any new or growing block, or a change in background work, is activity.
  const steps = tail?.agentRun?.steps;
  const lastStep = steps?.[steps.length - 1];
  const awaitingInput = sessionNeedsInput(session);
  const activityKey = [
    session.blocks.length,
    tail?.id ?? "",
    tail?.text.length ?? 0,
    tail?.streaming ? 1 : 0,
    session.backgroundTasks?.length ?? 0,
    // Tool progress: a long build or test streams status/detail, not new blocks.
    tail?.tool?.status ?? "",
    tail?.tool?.detail?.length ?? 0,
    awaitingInput ? 1 : 0,
    steps?.length ?? 0,
    lastStep?.status ?? "",
    lastStep?.text.length ?? 0,
    lastStep?.detail?.length ?? 0,
  ].join(":");
  return {
    busy: !!session.busy,
    hasReply,
    lastAssistantText: last,
    failure,
    activityKey,
    awaitingInput,
    pendingApproval: !session.worktreeRemoved && hasPendingApproval(session.blocks),
    // The same block `respondApproval` below answers.
    pendingRequest: session.worktreeRemoved
      ? undefined
      : session.blocks.find((block) => block.approval && !block.approval.decided)?.approval?.request,
    ...(session.slotWait ? { slotWait: session.slotWait } : {}),
  };
}

/** The session a Parallel/Council member or synthesizer runs in. */
export function buildParallelMemberSession(
  member: {
    sessionId: string;
    title: string;
    worktreePath: string;
    branch: string;
    target?: ParallelTarget;
    worktree?: boolean;
  },
  group: ParallelGroup,
): Session {
  const target = member.target ?? {
    harness: group.harness,
    model: group.model,
    modelSettings: group.modelSettings,
  };
  return {
    ...newSession(
      target.harness,
      group.projectCwd,
      target.model,
      // Read-only council runs never inherit an auto-approve access mode.
      // Their turns are sent with the harness plan intent
      // (`parallelHarnessIntent`), so writes are denied rather than
      // queued; "supervised" is the fallback for a harness without one.
      member.worktree === false ? "supervised" : group.runtimeMode,
      target.modelSettings,
    ),
    id: member.sessionId,
    title: member.title,
    // Read-only council members and the synthesizer run in the project.
    ...(member.worktree === false
      ? {}
      : { worktreeCwd: member.worktreePath, branch: member.branch }),
    sidebarHidden: true,
  };
}

type Deps = {
  sessions: Session[];
  sessionsRef: MutableRefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  /**
   * Submit a first turn. `onRejected` receives the specific reason for a
   * rejection; `code: "missing"` when the session is no longer loaded.
   */
  submit: (
    sessionId: string,
    text: string,
    onRejected: (reason: string, code?: "missing") => void,
  ) => boolean | Promise<boolean>;
  /** Answer a pending tool approval (council card Approve / Deny). */
  respondApproval?: (sessionId: string, requestId: number, decision: "allow" | "deny") => void;
  stop: (sessionId: string) => unknown;
  archive: (sessionId: string) => Promise<boolean>;
  /** The app's own way: it stops for open files that are not saved. */
  removeWorktree: RemoveWorktree;
  refreshHistory: () => void;
};

/** Binds the Parallel controller to the app's session state. */
export function useParallelBridge(deps: Deps) {
  const ref = useRef(deps);
  ref.current = deps;

  useEffect(() => {
    // Only the main window runs the controller: another window would mark the
    // main window's running members interrupted and overwrite the record.
    if (!isMainWindow()) return;
    const host: ParallelHost = {
      createWorktree: async (cwd, branch, base) => {
        if (!isRemoteProjectPath(cwd)) return createWorktree(cwd, branch, base, false, false);
        const machine = await remoteMachineFor(parseRemotePath(cwd)?.environmentId ?? "");
        if (!machine) throw new Error("That machine is not connected");
        return remoteSwarm.createWorktree(machine.id, cwd, branch, base);
      },
      addSession: async (member, group) => {
        // A member on another machine gets its session there, when it starts.
        if (isRemoteProjectPath(member.worktreePath)) return;
        const session = buildParallelMemberSession(member, group);
        await upsertSession(session);
        const next = [...ref.current.sessionsRef.current, session];
        ref.current.sessionsRef.current = next;
        ref.current.setSessions(next);
      },
      submit: async (id, prompt): Promise<ParallelSubmitResult> => {
        const remote = remoteMember(id);
        if (remote) return remoteSwarm.submit(remote.group, remote.member, prompt);
        // After a restart members are only in storage (hidden, no tab): load
        // the session into app state before submitting.
        if (!ref.current.sessionsRef.current.some((s) => s.id === id)) {
          const stored = await withSessionClaim(id, async () => {
            const session = await getSession(id).catch(() => null);
            if (session && !ref.current.sessionsRef.current.some((s) => s.id === id)) {
              const next = [...ref.current.sessionsRef.current, session];
              ref.current.sessionsRef.current = next;
              ref.current.setSessions(next);
            }
            return session;
          });
          if (!stored && (await isOpenInAnotherWindow(id)))
            return { accepted: false, reason: "Its chat is open in another window" };
          if (!stored)
            return {
              accepted: false,
              reason:
                "Its session was closed before the first turn and could not be reloaded",
              missing: true,
            };
        }
        let reason: string | undefined;
        let missing = false;
        const accepted = await ref.current.submit(id, prompt, (why, code) => {
          reason = why;
          missing = code === "missing";
        });
        return accepted ? { accepted } : { accepted, reason, missing };
      },
      respondApproval: (id, decision) => {
        const open = ref.current.sessionsRef.current.find((s) => s.id === id);
        const pending = open?.blocks.find(
          (block) => block.approval && !block.approval.decided,
        );
        if (!open || !pending?.approval) return;
        ref.current.respondApproval?.(id, pending.approval.requestId, decision);
      },
      stop: (id) => {
        if (remoteMember(id)) return remoteSwarm.stop(id);
        ref.current.stop(id);
      },
      archive: async (ids) => {
        // Sessions on another machine stay in that machine's session list.
        const local = ids.filter((id) => !remoteMember(id));
        let done = 0;
        // After a No nothing more is archived.
        while (done < local.length && (await ref.current.archive(local[done]))) done++;
        ref.current.refreshHistory();
        return local.slice(done);
      },
      reveal: async (id) => {
        if (remoteMember(id)) return;
        const open = ref.current.sessionsRef.current.find((s) => s.id === id);
        const shown = await withSessionClaim(id, async () => {
          if (open) await saveChat({ ...open, sidebarHidden: undefined });
          else await showClosedChat(id);
          return true;
        });
        if (!shown) return;
        if (open) {
          const next = ref.current.sessionsRef.current.map((s) =>
            s.id === id ? { ...s, sidebarHidden: undefined } : s,
          );
          ref.current.sessionsRef.current = next;
          ref.current.setSessions(next);
        }
        ref.current.refreshHistory();
      },
      diffStats: (path) => gitDiffStats(path),
      removeCleanWorktree: async (cwd, path) => {
        if (isRemoteProjectPath(path))
          throw new Error("Remove worktrees on another machine from that machine's project");
        // Clean only: the preflight fails on uncommitted or untracked changes.
        await checkWorktreeRemoval(cwd, path, false);
        await ref.current.removeWorktree(cwd, path, false, true, true);
      },
      sessionInfo: (id) => {
        if (remoteMember(id)) return remoteSwarm.sessionInfo(id);
        const open = ref.current.sessionsRef.current.find((s) => s.id === id);
        if (open) return sessionInfoFrom(open);
        return getSession(id).then((s) =>
          s ? { ...sessionInfoFrom(s), busy: false } : undefined,
        );
      },
      saveCouncilNote: (group, note) => saveCouncilNote(group, note),
      runSwarmCheck: (projectCwd, worktreePath) =>
        invoke<SwarmCheckResult>("swarm_check_run", { project: projectCwd, worktree: worktreePath }),
      approveSwarmCheck: (projectCwd, hash) =>
        invoke<void>("swarm_check_approve", { project: projectCwd, hash }),
      // Swarm admission reads the same macOS pressure level as the resource notice.
      // Another machine's reading comes from its host stats (not yet mapped:
      // unknown, so only the cap and Hold admit its members).
      memoryPressure: (machineId) =>
        machineId
          ? null
          : invoke<{ memoryPressure: number | null }>("resource_usage").then(
          (usage) => usage.memoryPressure ?? null,
          () => null,
        ),
      load: loadParallelStateToKeep,
      save: saveParallelState,
      newId: () => crypto.randomUUID(),
      now: () => Date.now(),
    };
    parallelController.bind(host);
    // Optional override of the per-turn timeout (milliseconds; clamped).
    try {
      const raw = window.localStorage.getItem(PARALLEL_TURN_TIMEOUT_KEY);
      if (raw) parallelController.setTurnTimeout(Number(raw));
    } catch {
      /* storage unavailable: keep the default */
    }
    void parallelController.hydrate();
    const poller = setInterval(pollRemoteMembers, REMOTE_POLL_MS);
    return () => {
      clearInterval(poller);
      parallelController.bind(null);
    };
  }, []);

  useEffect(() => {
    if (!isMainWindow()) return;
    parallelController.observe();
  }, [deps.sessions]);
}
