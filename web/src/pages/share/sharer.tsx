import { useEffect, useMemo, useRef, useState } from "react";

import { CopyButton } from "@/components/copy-button";

import { Frame } from "./frame";
import type { Showing } from "./lenses";
import { ChatButton, Check, RelayOffer, Screen } from "./pieces";
import { QRCode } from "./qr-code";
import { useChat } from "./use-chat";
import { useSharer } from "./use-sharer";

const CAN_SHARE = !!navigator.mediaDevices?.getDisplayMedia;

export function Sharer() {
    const { call, phase, link, note, stream, start, stop, pick, confirm } = useSharer();
    const chat = useChat(call.channel);
    const [video, setVideo] = useState<HTMLVideoElement | null>(null);
    const copy = useRef<HTMLButtonElement>(null);
    const waiting = phase === "waiting";

    const showing = useMemo<Showing>(() => {
        if (video) return { kind: "screen", video };
        if (call.code && !call.connected) return { kind: "code", code: call.code };
        return { kind: waiting ? "calling" : "nothing" };
    }, [video, call.code, call.connected, waiting]);

    useEffect(() => {
        if (waiting) copy.current?.focus({ preventScroll: true });
    }, [waiting]);

    if (phase === "waiting") {
        return (
            <Frame
                tab="Waiting for them"
                name="Share"
                says={note || "Send this link to one person and keep this page open. They won't see anything until you say so."}
                showing={showing}
                stage={
                    <div className="share-link">
                        <QRCode value={link} />
                        <div>
                            <p>{link}</p>
                            <div className="share-actions">
                                <CopyButton ref={copy} text={link} className="poster-button">
                                    Copy link
                                </CopyButton>
                                <button type="button" className="share-quiet" onClick={() => stop()}>
                                    Stop
                                </button>
                            </div>
                        </div>
                    </div>
                }
            />
        );
    }

    if (phase === "paired") {
        const actions = (
            <>
                <RelayOffer call={call} />
                <div className="share-actions">
                    <button type="button" className={stream ? "poster-button" : "share-quiet"} onClick={() => stop(stream ? "You stopped sharing." : "")}>
                        {stream ? "Stop sharing" : "Stop"}
                    </button>
                    <ChatButton chat={chat} />
                </div>
            </>
        );
        if (stream) {
            return (
                <Frame tab="Sharing your screen" name="Share" says={call.path === "relay" ? "They see this, live. It goes through a relay, which can't read it." : "They see this, live and straight from you."} showing={showing} live chat={chat} stage={<Screen stream={stream} video={setVideo} />}>
                    {actions}
                </Frame>
            );
        }
        if (call.connected) {
            return (
                <Frame
                    tab="Pick what to show"
                    name="Share"
                    says={note || "You're connected. They see nothing until you pick something."}
                    showing={showing}
                    chat={chat}
                    stage={
                        <button type="button" className="poster-button" onClick={pick}>
                            Pick what to show
                        </button>
                    }
                >
                    {actions}
                </Frame>
            );
        }
        return (
            <Frame
                tab={call.code ? "They're here" : "Connecting"}
                name="Share"
                says={
                    call.code
                        ? "They're here. Call them or ask in person: is their number the same? If it's different, someone is in between, so stop."
                        : "Someone opened the link."
                }
                showing={showing}
                stage={call.code && <Check call={call} onConfirm={confirm} onDifferent={() => stop("You stopped because the numbers were different. Start again with a new link.")} />}
            >
                {actions}
            </Frame>
        );
    }

    return (
        <Frame
            tab="Share your screen"
            name="Share"
            says={
                phase === "closed"
                    ? "The connection broke, so that link doesn't work anymore."
                    : note || "Show your screen to one person. It goes from your browser to theirs, locked, so I can't see any of it."
            }
            showing={showing}
            stage={
                CAN_SHARE ? (
                    <button type="button" className="poster-button" aria-disabled={phase === "starting"} onClick={start}>
                        {phase === "starting" ? "Getting a link" : phase === "closed" ? "Start again" : "Share my screen"}
                    </button>
                ) : (
                    <p className="share-note">This browser can&apos;t share its screen, and phones usually can&apos;t. You can still open someone else&apos;s link here.</p>
                )
            }
        />
    );
}
