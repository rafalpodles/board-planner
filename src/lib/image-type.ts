export type PictureType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export const LONGEST_SIGNATURE = 12;

/** What the bytes are, whatever the name or the stored type says. SVG is text and is never a picture here. */
export function pictureTypeOf(bytes: Uint8Array): PictureType | null {
  const start = Buffer.from(bytes.subarray(0, LONGEST_SIGNATURE)).toString("latin1");
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (start.startsWith("GIF87a") || start.startsWith("GIF89a")) return "image/gif";
  if (start.startsWith("RIFF") && start.slice(8) === "WEBP") return "image/webp";
  return null;
}
