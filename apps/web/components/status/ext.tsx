import type { ReactNode } from "react";

/** External explorer link (HashScan, Etherscan, ENS app, mirror REST). */
export function Ext({ href, children, mono = true }: { href: string; children: ReactNode; mono?: boolean }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={`${mono ? "font-mono " : ""}text-primary underline-offset-4 hover:underline`}>
      {children}
    </a>
  );
}
