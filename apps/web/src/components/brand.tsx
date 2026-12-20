import Image from "next/image";

/** The house mark and a live-text wordmark ("Chart" in the text color, "house" in the logo blue) for headers. */
export function BrandMark({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 ${className}`}>
      <Image src="/brand/mark.png" alt="" width={230} height={128} priority className="h-7 w-auto" />
      <span className="text-lg font-bold tracking-tight">
        <span className="text-fg">Chart</span>
        <span className="text-brand">house</span>
      </span>
    </span>
  );
}

/** The full logo, for sign-in and other standalone pages. */
export function Logo({ width = 240 }: { width?: number }) {
  return <Image src="/brand/logo.png" alt="Charthouse" width={960} height={494} priority style={{ width, height: "auto" }} className="mx-auto" />;
}
