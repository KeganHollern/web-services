import type { ReactNode } from "react";

import { BackLink } from "@/components/back-link";
import { PageMeta } from "@/components/page-meta";
import "@/styles/poster.css";

import { Chat } from "./chat";
import { Glasses } from "./glasses";
import type { Showing } from "./lenses";
import type { ChatState } from "./use-chat";
import "./share.css";

type FrameProps = {
    /** For the browser's tab, because this is often waiting in the background. */
    tab: string;
    name: string;
    /** What's going on, in a sentence or two. */
    says: ReactNode;
    /** What you can do about it, under that. */
    children?: ReactNode;
    /** The big box, which is where the screen will be. */
    stage: ReactNode;
    showing: Showing;
    /** Gives the stage all the room there is. */
    live?: boolean;
    chat?: ChatState;
};

/** Both sides of a share look the same. */
export function Frame({ tab, name, says, children, stage, showing, live, chat }: FrameProps) {
    return (
        <div className="poster share" data-live={live || undefined}>
            <PageMeta title={tab} description="Show your screen to one person. It goes from your browser to theirs, and nobody in between can see it." />
            <div className="share-face">
                <BackLink to="/" className="share-home">
                    Home
                </BackLink>
                <Glasses showing={showing} />
            </div>
            <main>
                <div className="share-side">
                    <h1>{name}</h1>
                    <div>
                        <p role="status">{says}</p>
                        {children}
                    </div>
                </div>
                <div className="share-stage">{stage}</div>
                {chat?.open && <Chat chat={chat} />}
            </main>
        </div>
    );
}
