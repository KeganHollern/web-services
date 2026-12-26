import { Children, isValidElement, type ReactNode } from "react";

type Code = { className?: string; children?: ReactNode };

/** The code and the language of a ``` block, from what MDX puts inside its <pre>. */
export function readFence(children: ReactNode): { code: string; language: string } {
    const element = Children.toArray(children).find((child) => isValidElement<Code>(child));
    const { className, children: source } = isValidElement<Code>(element) ? element.props : { className: "", children };
    return {
        code: Children.toArray(source)
            .filter((part) => typeof part === "string")
            .join("")
            .replace(/\n+$/, ""),
        language: className?.match(/language-(\S+)/)?.[1] ?? "text",
    };
}
