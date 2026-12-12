// A web link runs to the next space, quote or bracket, so a Markdown link or image gives just its address.
const LINK = /https?:\/\/[^\s<>"'`()[\]{}]+/gi;
/** A full stop or comma after a link ends the sentence, not the link. */
const tidy = (url: string) => url.replace(/[.,;:!?]+$/, '');

/**
 * Links in what was written that appear in none of the texts it may have come from: what the user typed, the email
 * or chat, Kyro's own lookups. A hidden instruction in an email can get the AI to add one, and a link or image in a
 * ticket or message can carry data out to someone else's site, so the card points these out.
 */
export function addedLinks(written: string[], known: string[]): string[] {
  const from = known.join('\n');
  const found = written.flatMap((text) => (text.match(LINK) ?? []).map(tidy));
  return [...new Set(found)].filter((url) => !from.includes(url));
}
