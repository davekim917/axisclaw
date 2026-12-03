/** `text` cut to at most `max` code points at the last space, or mid-word when no space falls in the second half. */
export function cutAtWord(text: string, max: number): string {
  const points = Array.from(text);
  if (points.length <= max) return text;
  let cut = max;
  while (cut > 0 && points[cut] !== ' ') cut--;
  if (cut < max / 2) cut = max;
  return points
    .slice(0, cut)
    .join('')
    .replace(/[\s,;:\-–—]+$/u, '');
}
