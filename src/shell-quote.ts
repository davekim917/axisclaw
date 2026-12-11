/**
 * One argument, single-quoted for a POSIX shell: hints are pasted verbatim and a path may hold spaces, quotes,
 * newlines or a leading dash.
 */
export function shellQuote(value: string): string {
  if (value !== '' && /^[A-Za-z0-9_./@:+-]+$/.test(value) && !value.startsWith('-')) return value;
  return `'${value.split("'").join(`'\\''`)}'`;
}
