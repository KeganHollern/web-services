// What search engines and shared links show for the games that are pages of this site. The build puts it
// into each page's HTML (vite.config.ts), and the pages use it for their title. Armistice is an app of its
// own and has the same things in game/index.html.

export type GamePage = {
    name: string;
    path: string;
    title: string;
    description: string;
    /** 1200 x 630, the shape every site shows in full. */
    image: string;
    imageAlt: string;
    genre: string[];
};

export const gamePages = {
    hegemon: {
        name: "Hegemon",
        path: "/hegemon",
        title: "Hegemon — modern grand strategy game",
        description:
            "A free real-time grand strategy game in your browser. Pick any of 176 countries in November 2024 and run its economy, trade, diplomacy and wars.",
        image: "/link-previews/hegemon.jpg",
        imageAlt: "The game's title under a world map with missile paths between the great powers",
        genre: ["Grand strategy", "Real-time strategy"],
    },
    ping: {
        name: "Ping",
        path: "/ping",
        title: "Ping — endless jumper",
        description:
            "A free one button browser game. Bounce the ball between two shrinking paddles and stay off the floor.",
        image: "/link-previews/ping.jpg",
        imageAlt: "The game's title next to a red ball smashing into a paddle",
        genre: ["Arcade", "Endless runner"],
    },
} satisfies Record<string, GamePage>;
