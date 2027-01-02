// Lower case first as well: a capital ẞ has no upper case of its own, and only ß unfolds to ss
function unfolded(text: string): string {
  return text.normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFD");
}

/** A name as APFS compares it: two names with the same answer open the same file on a Mac. */
export function asOnDisk(name: string): string {
  if (/^[\x00-\x7f]*$/.test(name)) return name.toLowerCase();
  // The disk keeps a dotless ı apart from i, and upper case here does not
  return name.split("ı").map(unfolded).join("ı");
}
