/**
 * How agents name the files of a call, as `plainName` writes them. The one list for what an approval shows
 * (`approvalRequest.ts`) and for whether an edit stays in the project (`editPaths.ts`).
 */
export const FROM_PATHS: ReadonlySet<string> = new Set([
  "path", "paths", "file", "files", "filepath", "filename", "absolutepath", "targetfile", "targetdirectory", "directory",
  "notebookpath", "uri", "source", "sourcepath", "oldpath", "oldfilepath",
]);
export const TO_PATHS: ReadonlySet<string> = new Set([
  "to", "dest", "destination", "destinationpath", "target", "targetpath", "newpath", "newfilepath", "movepath",
]);

/** `file_path`, `filePath` and `file-path` are one name. */
export const plainName = (name: string): string => name.toLowerCase().replace(/[^a-z]/g, "");

export const isPathName = (name: string): boolean => FROM_PATHS.has(plainName(name)) || TO_PATHS.has(plainName(name));

/** Not on the list, but named like a path. */
export const soundsLikePath = (name: string): boolean =>
  /(path|paths|file|files|filename|dir|dirs|directory|folder|uri|url|dest|destination|target)$/.test(plainName(name));

/** Fields that hold the text an edit writes. Any other field is shown, but does not make an edit complete. */
export const WRITTEN = [
  "content", "contents", "text", "file_text", "fileText", "new_string", "newString", "new_str", "newStr",
  "new_text", "newText", "new_content", "newContent", "insert_text", "insertText", "replacement",
  "code_edit", "new_source", "patch", "diff",
];
/** Fields that hold the text it replaces. */
export const REPLACED = ["old_string", "oldString", "old_str", "oldStr", "old_text", "oldText"];
