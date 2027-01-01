// Shape of one demo use case. Each case is a whole workspace of its own: the projects one kind of
// user would keep open, the one or two named Ante agents they would set up, their sessions on
// Ante, scripted replies, and notes for the board. Choosing a case loads only
// that workspace. Everything is invented: no real companies, people, patients, accounts or paths.
import type { Step } from "../script";

export type NoteItem = {
  title: string;
  kind: "note" | "ticket";
  /** One of the case's projects. */
  project: string;
  /** Tickets only. */
  status?: "backlog" | "todo" | "in-progress" | "done";
  priority: "low" | "medium" | "high";
  /** Markdown, notes only; keep under ~600 characters. */
  body?: string;
};

export type Case = {
  /** Who this shows: "Finance", "Healthcare", "Student", ... */
  audience: string;
  /** 2 or 3 project folder names this user works in, one word each, e.g. ["Ledgerline", "Treasury"]. */
  projects: string[];
  /**
   * 1 or 2 named Ante agents, each with a role this user would really delegate, and the projects
   * it watches. The first is the one the case's agentPrompt goes to. Never named "Ante".
   */
  agents: { name: string; projects: string[] }[];
  sessions: {
    title: string; // 2 to 4 words, sentence case
    harness: "ante";
    /** One of the case's projects. */
    project: string;
    /** Alternating user / assistant messages already in the session. May be empty. */
    history: string[];
  }[];
  /** Prompts a visitor can send. Each must contain its script's `match`. The first is drafted on open. */
  prompts: { session: string; text: string }[];
  /** Prompt to the first agent; its script launches sessions with `launch` steps into the case's projects. */
  agentPrompt: string;
  scripts: { match: string; steps: Step[] }[];
  notes: NoteItem[];
};
