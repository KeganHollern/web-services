import { encodeQR } from "qr";
import { useMemo } from "react";

export function QRCode({ value }: { value: string }) {
    const svg = useMemo(() => encodeQR(value, "svg"), [value]);
    return <div role="img" aria-label="The same link as a QR code" className="share-qr" dangerouslySetInnerHTML={{ __html: svg }} />;
}
