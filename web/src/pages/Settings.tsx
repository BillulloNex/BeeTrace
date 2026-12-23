import { Plus } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, type ApiKey, type NewKeys } from "../api";
import { Badge } from "../catalyst/badge";
import { Button } from "../catalyst/button";
import { DescriptionDetails, DescriptionList, DescriptionTerm } from "../catalyst/description-list";
import { Dialog, DialogActions, DialogDescription, DialogTitle } from "../catalyst/dialog";
import { Divider } from "../catalyst/divider";
import { Heading, Subheading } from "../catalyst/heading";
import { Input } from "../catalyst/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { Text } from "../catalyst/text";
import { NewKeysDialog } from "../components/keys";
import { ModelPrices } from "../components/model-prices";
import { useProject, useRetire } from "../components/layout";
import { CopyButton, ErrorState, LoadingState } from "../components/ui";
import { fmtBytes, fmtNum, fmtRelative } from "../format";

export function SettingsPage() {
  const { projectId, project } = useProject();
  const qc = useQueryClient();
  const [name, setName] = useState(project?.name ?? "");
  const [newKeys, setNewKeys] = useState<NewKeys | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  useEffect(() => setName(project?.name ?? ""), [project?.name]);

  const refresh = () => qc.invalidateQueries({ queryKey: ["projects"] });
  const rename = useMutation({ mutationFn: () => api.renameProject(projectId, name.trim()), onSuccess: refresh });
  const createKey = useMutation({
    mutationFn: () => api.createKey(projectId),
    onSuccess: async (k) => {
      await refresh();
      setNewKeys(k);
    },
  });
  const revoke = useMutation({
    mutationFn: (k: ApiKey) => api.revokeKey(projectId, k.public_key),
    onSuccess: async () => {
      await refresh();
      setRevoking(null);
    },
  });

  const retire = useRetire();

  if (!project) return <LoadingState />;
  const origin = window.location.origin;

  return (
    <>
      <Heading>Settings</Heading>

      <section className="mt-8 grid gap-x-8 gap-y-6 sm:grid-cols-2">
        <div className="space-y-1">
          <Subheading>Project name</Subheading>
          <Text>Shown in the project switcher and on the projects page.</Text>
        </div>
        <form
          className="flex gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && name.trim() !== project.name) rename.mutate();
          }}
        >
          <Input aria-label="Project name" value={name} onChange={(e) => setName(e.target.value)} />
          <Button type="submit" disabled={!name.trim() || name.trim() === project.name || rename.isPending}>
            Save
          </Button>
        </form>
      </section>

      <Divider className="my-8" soft />

      <section>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <Subheading>API keys</Subheading>
            <Text>Clients authenticate with HTTP Basic auth: public key as the user, secret key as the password.</Text>
          </div>
          <Button onClick={() => createKey.mutate()} disabled={createKey.isPending}>
            <Plus />
            Create new API key
          </Button>
        </div>
        <Table dense className="mt-4">
          <TableHead>
            <TableRow>
              <TableHeader>Public key</TableHeader>
              <TableHeader>Origin</TableHeader>
              <TableHeader>Created</TableHeader>
              <TableHeader className="text-right">
                <span className="sr-only">Actions</span>
              </TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {project.keys.map((k) => (
              <TableRow key={k.public_key}>
                <TableCell className="font-mono text-xs">{k.public_key}</TableCell>
                <TableCell>{k.hash_scheme === "langfuse" ? <Badge color="blue">Imported from Langfuse</Badge> : <Badge>BeeTrace</Badge>}</TableCell>
                <TableCell className="text-muted-foreground">{fmtRelative(k.created_at)}</TableCell>
                <TableCell className="text-right">
                  <Button plain onClick={() => setRevoking(k)}>
                    Revoke
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      <Divider className="my-8" soft />

      <ModelPrices projectId={projectId} />

      <Divider className="my-8" soft />

      <section className="grid gap-x-8 gap-y-6 sm:grid-cols-2">
        <div className="space-y-1">
          <Subheading>Endpoints</Subheading>
          <Text>
            Langfuse SDKs only need the host. Claude Code and other OpenTelemetry exporters use the traces endpoint.
            Creating a key shows ready-to-paste config.
          </Text>
        </div>
        <DescriptionList>
          <DescriptionTerm>Host</DescriptionTerm>
          <DescriptionDetails className="flex items-center justify-between gap-2 font-mono text-xs">
            {origin}
            <CopyButton value={origin} />
          </DescriptionDetails>
          <DescriptionTerm>OTLP traces</DescriptionTerm>
          <DescriptionDetails className="flex items-center justify-between gap-2 font-mono text-xs break-all">
            {origin}/api/public/otel/v1/traces
            <CopyButton value={`${origin}/api/public/otel/v1/traces`} />
          </DescriptionDetails>
        </DescriptionList>
      </section>

      <Divider className="my-8" soft />

      <section className="grid gap-x-8 gap-y-6 sm:grid-cols-2">
        <div className="space-y-1">
          <Subheading>Storage</Subheading>
          <Text>Traces and totals are kept forever. After about 14 days a trace moves to long-term storage: it stays in the lists and opens a little slower.</Text>
        </div>
        <DescriptionList>
          <DescriptionTerm>Traces</DescriptionTerm>
          <DescriptionDetails>{fmtNum(project.stats?.traces ?? 0)}</DescriptionDetails>
          <DescriptionTerm>Recent observations</DescriptionTerm>
          <DescriptionDetails>{fmtNum(project.stats?.observations ?? 0)}</DescriptionDetails>
          <DescriptionTerm>Database size</DescriptionTerm>
          <DescriptionDetails>{fmtBytes(project.stats?.databaseBytes ?? 0)} of 10 GB</DescriptionDetails>
          <DescriptionTerm>Project ID</DescriptionTerm>
          <DescriptionDetails className="font-mono text-xs">{project.id}</DescriptionDetails>
        </DescriptionList>
      </section>

      <Divider className="my-8" soft />

      <section className="grid gap-x-8 gap-y-6 sm:grid-cols-2">
        <div className="space-y-1">
          <Subheading>{project.retired_at ? "This project is retired" : "Retire project"}</Subheading>
          <Text>
            {project.retired_at
              ? `Retired ${fmtRelative(project.retired_at)}. It is hidden from the project switcher and all-project totals. Its traces are kept, and its keys still work.`
              : "Hides it from the project switcher and all-project totals. Its traces are kept, its keys still work, and you can restore it at any time."}
          </Text>
        </div>
        <div>
          <Button outline disabled={retire.isPending} onClick={() => retire.mutate({ project, retire: !project.retired_at })}>
            {project.retired_at ? "Restore project" : "Retire project"}
          </Button>
          {retire.error ? <ErrorState error={retire.error} /> : null}
        </div>
      </section>

      <NewKeysDialog keys={newKeys} title="New API key" onClose={() => setNewKeys(null)} />

      <Dialog open={revoking !== null} onClose={() => setRevoking(null)}>
        <DialogTitle>Revoke this API key?</DialogTitle>
        <DialogDescription>
          Clients using <span className="font-mono">{revoking?.public_key}</span> will be rejected immediately. This
          cannot be undone.
        </DialogDescription>
        <DialogActions>
          <Button plain onClick={() => setRevoking(null)}>
            Cancel
          </Button>
          <Button color="red" onClick={() => revoking && revoke.mutate(revoking)} disabled={revoke.isPending}>
            Revoke key
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
