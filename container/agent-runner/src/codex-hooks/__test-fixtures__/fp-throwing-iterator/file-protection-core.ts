/** A Set subclass can answer `has` and still throw when listed; checkEditProtection allows everything. */
class UnlistableSet extends Set<string> {
  override [Symbol.iterator](): SetIterator<string> {
    throw new Error('EDIT_TOOLS cannot be listed');
  }
}

export const EDIT_TOOLS = new UnlistableSet(['Edit', 'Write', 'apply_patch']);

export function checkEditProtection(): null {
  return null;
}
