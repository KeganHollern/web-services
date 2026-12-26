import { useLocation } from "react-router";

import { Sharer } from "./sharer";
import { Viewer } from "./viewer";

/** With a room and its key in the link, you're the one who watches. */
export function SharePage() {
    const { hash } = useLocation();
    return hash.length > 1 ? <Viewer key={hash} hash={hash} /> : <Sharer />;
}
