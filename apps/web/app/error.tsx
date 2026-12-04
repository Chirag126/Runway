"use client";
// Page-level error state: anything unexpected outside the per-card loaders lands here.
import { Button } from "@/components/ui/button";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto max-w-xl px-6 py-24 text-center">
      <h1 className="text-xl font-semibold">Something went wrong loading Runway</h1>
      <p className="mt-2 text-sm text-muted-foreground">Chain data may be temporarily unreachable. Nothing on-chain is affected.</p>
      {error.digest ? <p className="mt-2 font-mono text-xs text-muted-foreground">ref {error.digest}</p> : null}
      <Button className="mt-6" onClick={reset}>
        Try again
      </Button>
    </main>
  );
}
