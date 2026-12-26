import { Maximize, Minimize } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";

import type { Call } from "./use-call";
import type { ChatState } from "./use-chat";

/** The number both sides have to compare. */
export function Check({ call, onConfirm, onDifferent }: { call: Call; onConfirm: () => void; onDifferent: () => void }) {
    return (
        <div className="share-check">
            <p className="share-code">{call.code}</p>
            {call.mine ? (
                <p className="share-note">Now they have to check it too.</p>
            ) : (
                <div className="share-actions">
                    <button type="button" className="poster-button" onClick={onConfirm}>
                        It&apos;s the same
                    </button>
                    <button type="button" className="share-quiet" onClick={onDifferent}>
                        It&apos;s different
                    </button>
                </div>
            )}
        </div>
    );
}

/** Comes up when the two can't reach each other. */
export function RelayOffer({ call }: { call: Call }) {
    if (call.relay === "off" || call.relay === "on") return null;
    return (
        <div className="share-relay" role="alert">
            <p>
                {call.relay === "asked"
                    ? "They want to use a relay, because you two can't reach each other directly. It passes the picture along and can't read it."
                    : "You two can't reach each other directly. A relay can pass the picture along, and it can't read it."}
            </p>
            {call.relayProblem && <p>{call.relayProblem}</p>}
            <div className="share-actions">
                <button type="button" className="poster-button" aria-disabled={call.relay === "starting"} onClick={call.startRelay}>
                    {call.relay === "starting" ? "Starting it" : "Use the relay"}
                </button>
                <button type="button" className="share-quiet" onClick={call.declineRelay}>
                    Not now
                </button>
            </div>
        </div>
    );
}

export function ChatButton({ chat }: { chat: ChatState }) {
    if (!chat.ready) return null;
    return (
        <button type="button" className="share-quiet" aria-expanded={chat.open} onClick={() => chat.setOpen(!chat.open)}>
            Chat
            {chat.unread > 0 && (
                <span className="share-unread">
                    {chat.unread}
                    <span className="sr-only"> new</span>
                </span>
            )}
        </button>
    );
}

/** The shared screen. Whoever watches can make it fill theirs. */
export function Screen({ stream, video, fullscreen }: { stream: MediaStream; video: (element: HTMLVideoElement | null) => void; fullscreen?: boolean }) {
    const own = useRef<HTMLVideoElement>(null);
    const box = useRef<HTMLDivElement>(null);

    useEffect(() => {
        own.current!.srcObject = stream;
        video(own.current);
        return () => video(null);
    }, [stream, video]);

    return (
        <div ref={box} className="share-screen">
            {/* It has no sound, and saying so lets every browser start it by itself. */}
            <video ref={own} autoPlay playsInline muted />
            {fullscreen && <FullscreenButton box={box} video={own} />}
        </div>
    );
}

/** iPhones only do this for a video, and with a name of their own. */
type IPhoneVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

function FullscreenButton({ box, video }: { box: RefObject<HTMLElement | null>; video: RefObject<HTMLVideoElement | null> }) {
    const [on, setOn] = useState(false);

    useEffect(() => {
        const update = () => setOn(!!document.fullscreenElement);
        document.addEventListener("fullscreenchange", update);
        return () => document.removeEventListener("fullscreenchange", update);
    }, []);

    const toggle = () => {
        if (document.fullscreenElement) void document.exitFullscreen();
        else if (box.current?.requestFullscreen) box.current.requestFullscreen().catch(() => {});
        else (video.current as IPhoneVideo | null)?.webkitEnterFullscreen?.();
    };

    const Icon = on ? Minimize : Maximize;
    return (
        <button type="button" className="share-fullscreen" onClick={toggle}>
            <Icon aria-hidden />
            <span className="sr-only">{on ? "Leave full screen" : "Full screen"}</span>
        </button>
    );
}
