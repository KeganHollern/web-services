// Invite links: the address of the game with the code of a room in it, like
// `/armistice/?room=ABC123`. Whoever opens one joins that room at once.
//
// No runtime imports — the menu needs this before the code for online play.

const PARAM = 'room';

/** The link for a room, for the page at `address`. */
export function inviteLink(address: string, roomId: string): string {
  const url = new URL(address);
  url.search = '';
  url.hash = '';
  url.searchParams.set(PARAM, roomId);
  return url.href;
}

/**
 * Take the code out of an address. `rest` is the same address without it, for
 * the address bar: the code is only good once, so reloading must not use it again.
 */
export function readInvite(
  address: string,
): { readonly roomId: string; readonly rest: string } | null {
  const url = new URL(address);
  const roomId = url.searchParams.get(PARAM)?.trim().toUpperCase();
  if (roomId === undefined || roomId === '') return null;
  url.searchParams.delete(PARAM);
  return { roomId, rest: url.href };
}
