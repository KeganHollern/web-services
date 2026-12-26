import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";

import { cn } from "@/lib/utils";

export function BackLink({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
    return (
        <Link to={to} className={cn("poster-back", className)}>
            <ArrowLeft aria-hidden /> {children}
        </Link>
    );
}
