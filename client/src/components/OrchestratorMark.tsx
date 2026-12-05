import { Network } from "lucide-react";

// The small mark of a pane in Orchestrator mode, next to its title in the pane's title bar and in the
// sidebar. Inside a control that already names the mode (a sidebar row), it is decorative.
export function OrchestratorMark({ decorative = false }: { decorative?: boolean }) {
  if (decorative) {
    return (
      <span className="orchestratorMark" aria-hidden="true">
        <Network size={11} strokeWidth={2.25} />
      </span>
    );
  }
  return (
    <span className="orchestratorMark" role="img" aria-label="Orchestrator mode" title="Orchestrator mode">
      <Network size={11} strokeWidth={2.25} aria-hidden="true" />
    </span>
  );
}
