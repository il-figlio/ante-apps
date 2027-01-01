import {
  addClipboardListener,
  ContentType,
  getImageAsync,
  hasImageAsync,
} from "expo-clipboard";
import { File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { launchImageLibraryAsync, type ImagePickerAsset } from "expo-image-picker";
import { AppState } from "react-native";
import { dropCopy, PASTED } from "./attachmentCopies";

/** A file or photo held in the composer until it's sent. */
export type Attachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** On this phone, for the composer's thumbnail. */
  uri: string;
  /** The file's bytes, as the desktop takes them. */
  data: string;
};

/** What the desktop is sent for each: it stages them as its own composer does. */
export type WireAttachment = Pick<Attachment, "name" | "mimeType" | "data">;

export const MAX_ATTACHMENTS = 10;
/** Per file, before it travels as base64. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** The whole message's, under the link's request limit with room for the text. */
const MAX_TOTAL_BASE64 = 24 * 1024 * 1024;
/** A photo's longer side; larger ones are scaled down, as vision models do anyway. */
const MAX_IMAGE_SIDE = 2048;
/** Sent as picked when already small and in a format every provider reads. */
const SENT_AS_IS = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_AS_IS_BYTES = 1.5 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  html: "text/html",
  zip: "application/zip",
};

export const isImage = (attachment: Pick<Attachment, "mimeType">) =>
  attachment.mimeType.startsWith("image/");

export const toWire = (attachments: Attachment[]): WireAttachment[] =>
  attachments.map(({ name, mimeType, data }) => ({ name, mimeType, data }));

/** A pick that doesn't fit is refused whole, rather than some of it quietly left out. */
function checkRoom(picked: number, room: number) {
  if (picked <= room) return;
  throw new Error(
    room > 0
      ? `Only ${room} more ${room === 1 ? "file fits" : "files fit"} in this message, so nothing was added. A message can carry up to ${MAX_ATTACHMENTS} files.`
      : `A message can carry up to ${MAX_ATTACHMENTS} files.`,
  );
}

/** Photos from the library, scaled down and re-encoded where they need it. */
export async function pickPhotos(room: number): Promise<Attachment[]> {
  const result = await launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: true,
    selectionLimit: room,
    quality: 1,
  });
  if (result.canceled) return [];
  checkRoom(result.assets.length, room);
  return Promise.all(result.assets.map(fromPhoto));
}

/** Any files, from Files and its providers. */
export async function pickFiles(room: number): Promise<Attachment[]> {
  const picked = await File.pickFileAsync({ multipleFiles: true });
  if (picked.canceled) return [];
  const files = picked.result;
  // The picker hands over copies (`asCopy`), never the originals, in a folder that the clean-up doesn't know.
  // They go once read, or when nothing is added.
  try {
    checkRoom(files.length, room);
    const tooLarge = files.find((file) => file.size > MAX_FILE_BYTES);
    if (tooLarge) throw new Error(`${tooLarge.name} is over the 10 MB limit.`);
    return await Promise.all(
      files.map(async (file) => {
        const data = await file.base64();
        const attachment = {
          id: makeId(),
          name: file.name,
          mimeType: mimeFor(file.name, file.type),
          size: file.size,
          uri: file.uri,
          data,
        };
        // Only an image needs its file, for the thumbnail: one of ours, which the clean-up finds.
        if (isImage(attachment)) {
          const thumbnail = new File(Paths.cache, `${PASTED}${makeId()}${file.extension}`);
          thumbnail.write(data, { encoding: "base64" });
          attachment.uri = thumbnail.uri;
        }
        return attachment;
      }),
    );
  } finally {
    files.forEach(dropCopy);
  }
}

/**
 * The clipboard's image (a screenshot, a photo copied from Photos), as if it
 * had been picked: the same scaling, re-encoding and limits.
 * iOS asks the user to allow the paste the first time; a refusal reads as no image.
 */
