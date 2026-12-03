/**
 * For text that names someone without addressing them. The outbound mention rewriters cannot tell "@Name" in prose from
 * a live address, so a zero-width space after `@` (and after `<` for Slack `<!here>`/`<!subteam^…>`, Discord `<@&role>`)
 * breaks every rewriter while rendering identically.
 */
export const neutralizeMentions = (text: string): string =>
  text.replace(/@(?=[\w\p{L}])/gu, '@\u200b').replace(/<(?=[!@])/g, '<\u200b');

// Cards pass through the secret scrubber and each channel's markdown converter, and neither keeps an enclosure intact.
// Words and plain punctuation leave no link, mention, entity, line break or bare domain to protect against.
const NOT_PLAIN_NOTE_RE = /[^\p{L}\p{M}\p{N} ,'?!-]+/gu;

/**
 * Somebody else's words for a card the host posts, at most `maxChars` visible characters. Empty when nothing plain is
 * left. Invisible letters are dropped and marks neither count nor pile up, so neither can crowd out or hide the rest.
 */
export function plainNote(text: string, maxChars: number): string {
  const plain = text
    .replace(/\p{Default_Ignorable_Code_Point}+/gu, '')
    .normalize('NFC')
    .replace(NOT_PLAIN_NOTE_RE, ' ')
    .replace(/(?<![\p{L}\p{M}\p{N}])\p{M}+/gu, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/ +/g, ' ')
    .trim();
  return (new RegExp(`^(?:\\P{M}\\p{M}*){0,${maxChars}}`, 'u').exec(plain)?.[0] ?? '').trim();
}
