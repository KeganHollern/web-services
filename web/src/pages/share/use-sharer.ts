import { useCallback, useEffect, useRef, useState } from "react";

import { encodeShareUrl, generateRoomKey } from "@/lib/share/crypto";
import { createSharerSession, type PeerSession } from "@/lib/share/rtc";
import { SignalingClient, createRoom } from "@/lib/share/signaling";

import { useCall } from "./use-call";
import { createWireBridge } from "./wire";

type Phase = "idle" | "starting" | "waiting" | "paired" | "closed";

const stopAll = (stream: MediaStream | null) => stream?.getTracks().forEach((track) => track.stop());

/** The side that shows its screen: gets a link, waits for someone, and sends the picture once both have checked the number. */
export function useSharer() {
    const call = useCall();
    const { begin, listen, unreachable } = call;
    const [phase, setPhase] = useState<Phase>("idle");
    const [link, setLink] = useState("");
    const [note, setNote] = useState("");
    const [stream, setStream] = useState<MediaStream | null>(null);
    /** The same as the state, for what comes back later and has to know if it's still wanted. */
    const now = useRef<{ client: SignalingClient | null; session: PeerSession | null; stream: MediaStream | null; picking: boolean }>({
        client: null,
        session: null,
        stream: null,
        picking: false,
    });

    const setCall = useCallback(
        (session: PeerSession | null) => {
            stopAll(now.current.stream);
            now.current.stream = null;
            now.current.session = session;
            setStream(null);
            begin(session);
        },
        [begin],
    );

    const stop = useCallback(
        (why = "") => {
            now.current.client?.close();
            now.current.client = null;
            setCall(null);
            setPhase("idle");
            setLink("");
            setNote(why);
        },
        [setCall],
    );

    useEffect(() => {
        const last = now.current;
        return () => {
            last.client?.close();
            last.client = null;
            stopAll(last.stream);
        };
    }, []);

    const start = async () => {
        if (phase === "starting") return;
        setPhase("starting");
        setNote("");
        const key = generateRoomKey();
        const client = new SignalingClient(key);
        now.current.client = client;
        try {
            const room = await createRoom();
            await client.connect(room);
            if (now.current.client !== client) {
                client.close();
                return;
            }
            const bridge = createWireBridge(client);
            listen(bridge);
            client.on("peer-joined", () => {
                setNote("");
                setCall(createSharerSession({ signaling: bridge.transport, onIceFail: unreachable }));
                setPhase("paired");
            });
            client.on("peer-left", () => {
                bridge.resetRtcHandler();
                setCall(null);
                setPhase("waiting");
                setNote("They left. The link still works if they want to come back.");
            });
            client.on("close", () => {
                now.current.client = null;
                setCall(null);
                setPhase("closed");
            });
            setLink(`${window.location.origin}/share/${encodeShareUrl(room, key)}`);
            setPhase("waiting");
        } catch {
            if (now.current.client === client) stop("That didn't work, so there's no link yet. Try again.");
        }
    };

    /** Browsers only open their picker right after a click. */
    const pick = async () => {
        const { session } = now.current;
        if (!session || now.current.picking) return;
        now.current.picking = true;
        setNote("");
        let picked: MediaStream;
        try {
            picked = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        } catch (error) {
            const cancelled = error instanceof DOMException && error.name === "NotAllowedError";
            if (now.current.session === session) {
                setNote(cancelled ? "Nothing picked, so they see nothing yet." : "Your browser couldn't show that. Try picking something else.");
            }
            return;
        } finally {
            now.current.picking = false;
        }
        if (now.current.session !== session) {
            stopAll(picked);
            return;
        }
        // The browser has its own button to stop, too.
        picked.getVideoTracks()[0]?.addEventListener("ended", () => stop("You stopped sharing."));
        now.current.stream = picked;
        setStream(picked);
        try {
            await session.attachMedia(picked);
        } catch {
            if (now.current.session === session) stop("Your screen didn't get through. Try again with a new link.");
        }
    };

    const confirm = () => {
        call.confirm();
        // They were first, so this click is the last one needed.
        if (call.theirs) void pick();
    };

    return { call, phase, link, note, stream, start, stop, pick, confirm };
}
