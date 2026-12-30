import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ExplainPlanApp } from "../surfaces/ExplainPlanApp";
import "../ui/theme.css";
import "../surfaces/explain.css";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <ExplainPlanApp />
    </StrictMode>,
  );
}
