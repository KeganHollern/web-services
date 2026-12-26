import { useCallback, useEffect, useRef, useState } from "react";

import { fetchTurnConfig } from "@/api/turn";
import type { DataChannelHandle, PeerSession, TransportKind } from "@/lib/share/rtc";

import { computeSAS } from "./sas";
import type { AppMessage, WireBridge } from "./wire";

const CHAT = "chat";

/** "offered" when the two can't reach each other, and "asked" when the other side already uses the relay. */
export type Relay = "off" | "offered" | "asked" | "starting" | "on";

export type Call = ReturnType<typeof useCall>;

/** What both sides do the same way once they've found each other: check the number, chat, and use a relay if they have to. */
export function useCall() {
    const [session, setSession] = useState<PeerSession | null>(null);
    const [code, setCode] = useState("");
    const [mine, setMine] = useState(false);
    const [theirs, setTheirs] = useState(false);
    const [relay, setRelay] = useState<Relay>("off");
    const [relayProblem, setRelayProblem] = useState("");
    const [path, setPath] = useState<TransportKind | null>(null);
    const [channel, setChannel] = useState<DataChannelHandle | null>(null);
    const bridge = useRef<WireBridge | null>(null);
    const connected = mine && theirs;

    const begin = useCallback((next: PeerSession | null) => {
        setSession(next);
        setCode("");
        setMine(false);
        setTheirs(false);
        setRelay("off");
        setRelayProblem("");
        setPath(null);
    }, []);

    /** Once for every room, because a room can see several people come and go. */
    const listen = useCallback((next: WireBridge) => {
        bridge.current = next;
        next.onAppMessage((message: AppMessage) => {
            if (message.kind === "sas-confirmed") setTheirs(true);
            else setRelay((now) => (now === "on" || now === "starting" ? now : "asked"));
        });
    }, []);

    const unreachable = useCallback(() => setRelay("offered"), []);

    useEffect(() => () => session?.dispose(), [session]);

    useEffect(() => {
        if (!session) return;
        let over = false;
        const timer = window.setInterval(() => {
            const local = session.getLocalFingerprint();
            const remote = session.getRemoteFingerprint();
            if (!local || !remote) return;
            window.clearInterval(timer);
            void computeSAS(local, remote).then((next) => {
                if (!over) setCode(next);
            });
        }, 100);
        return () => {
            over = true;
            window.clearInterval(timer);
        };
    }, [session]);

    useEffect(() => {
        if (!session) return;
        let over = false;
        const look = async () => {
            const next = await session.getTransport();
            if (over || !next) return;
            setPath(next);
            // They found each other after all.
            setRelay((now) => (now === "offered" || now === "asked" ? "off" : now));
        };
        const timer = window.setInterval(look, 3000);
        void look();
        return () => {
            over = true;
            window.clearInterval(timer);
        };
    }, [session, connected, relay]);

    useEffect(() => {
        if (!session || !connected) return;
        let over = false;
        let opened: DataChannelHandle | undefined;
        session.openDataChannel(CHAT).then(
            (next) => {
                opened = next;
                if (over) next.close();
                else setChannel(next);
            },
            () => {
                // It closed before it opened, so there's no chat this time.
            },
        );
        return () => {
            over = true;
            opened?.close();
            setChannel(null);
        };
    }, [session, connected]);

    const confirm = () => {
        setMine(true);
        void bridge.current?.sendApp({ kind: "sas-confirmed" });
    };

    const startRelay = async () => {
        if (!session || relay === "starting") return;
        setRelay("starting");
        setRelayProblem("");
        try {
            const { iceServers } = await fetchTurnConfig();
            await session.enableRelay(iceServers);
            setRelay("on");
            void bridge.current?.sendApp({ kind: "relay-enabled" });
        } catch {
            setRelay("offered");
            setRelayProblem("The relay isn't there right now. Another network might work, like your phone's.");
        }
    };

    const declineRelay = () => setRelay("off");

    return { session, code, mine, theirs, connected, path, relay, relayProblem, channel, begin, listen, unreachable, confirm, startRelay, declineRelay };
}
