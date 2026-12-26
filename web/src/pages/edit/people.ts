import type { WebsocketProvider } from "y-websocket";

type Awareness = WebsocketProvider["awareness"];

export type Person = { id: number; name: string; color: string; you: boolean };

/** Everyone in the document, you first. Names and colors come from other browsers, so only plain ones get through. */
export function peopleIn(states: Map<number, { user?: { name?: unknown; color?: unknown } }>, you: number): Person[] {
    const people: Person[] = [];
    states.forEach(({ user }, id) => {
        if (typeof user?.color !== "string" || !/^#[0-9a-f]{6}$/i.test(user.color)) return;
        const name = typeof user.name === "string" ? user.name.replace(/[^\p{L}\p{N} ]/gu, "").slice(0, 30).trim() : "";
        people.push({ id, name: name || "Someone", color: user.color, you: id === you });
    });
    return people.sort((a, b) => Number(b.you) - Number(a.you) || a.id - b.id);
}

/** Gives everyone else's cursor and selection their color and name. y-monaco only adds the class names. */
export function cursorStyles(people: Person[]): string {
    return people
        .filter((person) => !person.you)
        .map(
            ({ id, name, color }) =>
                `.yRemoteSelection-${id}{background-color:${color}44}.yRemoteSelectionHead-${id}{background-color:${color};border-color:${color}}.yRemoteSelectionHead-${id}::after{content:"${name}"}`,
        )
        .join("");
}

export const readPeople = (awareness: Awareness) => peopleIn(awareness.getStates(), awareness.clientID);
