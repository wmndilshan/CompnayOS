import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ContentLayout, Header, Table, Box, StatusIndicator, Button, SpaceBetween } from "@cloudscape-design/components";
import { getProviders, postTestProvider } from "@/lib/os/fns";

export const Route = createFileRoute("/_console/settings/providers")({ component: ProvidersPage });

function ProvidersPage() {
  const q = useQuery({ queryKey: ["providers"], queryFn: () => getProviders() });
  const [results, setResults] = useState<Record<string, { ok: boolean; text?: string; reason?: string }>>({});
  const test = useMutation({
    mutationFn: (id: "grok" | "deepseek" | "gemini") => postTestProvider({ data: { id } }),
    onSuccess: (result, id) => setResults((r) => ({ ...r, [id]: result })),
  });

  return (
    <ContentLayout header={<Header variant="h1" description="Real model provider adapters — availability is a live env-var check, test-connect makes an actual API call.">Model providers</Header>}>
      <Table
        columnDefinitions={[
          { id: "id", header: "Provider", cell: (p) => p.id },
          { id: "available", header: "Available", cell: (p) => <StatusIndicator type={p.available ? "success" : "stopped"}>{p.available ? "Key configured" : "No key set"}</StatusIndicator> },
          {
            id: "test",
            header: "Live test",
            cell: (p) => (
              <SpaceBetween direction="horizontal" size="xs">
                <Button disabled={!p.available} loading={test.isPending && test.variables === p.id} onClick={() => test.mutate(p.id as "grok" | "deepseek" | "gemini")}>
                  Test connection
                </Button>
                {results[p.id] ? <StatusIndicator type={results[p.id].ok ? "success" : "error"}>{results[p.id].ok ? `OK: ${results[p.id].text}` : results[p.id].reason}</StatusIndicator> : null}
              </SpaceBetween>
            ),
          },
        ]}
        items={q.data ?? []}
        loading={q.isLoading}
        empty={<Box textAlign="center" color="text-body-secondary">No providers configured.</Box>}
      />
    </ContentLayout>
  );
}
