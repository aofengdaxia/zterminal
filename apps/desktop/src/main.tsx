import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./style.css";
import "./preview/workspace.css";
import "./preview/panes.css";
import "./preview/history.css";
import "./preview/syntax.css";
import "./preview/preferences.css";
import "./preview/database.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
