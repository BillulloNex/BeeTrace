import {
  Check,
  ChevronRight,
  ChevronsUpDown,
  FolderOpen,
  LayoutDashboard,
  LayoutGrid,
  ListTree,
  LogOut,
  MessagesSquare,
  Plus,
  Settings,
  Users,
} from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment } from "react";
import { useLocation, useParams } from "react-router-dom";
import { api, type Project } from "../api";
import { Badge } from "../catalyst/badge";
import {
  Dropdown,
  DropdownButton,
  DropdownDivider,
  DropdownHeading,
  DropdownItem,
  DropdownLabel,
  DropdownMenu,
  DropdownSection,
} from "../catalyst/dropdown";
import { Link } from "../catalyst/link";
import { Navbar, NavbarItem, NavbarLabel, NavbarSection, NavbarSpacer } from "../catalyst/navbar";
import {
  Sidebar,
  SidebarBody,
  SidebarFooter,
  SidebarHeader,
  SidebarHeading,
  SidebarItem,
  SidebarLabel,
  SidebarSection,
  SidebarSpacer,
} from "../catalyst/sidebar";
import { SidebarLayout } from "../catalyst/sidebar-layout";
import { Logo } from "./Logo";
import { LostUploads } from "./lost-uploads";

export function useProjects() {
  return useQuery({ queryKey: ["projects"], queryFn: api.projects, staleTime: 60_000 });
}

export function useProject(): { projectId: string; project: Project | undefined } {
  const { projectId = "" } = useParams();
  const projects = useProjects();
  return { projectId, project: projects.data?.data.find((p) => p.id === projectId) };
}

/** Retires or restores a project, then refreshes the project list and everything summed over projects. */
export function useRetire() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ project, retire }: { project: Pick<Project, "id" | "name">; retire: boolean }) =>
      retire ? api.retireProject(project.id) : api.restoreProject(project.id),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: ["projects"] }), qc.invalidateQueries({ queryKey: ["overview"] })]),
  });
}

const LAST_PROJECT_KEY = "beetrace:lastProject";

export function rememberProject(id: string) {
  try {
    localStorage.setItem(LAST_PROJECT_KEY, id);
  } catch {
    // storage unavailable; not important
  }
}

