import { useQuery } from "../store";

/** The Sentry projects of the connected organisation. */
export function SentryProjectSelect({ projectId, value, onChange }: { projectId: string; value: string; onChange: (slug: string) => void }) {
  const projects = useQuery<string[]>("integration.sentryProjects", { projectId }, { live: false });
  // The project already chosen stays selectable while the list loads, or if Sentry is unreachable.
  const options = [...new Set([...(value ? [value] : []), ...(projects.data ?? [])])];
  return (
    <select className="is-select" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Sentry project" disabled={projects.loading && !value}>
      <option value="">{projects.loading ? "Loading projects…" : projects.error ? "Could not list projects" : "None"}</option>
      {options.map((s) => (
        <option key={s} value={s}>
          {s}
        </option>
      ))}
    </select>
  );
}
