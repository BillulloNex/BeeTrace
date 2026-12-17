import {
  ArrowRightStartOnRectangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  PlusIcon,
  Squares2X2Icon,
} from "@heroicons/react/16/solid";
import {
  ChartBarIcon,
  ChatBubbleLeftRightIcon,
  Cog6ToothIcon,
  FolderIcon,
  ListBulletIcon,
  UsersIcon,
} from "@heroicons/react/20/solid";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useParams } from "react-router-dom";
import { api, type Project } from "../api";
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

export function useProjects() {
  return useQuery({ queryKey: ["projects"], queryFn: api.projects, staleTime: 60_000 });
}

export function useProject(): { projectId: string; project: Project | undefined } {
  const { projectId = "" } = useParams();
  const projects = useProjects();
  return { projectId, project: projects.data?.data.find((p) => p.id === projectId) };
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

function ProjectMenu({ current }: { current: Project | undefined }) {
  const projects = useProjects();
  return (
    <DropdownMenu className="min-w-80 lg:min-w-64" anchor="bottom start">
      <DropdownItem href="/projects">
        <Squares2X2Icon />
        <DropdownLabel>All projects</DropdownLabel>
      </DropdownItem>
      <DropdownDivider />
      <DropdownSection>
        <DropdownHeading>Projects</DropdownHeading>
        {(projects.data?.data ?? []).map((p) => (
          <DropdownItem key={p.id} href={`/project/${p.id}`}>
            <DropdownLabel>{p.name}</DropdownLabel>
            {p.id === current?.id ? (
              <span className="col-start-5 row-start-1 flex justify-self-end">
                <CheckIcon className="size-4 fill-current" aria-label="current project" />
              </span>
            ) : null}
          </DropdownItem>
        ))}
      </DropdownSection>
      <DropdownDivider />
      <DropdownItem href="/projects?new=1">
        <PlusIcon />
        <DropdownLabel>New project…</DropdownLabel>
      </DropdownItem>
    </DropdownMenu>
  );
}

function ProjectSwitcher({ current }: { current: Project | undefined }) {
  return (
    <Dropdown>
      <DropdownButton as={SidebarItem}>
        <Logo data-slot="avatar" className="size-6 sm:size-5" />
        <SidebarLabel>{current?.name ?? "BeeTrace"}</SidebarLabel>
        <ChevronDownIcon />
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
        <NavbarLabel>{current?.name ?? "BeeTrace"}</NavbarLabel>
        <ChevronDownIcon />
      </DropdownButton>
      <ProjectMenu current={current} />
    </Dropdown>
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
      navbar={
        <Navbar>
          <NavbarSection className="min-w-0">
            <NavbarProjectSwitcher current={current} />
          </NavbarSection>
          <NavbarSpacer />
          <NavbarSection>
            <NavbarItem onClick={onLogout} aria-label="Sign out">
              <ArrowRightStartOnRectangleIcon />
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
                    <ChartBarIcon />
                    <SidebarLabel>Dashboard</SidebarLabel>
                  </SidebarItem>
                </SidebarSection>
                <SidebarSection>
                  <SidebarHeading>Tracing</SidebarHeading>
                  <SidebarItem href={`${base}/traces`} current={at("/traces")}>
                    <ListBulletIcon />
                    <SidebarLabel>Traces</SidebarLabel>
                  </SidebarItem>
                  <SidebarItem href={`${base}/sessions`} current={at("/sessions")}>
                    <ChatBubbleLeftRightIcon />
                    <SidebarLabel>Sessions</SidebarLabel>
                  </SidebarItem>
                  <SidebarItem href={`${base}/users`} current={at("/users")}>
                    <UsersIcon />
                    <SidebarLabel>Users</SidebarLabel>
                  </SidebarItem>
                </SidebarSection>
                <SidebarSpacer />
                <SidebarSection>
                  <SidebarItem href={`${base}/settings`} current={at("/settings")}>
                    <Cog6ToothIcon />
                    <SidebarLabel>Settings</SidebarLabel>
                  </SidebarItem>
                </SidebarSection>
              </>
            ) : (
              <SidebarSection>
                <SidebarItem href="/projects" current={pathname.startsWith("/projects")}>
                  <FolderIcon />
                  <SidebarLabel>Projects</SidebarLabel>
                </SidebarItem>
              </SidebarSection>
            )}
          </SidebarBody>
          <SidebarFooter className="max-lg:hidden">
            <Dropdown>
              <DropdownButton as={SidebarItem}>
                <span className="flex min-w-0 items-center gap-3">
                  <Logo className="size-6" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm/5 font-medium text-zinc-950 dark:text-white">
                      BeeTrace
                    </span>
                    <span className="block truncate text-xs/5 font-normal text-zinc-500 dark:text-zinc-400">
                      Admin
                    </span>
                  </span>
                </span>
                <ChevronUpIcon />
              </DropdownButton>
              <DropdownMenu className="min-w-64" anchor="top start">
                <DropdownItem onClick={onLogout}>
                  <ArrowRightStartOnRectangleIcon />
                  <DropdownLabel>Sign out</DropdownLabel>
                </DropdownItem>
              </DropdownMenu>
            </Dropdown>
          </SidebarFooter>
        </Sidebar>
      }
    >
      {children}
    </SidebarLayout>
  );
}