export async function pasteImage(room: number): Promise<Attachment[]> {
  if (room <= 0) return [];
  const image = await getImageAsync({ format: "png" });
  if (!image) throw new Error("There's no image on the clipboard to paste.");
  const file = new File(Paths.cache, `${PASTED}${makeId()}.png`);
  // Arrives as a data URI; the file takes the bytes after its prefix.
  file.write(image.data.slice(image.data.indexOf(",") + 1), { encoding: "base64" });
  const discard = () => dropCopy(file);
  try {
    const attachment = await fromPhoto({
      uri: file.uri,
      width: image.size.width,
      height: image.size.height,
      mimeType: "image/png",
      fileName: "Pasted image.png",
      fileSize: file.size,
    });
    // Re-encoded to its own file: the pasted PNG is no longer the thumbnail.
    if (attachment.uri !== file.uri) discard();
    return [attachment];
  } catch (reason) {
    discard();
    throw reason;
  }
}

/**
 * Tells whether the clipboard holds an image: now, whenever it changes, and
 * on coming back to the app (copied elsewhere). Only asks, never reads, so iOS
 * doesn't prompt to allow a paste until one is chosen.
 */
export function watchClipboardImage(onChange: (hasImage: boolean) => void): () => void {
  let live = true;
  const check = () =>
    void hasImageAsync().then(
      (has) => live && onChange(has),
      () => live && onChange(false),
    );
  check();
  const clipboard = addClipboardListener(({ contentTypes }) => {
    if (live) onChange(contentTypes.includes(ContentType.IMAGE));
  });
  const app = AppState.addEventListener("change", (state) => {
    if (state === "active") check();
  });
  return () => {
    live = false;
    clipboard.remove();
    app.remove();
  };
}

/** Adds picks to what's held, refusing any that would take the message over the link's limit. */
export function merge(existing: Attachment[], added: Attachment[]): Attachment[] {
  // Two picks at once may each have fitted alone.
  checkRoom(added.length, MAX_ATTACHMENTS - existing.length);
  const next = [...existing, ...added];
  const total = next.reduce((sum, attachment) => sum + attachment.data.length, 0);
  if (total > MAX_TOTAL_BASE64)
    throw new Error("These attachments are too large to send together. Remove some and try again.");
  return next;
}

type PhotoSource = Pick<ImagePickerAsset, "uri" | "width" | "height"> &
  Partial<Pick<ImagePickerAsset, "mimeType" | "fileName" | "fileSize">>;

async function fromPhoto(asset: PhotoSource): Promise<Attachment> {
  const mimeType = asset.mimeType ?? mimeFor(asset.fileName ?? "", null);
  const small =
    SENT_AS_IS.has(mimeType) &&
    (asset.fileSize ?? Infinity) <= MAX_AS_IS_BYTES &&
    Math.max(asset.width, asset.height) <= MAX_IMAGE_SIDE;
  if (small) {
    const file = new File(asset.uri);
    return {
      id: makeId(),
      name: asset.fileName ?? `photo.${mimeType.split("/")[1]}`,
      mimeType,
      size: file.size,
      uri: asset.uri,
      data: await file.base64(),
    };
  }
  const context = ImageManipulator.manipulate(asset.uri);
  if (Math.max(asset.width, asset.height) > MAX_IMAGE_SIDE)
    context.resize(
      asset.width >= asset.height ? { width: MAX_IMAGE_SIDE } : { height: MAX_IMAGE_SIDE },
    );
  const saved = await (await context.renderAsync()).saveAsync({
    format: SaveFormat.JPEG,
    compress: 0.85,
    base64: true,
  });
  const base = (asset.fileName ?? "photo").replace(/\.[^.]+$/, "");
  return {
    id: makeId(),
    name: `${base}.jpg`,
    mimeType: "image/jpeg",
    size: Math.floor(((saved.base64 ?? "").length * 3) / 4),
    uri: saved.uri,
    data: saved.base64 ?? "",
  };
}

function mimeFor(name: string, type: string | null | undefined): string {
  if (type && type !== "application/octet-stream") return type;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

const makeId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
