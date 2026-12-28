// Fills the head of the built index.html for one page. Sites that show link previews don't run JavaScript,
// so what <PageMeta> adds later is never seen by them.

import type { GamePage } from "../pages/game-pages";

export const SITE = "https://lystic.dev";
export const SITE_NAME = "lystic.dev";

type PageHead = {
    title: string;
    description: string;
    url: string;
    /** A complete address. Most sites ignore a picture without one. */
    image: string;
    type?: "website" | "article";
    /** More tags for the end of the head. */
    extra?: string[];
};

export const escapeHtml = (text: string): string =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function fillHead(html: string, { title, description, url, image, type = "website", extra = [] }: PageHead): string {
    const fullTitle = escapeHtml(title === SITE_NAME || title.endsWith(` | ${SITE_NAME}`) ? title : `${title} | ${SITE_NAME}`);
    const values = {
        'name="description"': escapeHtml(description),
        'property="og:title"': fullTitle,
        'property="og:description"': escapeHtml(description),
        'property="og:type"': type,
        'property="og:image"': escapeHtml(image),
        'name="twitter:title"': fullTitle,
        'name="twitter:description"': escapeHtml(description),
        'name="twitter:image"': escapeHtml(image),
    };
    let filled = html.replace(/<title>[^<]*<\/title>/, () => `<title>${fullTitle}</title>`);
    for (const [tag, value] of Object.entries(values)) {
        filled = filled.replace(
            new RegExp(`(<meta\\s+${tag}[^>]*?content=")[^"]*(")`),
            (_, before: string, after: string) => before + value + after,
        );
    }
    const added = [
        `<link rel="canonical" href="${escapeHtml(url)}" />`,
        `<meta property="og:url" content="${escapeHtml(url)}" />`,
        ...extra,
    ];
    return filled.replace("</head>", () => `${added.map((tag) => `  ${tag}\n`).join("")}</head>`);
}

/** The page of a game, with a description of it in the form search engines read (schema.org). */
export function fillGameHead(html: string, game: GamePage): string {
    const url = SITE + game.path;
    const image = SITE + game.image;
    const about = {
        "@context": "https://schema.org",
        "@type": ["VideoGame", "WebApplication"],
        name: game.name,
        description: game.description,
        url,
        image,
        genre: game.genre,
        applicationCategory: "GameApplication",
        operatingSystem: "Any",
        gamePlatform: "Web browser",
        playMode: "https://schema.org/SinglePlayer",
        isAccessibleForFree: true,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        author: { "@type": "Person", name: "Kegan Hollern", url: SITE },
    };
    return fillHead(html, {
        title: game.title,
        description: game.description,
        url,
        image,
        extra: [
            '<meta property="og:image:width" content="1200" />',
            '<meta property="og:image:height" content="630" />',
            `<meta property="og:image:alt" content="${escapeHtml(game.imageAlt)}" />`,
            // A "<" could end the script early.
            `<script type="application/ld+json">${JSON.stringify(about).replace(/</g, "\\u003c")}</script>`,
        ],
    });
}
