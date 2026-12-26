import { Check, Copy, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";

type CopyButtonProps = {
    text: string;
    children?: ReactNode;
    /** Shows an icon instead of `children`, which then only names the button. */
    icon?: boolean;
    className?: string;
    ref?: Ref<HTMLButtonElement>;
};

/** Copies `text`, and says so for two seconds. */
export function CopyButton({ text, children = "Copy", icon, className, ref }: CopyButtonProps) {
    const [result, setResult] = useState("");
    const timer = useRef(0);
    useEffect(() => () => window.clearTimeout(timer.current), []);

    const copy = async () => {
        let message = "Copied";
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            message = "Copy failed";
        }
        setResult(message);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setResult(""), 2000);
    };

    const Icon = { "": Copy, Copied: Check }[result] ?? X;

    return (
        <>
            <button ref={ref} type="button" className={className} onClick={copy} data-result={result || undefined}>
                {icon ? (
                    <>
                        <Icon aria-hidden />
                        <span className="sr-only">{children}</span>
                    </>
                ) : (
                    result || children
                )}
            </button>
            <span role="status" className="sr-only">
                {result}
            </span>
        </>
    );
}
