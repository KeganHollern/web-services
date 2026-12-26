import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Frame } from "./frame";
import type { Showing } from "./lenses";
import { ChatButton, Check, RelayOffer, Screen } from "./pieces";
import { useChat } from "./use-chat";
import { useViewer } from "./use-viewer";

export function Viewer({ hash }: { hash: string }) {
    const { call, over, stream, leave } = useViewer(hash);
    const chat = useChat(call.channel);
    const [video, setVideo] = useState<HTMLVideoElement | null>(null);

    const showing = useMemo<Showing>(() => {
        if (video) return { kind: "screen", video };
        if (call.code && !call.connected) return { kind: "code", code: call.code };
        return { kind: over ? "nothing" : "calling" };
    }, [video, call.code, call.connected, over]);

    if (over) {
        return (
            <Frame
                tab="Nothing to watch"
                name="Watch"
                says={over.why}
                showing={showing}
                stage={
                    <div className="share-actions">
                        {over.retry && (
                            <button type="button" className="poster-button" onClick={() => window.location.reload()}>
                                Try again
                            </button>
                        )}
                        <Link to="/share" className={over.retry ? "share-quiet" : "poster-button"}>
                            Share my screen
                        </Link>
                    </div>
                }
            />
        );
    }

    if (!call.code) {
        return (
            <Frame tab="Connecting" name="Watch" says="Someone wants to show you their screen. Connecting to them." showing={showing} stage={null}>
                <RelayOffer call={call} />
            </Frame>
        );
    }

    if (!call.connected) {
        return (
            <Frame
                tab="Check the number"
                name="Watch"
                says="Call them or ask in person: is their number the same? If it's different, someone is in between, so stop."
                showing={showing}
                stage={
                    <Check
                        call={call}
                        onConfirm={call.confirm}
                        onDifferent={() => leave("You stopped because the numbers were different. Ask them for a new link.")}
                    />
                }
            >
                <RelayOffer call={call} />
            </Frame>
        );
    }

    return (
        <Frame
            tab="Watching their screen"
            name="Watch"
            says={
                !stream
                    ? "You're connected. They're picking what to show you."
                    : call.path === "relay"
                      ? "Their screen, live. It comes through a relay, which can't read it."
                      : "Their screen, live and straight to you."
            }
            showing={showing}
            live={!!stream}
            chat={chat}
            stage={stream && <Screen stream={stream} video={setVideo} fullscreen />}
        >
            <RelayOffer call={call} />
            <div className="share-actions">
                <button type="button" className="share-quiet" onClick={() => leave("You left. The link still works while their page is open.", true)}>
                    Leave
                </button>
                <ChatButton chat={chat} />
            </div>
        </Frame>
    );
}
