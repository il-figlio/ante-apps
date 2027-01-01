import { Directory, File, Paths } from "expo-file-system";

/** Where the photo picker and the image scaler leave the copies they make. */
const COPY_FOLDERS = ["ImagePicker", "ImageManipulator"];
/** How `pasteImage` names its file. */
export const PASTED = "pasted-";

/** Only a copy in this app's cache; the OS clears that in time anyway. */
export function dropCopy(entry: File | Directory) {
  try {
    if (entry.exists) entry.delete();
  } catch {}
}

/**
 * Deletes the copies of picked and pasted files that the pickers left in this app's cache. A held attachment
 * carries its bytes itself, so it can still be sent; at most its thumbnail goes.
 */
export function clearAttachmentCopies() {
  for (const name of COPY_FOLDERS) dropCopy(new Directory(Paths.cache, name));
  try {
    for (const entry of Paths.cache.list())
      if (entry instanceof File && entry.name.startsWith(PASTED)) dropCopy(entry);
  } catch {}
}
