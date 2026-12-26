/** Twenty random bytes, written as 40 characters. */
const KEY = /^[0-9a-f]{40}$/;

export function createKey(): string {
    return [...crypto.getRandomValues(new Uint8Array(20))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The key is after the #, which browsers never send to the server. */
export const secretLink = (origin: string, id: string, key: string) => `${origin}/secret/s/${id}#${key}`;

/** The key from a link's #, or null when part of it is missing. */
export function readKey(hash: string): string | null {
    const key = hash.replace(/^#/, "");
    return KEY.test(key) ? key : null;
}
