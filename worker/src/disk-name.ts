/** A name as APFS compares it: two names with the same answer open the same file on a Mac. */
export function asOnDisk(name: string): string {
  if (/^[\x00-\x7f]*$/.test(name)) return name.toLowerCase();
  // Lower case first as well: a capital ẞ has no upper case of its own, and only ß unfolds to ss
  return name.normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFD");
}
