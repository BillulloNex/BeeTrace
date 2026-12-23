import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { Navigate, Route, Routes, useParams } from "react-router-dom";
import { ApiError, api } from "./api";
import { ApplicationLayout, lastProject, rememberProject, useProjects } from "./components/layout";
import { ErrorState, LoadingState } from "./components/ui";
import { DashboardPage } from "./pages/Dashboard";
import { Login } from "./pages/Login";
import { ProjectsPage } from "./pages/Projects";
import { SessionDetailPage, SessionsPage } from "./pages/Sessions";
import { SettingsPage } from "./pages/Settings";
import { TraceDetailPage } from "./pages/TraceDetail";
import { TracesPage } from "./pages/Traces";
import { UserDetailPage, UsersPage } from "./pages/Users";

function useSession() {
  return useQuery({
    queryKey: ["me"],
    queryFn: async () => {
      try {
        await api.me();
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return false;
        throw err;
      }
    },
    staleTime: Infinity,
  });
}

/** Opens the last project used, like Langfuse; falls back to the project list (also when that project is retired). */
function Home() {
  const projects = useProjects();
  if (projects.isLoading) return <LoadingState />;
  const last = lastProject();
  const target = projects.data?.data.find((p) => p.id === last && !p.retired_at) ?? null;
  return <Navigate to={target ? `/project/${target.id}` : "/projects"} replace />;
}

function ProjectScope({ children }: { children: React.ReactNode }) {
  const { projectId = "" } = useParams();
  const projects = useProjects();
  useEffect(() => {
    if (projectId) rememberProject(projectId);
  }, [projectId]);
  if (projects.isLoading) return <LoadingState />;
  if (projects.data && !projects.data.data.some((p) => p.id === projectId)) return <Navigate to="/projects" replace />;
  return <>{children}</>;
}

export function App() {
  const session = useSession();
  const qc = useQueryClient();

  if (session.isLoading) return <LoadingState />;
  if (session.error) return <ErrorState error={session.error} />;
  if (session.data === false) return <Login />;

  const logout = async () => {
    await api.logout().catch(() => undefined);
    qc.clear();
    qc.setQueryData(["me"], false);
  };

  const scoped = (el: React.ReactNode) => <ProjectScope>{el}</ProjectScope>;

  return (
    <ApplicationLayout onLogout={logout}>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/project/:projectId" element={scoped(<DashboardPage />)} />
        <Route path="/project/:projectId/traces" element={scoped(<TracesPage />)} />
        <Route path="/project/:projectId/traces/:traceId" element={scoped(<TraceDetailPage />)} />
        <Route path="/project/:projectId/sessions" element={scoped(<SessionsPage />)} />
        <Route path="/project/:projectId/sessions/:sessionId" element={scoped(<SessionDetailPage />)} />
        <Route path="/project/:projectId/users" element={scoped(<UsersPage />)} />
        <Route path="/project/:projectId/users/:userId" element={scoped(<UserDetailPage />)} />
        <Route path="/project/:projectId/settings" element={scoped(<SettingsPage />)} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ApplicationLayout>
  );
}
