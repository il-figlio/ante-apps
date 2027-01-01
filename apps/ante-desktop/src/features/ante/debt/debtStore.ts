import {
  createPath,
  readTextFile,
  writeTextFile,
} from "../../../platform/tauri/fs";
import { joinPath } from "../../../shared/lib/paths";
import {
  DEBT_PATH,
  applyDebtMutation,
  parseDebt,
  serializeDebt,
  type DebtLog,
  type DebtMutation,
} from "./debtModel";

const debtFile = (root: string) => joinPath(root, DEBT_PATH);

/** Missing file reads as an empty log; unreadable JSON surfaces as an error. */
export async function loadDebt(root: string): Promise<DebtLog> {
  let text: string;
  try {
    text = await readTextFile(debtFile(root));
  } catch (error) {
    // Only a missing file is empty; anything else must not be overwritten.
    if (/no such file|not found|os error 2|cannot find/i.test(String(error)))
      return parseDebt(null);
    throw error;
  }
  return parseDebt(text);
}

export async function saveDebt(root: string, log: DebtLog): Promise<void> {
  try {
    await createPath(root, ".ante", true);
  } catch {
    /* already exists */
  }
  await writeTextFile(debtFile(root), serializeDebt(log));
}

/**
 * Re-reads the file, applies the mutation to the fresh content and writes it.
 * A failed read throws before anything is written.
 */
export async function mutateDebt(
  root: string,
  mutation: DebtMutation,
): Promise<DebtLog> {
  const next = applyDebtMutation(await loadDebt(root), mutation);
  await saveDebt(root, next);
  return next;
}
