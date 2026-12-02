import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
import AuthGate from "./AuthGate.jsx";
import { I18nProvider } from "./i18n";
import "./styles.css";
import "xterm/css/xterm.css";

ReactDOM.createRoot(document.getElementById("root")).render(
  <I18nProvider>
    <AuthGate>
      <App />
    </AuthGate>
  </I18nProvider>
);