export function lastProject(): string | null {
  try {
    return localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

function ProjectMenuItem({ project: p, selected }: { project: Project; selected: boolean }) {
  return (
    <DropdownItem href={`/project/${p.id}`}>
      <DropdownLabel>{p.name}</DropdownLabel>
      {selected ? (
        <span className="col-start-5 row-start-1 flex justify-self-end">
          <Check className="size-4 text-icon" aria-label="current project" />
        </span>
      ) : null}
    </DropdownItem>
  );
}

/** Active projects. Retired ones are on the projects page; only an open one is listed here, apart. */
function ProjectMenu({ current }: { current: Project | undefined }) {
  const projects = useProjects();
  return (
    <DropdownMenu className="min-w-(--button-width) lg:min-w-56" anchor="bottom start">
      <DropdownItem href="/projects">
        <LayoutGrid />
        <DropdownLabel>All projects</DropdownLabel>
      </DropdownItem>
      <DropdownDivider />
      <DropdownSection>
        <DropdownHeading>Projects</DropdownHeading>
        {(projects.data?.data ?? [])
          .filter((p) => !p.retired_at)
          .map((p) => (
            <ProjectMenuItem key={p.id} project={p} selected={p.id === current?.id} />
          ))}
      </DropdownSection>
      {current?.retired_at ? (
        <>
          <DropdownDivider />
          <DropdownSection>
            <DropdownHeading>Retired</DropdownHeading>
            <ProjectMenuItem project={current} selected />
          </DropdownSection>
        </>
      ) : null}
      <DropdownDivider />
      <DropdownItem href="/projects?new=1">
        <Plus />
        <DropdownLabel>New project…</DropdownLabel>
      </DropdownItem>
    </DropdownMenu>
  );
}

function ProjectSwitcher({ current }: { current: Project | undefined }) {
  return (
    <Dropdown>
      <DropdownButton as={SidebarItem} className="[&>*]:h-header [&>*]:px-2 [&>*]:text-subheading [&>*]:text-foreground">
        <Logo data-slot="avatar" className="size-6" />
        <SidebarLabel>{current?.name ?? "BeeTrace"}</SidebarLabel>
        <ChevronsUpDown />
      </DropdownButton>
      <ProjectMenu current={current} />
    </Dropdown>
  );
}

/** The same switcher in the mobile top bar, so changing project doesn't need the sidebar. */
function NavbarProjectSwitcher({ current }: { current: Project | undefined }) {
  return (
    <Dropdown>
      <DropdownButton as={NavbarItem}>
        <Logo data-slot="avatar" className="size-6" />
        <NavbarLabel className="text-subheading">{current?.name ?? "BeeTrace"}</NavbarLabel>
        <ChevronsUpDown />
      </DropdownButton>
      <ProjectMenu current={current} />
    </Dropdown>
  );
}

const SECTIONS: Record<string, string> = {
  traces: "Traces",
  sessions: "Sessions",
  users: "Users",
  settings: "Settings",
};

/** Mastra Studio's 40px bar across the top of the main frame: where you are, as breadcrumbs. */
function FrameHeader({ pathname, base, project }: { pathname: string; base: string | null; project?: Project }) {
  const crumbs: { label: string; href?: string; mono?: boolean }[] = [];
  if (!base) {
    crumbs.push({ label: "Projects" });
  } else {
    const rest = pathname.slice(base.length).split("/").filter(Boolean);
    crumbs.push({ label: project?.name ?? "Project", href: base });
    const section = rest[0];
    if (!section) crumbs.push({ label: "Dashboard" });
    else {
      crumbs.push({ label: SECTIONS[section] ?? section, href: rest[1] ? `${base}/${section}` : undefined });
      if (rest[1]) crumbs.push({ label: decodeURIComponent(rest[1]), mono: section === "traces" });
    }
  }
  return (
    <div className="flex h-header shrink-0 items-center border-b border-border px-4 max-lg:hidden">
      <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-label">
        {crumbs.map((c, i) => (
          <Fragment key={i}>
            {i > 0 ? <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-subtle-foreground" /> : null}
            {c.href ? (
              <Link href={c.href} className="truncate text-muted-foreground transition-colors hover:text-foreground">
                {c.label}
              </Link>
            ) : (
              <span aria-current="page" className={c.mono ? "truncate font-mono text-caption text-foreground" : "truncate text-foreground"}>
                {c.label}
              </span>
            )}
          </Fragment>
        ))}
      </nav>
      {project?.retired_at ? <Badge className="ml-2">Retired</Badge> : null}
    </div>
  );
}

export function ApplicationLayout({ onLogout, children }: { onLogout: () => void; children: React.ReactNode }) {
  const { pathname } = useLocation();
  const match = pathname.match(/^\/project\/([^/]+)/);
  const projectId = match ? decodeURIComponent(match[1]!) : null;
  const projects = useProjects();
  const current = projects.data?.data.find((p) => p.id === projectId);
  const base = projectId ? `/project/${projectId}` : null;
  const at = (suffix: string) => (base ? pathname === `${base}${suffix}` || pathname.startsWith(`${base}${suffix}/`) : false);

  return (
    <SidebarLayout
      header={<FrameHeader pathname={pathname} base={base} project={current} />}
      navbar={
        <Navbar>
          <NavbarSection className="min-w-0">
            <NavbarProjectSwitcher current={current} />
          </NavbarSection>
          <NavbarSpacer />
          <NavbarSection>
            <NavbarItem onClick={onLogout} aria-label="Sign out">
              <LogOut />
            </NavbarItem>
          </NavbarSection>
        </Navbar>
      }
      sidebar={
        <Sidebar>
          <SidebarHeader>
            <ProjectSwitcher current={current} />
          </SidebarHeader>
          <SidebarBody>
            {base ? (
              <>
                <SidebarSection>
                  <SidebarItem href={base} current={pathname === base}>
                    <LayoutDashboard />
                    <SidebarLabel>Dashboard</SidebarLabel>
                  </SidebarItem>
                </SidebarSection>
                <SidebarSection>
                  <SidebarHeading>Tracing</SidebarHeading>
                  <SidebarItem href={`${base}/traces`} current={at("/traces")}>
                    <ListTree />
                    <SidebarLabel>Traces</SidebarLabel>
                  </SidebarItem>
                  <SidebarItem href={`${base}/sessions`} current={at("/sessions")}>
                    <MessagesSquare />
                    <SidebarLabel>Sessions</SidebarLabel>
                  </SidebarItem>
                  <SidebarItem href={`${base}/users`} current={at("/users")}>
                    <Users />
                    <SidebarLabel>Users</SidebarLabel>
                  </SidebarItem>
                </SidebarSection>
                <SidebarSpacer />
                <SidebarSection>
                  <SidebarItem href={`${base}/settings`} current={at("/settings")}>
                    <Settings />
                    <SidebarLabel>Settings</SidebarLabel>
                  </SidebarItem>
                </SidebarSection>
              </>
            ) : (
              <SidebarSection>
                <SidebarItem href="/projects" current={pathname.startsWith("/projects")}>
                  <FolderOpen />
                  <SidebarLabel>Projects</SidebarLabel>
                </SidebarItem>
              </SidebarSection>
            )}
          </SidebarBody>
          <SidebarFooter className="max-lg:hidden">
            <Dropdown>
              <DropdownButton as={SidebarItem} className="[&>*]:h-control-lg [&>*]:px-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="grid size-6 shrink-0 place-items-center rounded-full bg-fill text-meta text-foreground uppercase">
                    A
                  </span>
                  <span className="min-w-0 truncate text-label text-foreground">Admin</span>
                </span>
                <ChevronsUpDown />
              </DropdownButton>
              <DropdownMenu className="min-w-(--button-width)" anchor="top start">
                <DropdownItem onClick={onLogout}>
                  <LogOut />
                  <DropdownLabel>Sign out</DropdownLabel>
                </DropdownItem>
              </DropdownMenu>
            </Dropdown>
          </SidebarFooter>
        </Sidebar>
      }
    >
      <LostUploads />
      {children}
    </SidebarLayout>
  );
}
