import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import type { ReactNode } from "react";
import { CodeBlock } from "./code-block";
import { BlogImage, ParagraphWithCaptions, YouTube } from "./post-parts";
import { VideoPlayer } from "./video-player";

const github = {
  input: ({ children, ...props }: { children: ReactNode } & React.HTMLAttributes<HTMLElement>) => (
    <Checkbox className={cn("align-middle disabled:cursor-auto", props.className)} {...props}>{children}</Checkbox>
  ),
  section: () => (<></>), // disabled section for footnote
  sup: () => (<></>), // disabled sup for footnote

  table: ({ children, ...props }: { children: ReactNode } & React.HTMLAttributes<HTMLTableElement>) => (
    <Table className={cn("w-full", props.className)} {...props}>
      {children}
    </Table>
  ),
  tbody: ({ children, ...props }: { children: ReactNode } & React.HTMLAttributes<HTMLTableSectionElement>) => (
    <TableBody className={cn(props.className)} {...props}>
      {children}
    </TableBody>
  ),
  thead: ({ children, ...props }: { children: ReactNode } & React.HTMLAttributes<HTMLTableSectionElement>) => (
    <TableHeader className={cn(props.className)} {...props}>
      {children}
    </TableHeader>
  ),
  th: ({ children, ...props }: { children: ReactNode } & React.HTMLAttributes<HTMLTableCellElement>) => (
    <TableHead className={cn("border px-4 py-2 text-left font-bold [&[align=center]]:text-center [&[align=right]]:text-right", props.className)} {...props}>
      {children}
    </TableHead>
  ),
  td: ({ children, ...props }: { children: ReactNode } & React.HTMLAttributes<HTMLTableCellElement>) => (
    <TableCell className={cn("border px-4 py-2 text-left [&[align=center]]:text-center [&[align=right]]:text-right", props.className)} {...props}>
      {children}
    </TableCell>
  ),
  tr: ({ children, ...props }: { children: ReactNode } & React.HTMLAttributes<HTMLTableRowElement>) => (
    <TableRow className={cn("even:bg-muted m-0 border-t p-0", props.className)} {...props}>
      {children}
    </TableRow>
  ),
}

/** What posts can use beyond plain Markdown. Everything else is styled in post.css. */
export const mdxComponents = {
  p: ParagraphWithCaptions,
  a: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a target="_blank" rel="noopener noreferrer" {...props}>
      {children}
    </a>
  ),
  img: BlogImage,
  video: VideoPlayer,
  pre: CodeBlock,
  ...github,
  YouTube,
  VideoPlayer,
};
