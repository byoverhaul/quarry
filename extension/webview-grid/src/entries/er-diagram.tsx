import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ErDiagramApp } from "../surfaces/ErDiagramApp";
import "../ui/theme.css";
import "../surfaces/er-diagram.css";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <ErDiagramApp />
    </StrictMode>,
  );
}
