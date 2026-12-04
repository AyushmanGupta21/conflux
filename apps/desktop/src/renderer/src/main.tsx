import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { installConfluxBridge } from "./bridge/confluxApi";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles.css";

installConfluxBridge();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element not found");
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
