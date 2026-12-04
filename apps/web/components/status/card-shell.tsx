import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { Loaded } from "@/lib/result";

export function StatusCard({ title, badge, children }: { title: string; badge?: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle>{title}</CardTitle>
        {badge}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/** Loading state: shown by <Suspense> while a card's sources answer. */
export function CardSkeleton({ title }: { title: string }) {
  return (
    <StatusCard title={title}>
      <div className="space-y-2" aria-busy="true" aria-label={`Loading ${title}`}>
        <Skeleton className="h-7 w-2/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    </StatusCard>
  );
}

/** Renders the empty or error state of a Loaded<T>; returns null when there is data. */
export function NotOk<T>({ title, value }: { title: string; value: Loaded<T> }) {
  if (value.state === "ok") return null;
  if (value.state === "empty") {
    return (
      <StatusCard title={title} badge={<Badge variant="outline">empty</Badge>}>
        <p className="text-sm text-muted-foreground">{value.reason}</p>
      </StatusCard>
    );
  }
  return (
    <StatusCard title={title} badge={<Badge variant="destructive">unavailable</Badge>}>
      <p className="text-sm text-muted-foreground">Could not load right now. Other cards are unaffected.</p>
      <p className="mt-2 break-words font-mono text-xs text-destructive/80">{value.error}</p>
      <a href="/" className="mt-3 inline-block text-xs text-primary underline-offset-4 hover:underline">
        Retry
      </a>
    </StatusCard>
  );
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-mono">{children}</span>
    </div>
  );
}
