/** An address as someone would write it, or as it came if it can't be read. */
export function readable(path: string) {
    try {
        return decodeURIComponent(path);
    } catch {
        return path;
    }
}
