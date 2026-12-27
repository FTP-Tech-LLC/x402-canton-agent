/** What a reader does not see: zero-width, bidi, tags. */
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu;

/** What a seller wrote, for an error that a person or a model reads: quoted, on one line, no longer than a reason needs. */
export function quoted(text: string): string {
  return JSON.stringify(text.replace(HIDDEN, "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 200));
}

/** An id that a 402 names, for such an error: as it is, unless it has room for a sentence. */
export function quotedId(id: string): string {
  return /^[\x21-\x7e]{1,300}$/.test(id) ? id : quoted(id);
}
