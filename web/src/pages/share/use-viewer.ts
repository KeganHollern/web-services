import { useCallback, useEffect, useRef, useState } from "react";

import { parseShareUrl, type ParsedShareUrl } from "@/lib/share/crypto";
import { createViewerSession } from "@/lib/share/rtc";
import { SignalingClient } from "@/lib/share/signaling";

import { useCall } from "./use-call";
import { createWireBridge } from "./wire";

/** Their page answers by itself, so this is long enough. Checking the number can take as long as it wants. */
const ANSWER_WITHIN = 10_000;

/** Why there's nothing to watch anymore. */
type Over = { why: string; retry?: boolean };

/** The side that watches. */
export function useViewer(hash: string) {
    const call = useCall();
    const { begin, listen, unreachable } = call;
    const [over, setOver] = useState<Over | null>(null);
    const [stream, setStream] = useState<MediaStream | null>(null);
    const hangUp = useRef<(over: Over) => void>(() => {});

    useEffect(() => {
        let client: SignalingClient | undefined;
        let watchdog = 0;
        let done = false;

        const close = () => {
            done = true;
            window.clearTimeout(watchdog);
            client?.close();
            begin(null);
            setStream(null);
        };
        const finish = (why: Over) => {
            if (done) return;
            close();
            setOver(why);
        };
        hangUp.current = finish;

        const join = async () => {
            let link: ParsedShareUrl;
            try {
                link = parseShareUrl(hash);
            } catch {
                finish({ why: "A piece of this link is missing. Ask them to send all of it again." });
                return;
            }
            client = new SignalingClient(link.key);
            try {
                await client.connect(link.roomId);
            } catch {
                finish({ why: "This link doesn't work anymore. Ask them for a new one." });
                return;
            }
            if (done) {
                client.close();
                return;
            }

            const bridge = createWireBridge(client);
            listen(bridge);
            const session = createViewerSession({ signaling: bridge.transport, onIceFail: unreachable, onStream: setStream });
            const started = () => session.getRemoteFingerprint() !== null;

            client.on("error", ({ message }) => {
                if (message === "decrypt failed") finish({ why: "The key in this link is wrong. Ask them to send all of it again." });
            });
            client.on("peer-left", () => finish({ why: started() ? "They stopped sharing." : "They left before it started." }));
            client.on("close", ({ reason }) => {
                finish({ why: reason === "room full" ? "Someone else is already watching with this link." : "The connection broke.", retry: true });
            });
            begin(session);

            watchdog = window.setTimeout(() => {
                if (!started()) finish({ why: "Nothing came from their side. Ask them if their page is still open.", retry: true });
            }, ANSWER_WITHIN);
        };
        // A moment later, so that a page that's gone again right away doesn't take the only seat.
        const timer = window.setTimeout(join);

        return () => {
            window.clearTimeout(timer);
            close();
        };
    }, [hash, begin, listen, unreachable]);

    const leave = useCallback((why: string, retry?: boolean) => hangUp.current({ why, retry }), []);

    return { call, over, stream, leave };
}
