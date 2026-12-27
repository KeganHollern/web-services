import { cover, Modules, type PostMetadata } from "@/pages/blog/posts";

export { cover };

export const posts: PostMetadata[] = Modules.map((m) => m.metadata);

/** The row of words under the name, and the picture each one puts in the lenses. */
export const words = [
    { id: "secret", name: "Secret", href: "/secret", art: "/art/secret.webp" },
    { id: "edit", name: "Editor", href: "/edit", art: "/art/editor.webp" },
    { id: "share", name: "Share", href: "/share", art: "/art/share.webp" },
    { id: "ping", name: "Ping", href: "/ping", art: "/art/ping.webp" },
    {
        id: "projects",
        name: "Projects",
        href: "https://github.com/KeganHollern?tab=repositories",
        art: "/art/projects.webp",
    },
    { id: "blog", name: "Blog", href: "/blog", art: cover("breaking-the-sqf-firewall") },
];

/** Posts the story links to, each with the cover it puts in the lenses. */
export const story = {
    cheats: "cheating-in-escape-from-tarkov-is-easy",
    mods: "manipulating-vehicle-locality",
};

export const projects = [
    {
        name: "Armistice",
        href: "/armistice/",
        line: "A space strategy game that runs in your browser.",
        art: "/art/armistice.webp",
    },
    {
        name: "Hypr",
        href: "https://hyprlane.ai",
        line: "An AI harness for Linux and Windows.",
        art: "/art/hypr.webp",
    },
    {
        name: "HyprRadar",
        href: "https://radar.lystic.dev",
        line: "Live weather radar you can read at a glance while driving.",
        art: "/projects/radar-icon.png",
    },
    {
        name: "Panels",
        href: "https://github.com/KeganHollern?tab=repositories&q=waybar",
        line: "Popups for my Linux bar. One of them watches my 3D printer.",
        art: "/projects/printer.png",
    },
];

export const socials = [
    { label: "GitHub", href: "https://github.com/KeganHollern" },
    { label: "X", href: "https://x.com/lystic" },
    { label: "Telegram", href: "https://t.me/lmaokegan" },
    { label: "LinkedIn", href: "https://www.linkedin.com/in/kegan-hollern" },
    { label: "Discord", href: "https://discord.com/users/kegan.eth" },
    { label: "Email", href: "mailto:keganhollern@gmail.com" },
];
