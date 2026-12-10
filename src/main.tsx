import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// The app's styles first: each module brings its own, which come after.
import "./styles.css";
import App from "./App";
import "./editMenu";

// In the desktop shell the title bar is overlaid on the page: leave room for the window controls.
if ("__TAURI_INTERNALS__" in window) document.documentElement.classList.add("tauri");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
