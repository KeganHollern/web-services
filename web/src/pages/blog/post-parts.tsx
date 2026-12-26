import { Lightbox } from "@/components/lightbox";
import { cn } from "@/lib/utils";
import React, { useState, type ReactNode } from "react";
import { VideoPlayer } from "./video-player";

function getAlignmentClass(className?: string): string {
  if (!className) return "mx-auto";
  if (className.includes("alignleft")) return "mr-auto";
  if (className.includes("alignright")) return "ml-auto";
  return "mx-auto"; // aligncenter, alignnone, or default
}

export function BlogImage(props: React.ImgHTMLAttributes<HTMLImageElement> & { caption?: string }) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const { caption, className, width, title, ...imgProps } = props;
  const displayCaption = caption || title;

  return (
    <>
      <figure className={cn("post-image", getAlignmentClass(className))}>
        <button type="button" onClick={() => setLightboxOpen(true)} aria-label={`Enlarge ${imgProps.alt || "image"}`}>
          <img {...imgProps} style={width ? { maxWidth: `min(${width}px, 100%)` } : undefined} />
        </button>
        {displayCaption && <figcaption>{displayCaption}</figcaption>}
      </figure>
      <Lightbox open={lightboxOpen} onOpenChange={setLightboxOpen} label={imgProps.alt || "Image"} className="poster-colors">
        <div className="flex items-center justify-center p-4">
          <img
            src={imgProps.src}
            alt={imgProps.alt}
            className="max-w-full max-h-[85vh] object-contain"
          />
        </div>
      </Lightbox>
    </>
  );
}

export function ParagraphWithCaptions({ children, ...props }: { children?: ReactNode } & React.HTMLAttributes<HTMLParagraphElement>) {
  const childArray = React.Children.toArray(children);

  // Detect [caption ...] ... [/caption] pattern around images
  const hasCaptionTag = childArray.some(
    (child) => typeof child === "string" && (child.includes("[caption") || child.includes("[/caption]"))
  );

  if (hasCaptionTag) {
    // Process children: strip [caption ...] and [/caption], extract caption text and pass to BlogImage
    const processed: ReactNode[] = [];
    let pendingCaption: string | null = null;

    for (const child of childArray) {
      if (typeof child === "string") {
        // Strip [caption ...] opening tag
        let text = child.replace(/\[caption[^\]]*\]/g, "");
        // Extract caption text before [/caption]
        const closingMatch = text.match(/^(.*?)\[\/caption\]/);
        if (closingMatch) {
          pendingCaption = closingMatch[1].trim() || null;
          text = text.replace(/.*?\[\/caption\]/, "");
        }
        const trimmed = text.trim();
        if (trimmed) {
          processed.push(trimmed);
        }
      } else if (React.isValidElement(child) && child.type === BlogImage) {
        // Apply pending caption to this image
        const imgChild = child as React.ReactElement<React.ImgHTMLAttributes<HTMLImageElement> & { caption?: string }>;
        // Look ahead for caption text after this image
        const idx = childArray.indexOf(child);
        const next = childArray[idx + 1];
        let caption = pendingCaption;
        if (!caption && typeof next === "string") {
          const match = next.match(/^([^[]+)\[\/caption\]/);
          if (match) {
            caption = match[1].trim();
          }
        }
        processed.push(
          <BlogImage key={imgChild.key} {...imgChild.props} caption={caption || undefined} />
        );
        pendingCaption = null;
      } else {
        processed.push(child);
      }
    }
    return <div {...props}>{processed}</div>;
  }

  const hasBlockChild = childArray.some((child) => {
    if (!React.isValidElement(child)) return false;
    return child.type === BlogImage || child.type === VideoPlayer;
  });

  if (hasBlockChild) {
    return <div {...props}>{children}</div>;
  }

  return <p {...props}>{children}</p>;
}

export function YouTube({ id }: { id: string }) {
  return (
    <iframe
      className="post-youtube"
      src={`https://www.youtube.com/embed/${id}`}
      title="YouTube video player"
      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
      referrerPolicy="strict-origin-when-cross-origin"
      allowFullScreen
    />
  );
}
