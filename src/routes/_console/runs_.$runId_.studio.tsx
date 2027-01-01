import { lazy, Suspense } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { ContentLayout, Header, StatusIndicator } from "@cloudscape-design/components";
import { z } from "zod";

// The editor and the terminal exist in browsers only, and are large.
const Studio = lazy(() => import("@/components/studio/studio"));

export const Route = createFileRoute("/_console/runs_/$runId_/studio")({
  ssr: false,
  validateSearch: z.object({ path: z.string().optional(), line: z.number().int().optional() }),
  component: StudioRoute,
});

function StudioRoute() {
  const { runId } = Route.useParams();
  const { path, line } = Route.useSearch();
  return (
    <ContentLayout header={<Header variant="h1">Studio</Header>}>
      <Suspense fallback={<StatusIndicator type="loading">Loading the editor</StatusIndicator>}>
        <Studio runId={runId} path={path} line={line} />
      </Suspense>
    </ContentLayout>
  );
}
