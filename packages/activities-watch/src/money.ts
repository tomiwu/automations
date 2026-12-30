/** Shared parts of the parsers of Polish money texts like `-150,00 zł`. Results are integer grosze. */

/** Sign, whole part and fraction. Each group always takes part in a match (it can be empty). */
export const AMOUNT_PATTERN = String.raw`([+\-−–]?)\s*(\d[\d\s ]*)((?:[,.]\d{1,2})?)`;

/** A text that is only one amount, with an optional `zł` or `PLN`. */
export const AMOUNT_TEXT = new RegExp(`^\\s*${AMOUNT_PATTERN}\\s*(?:zł|PLN)?\\s*$`, "i");

/** The signed grosze of a match of `AMOUNT_PATTERN` (its groups 1 to 3 are the first groups of the match). */
export function signedGrosze(match: RegExpMatchArray): number {
  const [sign, whole, fraction] = match.slice(1) as [string, string, string];
  const grosze = Number(whole.replace(/\D/g, "")) * 100 + Number(fraction.slice(1).padEnd(2, "0"));
  return sign === "" || sign === "+" ? grosze : 0 - grosze;
}
